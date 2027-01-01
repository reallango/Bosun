import { NextRequest, NextResponse } from 'next/server';
import { clientIp, requireAuth } from '@/lib/auth/middleware';
import { hasPermission, requirePermission } from '@/lib/permissions/authorize';
import { consumeActionRateLimit } from '@/lib/utils/rate-limiter';
import { fail, failFrom, ok } from '@/lib/api/response';
import { logAudit, AuditActions } from '@/lib/audit/logger';
import { loadWidgetSpec, RuntimeError, type LoadedSpec } from '@/lib/widgets/runtime/execute';
import { widgetTypeApiProblem } from '@/lib/widgets/package-api-level';
import { resolveTarget, TargetError } from '@/lib/widgets/runtime/resource-check';
import { extraBootPermissions, isBootAction } from '@/lib/widgets/runtime/boot-access';
import { runPostStep, type PostStepResult } from '@/lib/widgets/runtime/post-step';
import {
  contentDisposition, MAX_HEADER_BYTES, parseStreamError, parseStreamHeader, prepareStreamAction, streamContentType, streamCsp, streamErrorStatus,
  StreamError, type PreparedStream,
} from '@/lib/widgets/runtime/stream';
import { openStreamSession, type StreamSession } from '@/lib/ssh/stream';
import type { ActionSpec } from '@/lib/widgets/runtime/spec';
import type { TokenPayload } from '@/lib/auth/jwt';

/**
 * Stream actions (widget API level 30): GET downloads the script's stdout, PUT uploads the request body to its stdin.
 * The route applies the same rules as POST /widget-actions: authentication, the action's permission (with the resource
 * scope when it names a target), parameter validation, the rate limit, the confirmation rule and an audit entry. The
 * audit entry records the path, the size and the result, never the file's content. Stream actions are API only: no MCP
 * tool is generated for them.
 */
export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

interface RouteParams { serverId: string; widgetType: string; actionId: string }

async function loadStreamAction(
  request: NextRequest, auth: TokenPayload, p: RouteParams, kind: 'download' | 'upload',
): Promise<{ loaded: LoadedSpec; action: ActionSpec; params: Record<string, string> } | NextResponse> {
  const loaded = await loadWidgetSpec(p.widgetType);
  if (!loaded) {
    const newer = await widgetTypeApiProblem(p.widgetType);
    return newer ? fail(newer, 422, 'NEWER_BOSUN_REQUIRED') : fail('Unknown widget action', 404, 'NOT_FOUND');
  }
  const action = loaded.spec.actions.find(a => a.id === p.actionId);
  if (!action || action.kind !== kind) return fail('Unknown widget action', 404, 'NOT_FOUND');

  // Parameters travel in the query string, so an upload body is exactly the file's bytes.
  const params: Record<string, string> = {};
  for (const name of Object.keys(action.params)) {
    const v = request.nextUrl.searchParams.get(name);
    if (v !== null) params[name] = v;
  }

  const auditDenied = (error: string) => {
    if (!isBootAction(p.widgetType, p.actionId)) return;
    void logAudit({
      userId: auth.userId, serverId: p.serverId, action: AuditActions.WIDGET_STREAM, status: 'failure',
      details: JSON.stringify({ widget: p.widgetType, action: p.actionId, path: params.path, error }).slice(0, 900),
      ipAddress: clientIp(request) ?? undefined,
    });
  };

  if (!action.target) {
    const denied = await requirePermission(auth, action.permission, p.serverId);
    if (denied) { auditDenied(`requires ${action.permission}`); return denied; }
  } else {
    const value = params[action.target.param];
    const kindValue = 'byKind' in action.target ? (params[action.target.byKind] ?? (action.params[action.target.byKind]?.default as string | undefined)) : undefined;
    let resource;
    try { resource = await resolveTarget(p.serverId, loaded, action.target, value, kindValue); } catch (e) {
      if (e instanceof TargetError) return fail(e.message, e.status, e.code);
      throw e;
    }
    const denied = await requirePermission(auth, action.permission, p.serverId, resource);
    if (denied) { auditDenied(`requires ${action.permission}`); return denied; }
  }
  // A boot stream also needs the ordinary read permission of the operation it replaces.
  for (const permission of extraBootPermissions(p.widgetType, 'action', p.actionId)) {
    if (!(await hasPermission(auth, permission, p.serverId))) {
      auditDenied(`requires ${permission}`);
      return fail(`Not permitted: requires the "${permission}" permission`, 403, 'FORBIDDEN');
    }
  }

  if (action.confirm && request.nextUrl.searchParams.get('confirm') !== '1') {
    return fail('Confirmation required: repeat the request with confirm=1', 400, 'CONFIRM_REQUIRED');
  }
  const limit = consumeActionRateLimit(auth.userId);
  if (!limit.allowed) return fail('Too many actions, slow down', 429, 'RATE_LIMITED');
  return { loaded, action, params };
}

/**
 * The widget instance a stream belongs to (level 36), if the caller says. It is a scope, never a script argument: it
 * names whose settings fill `stream.args` and a post step, and it is recorded in the audit entry. `widget_id` is the name level 36 uses
 * everywhere; `widgetId` is what an older upload URL sent, and is still read so a running page keeps working.
 */
function instanceOf(request: NextRequest): string | null {
  const raw = request.nextUrl.searchParams.get('widget_id') ?? request.nextUrl.searchParams.get('widgetId');
  return raw && raw.trim() ? raw.trim().slice(0, 64) : null;
}

function auditDetails(p: RouteParams, prepared: PreparedStream, extra: Record<string, unknown>): string {
  return JSON.stringify({
    widget: p.widgetType, action: p.actionId, stream: prepared.action.kind, as: prepared.action.as,
    path: prepared.values.path ?? prepared.values.dir ?? undefined,
    name: prepared.values.name ?? prepared.name,
    ...extra,
  }).slice(0, 900);
}

/** Wait for the SSH channel to accept more bytes (or for it to end, which ends the upload, or for the client to go). */
async function waitForDrain(session: StreamSession, abort: Promise<false>): Promise<boolean> {
  let onDrain: (() => void) | null = null;
  const drained = new Promise<boolean>(resolve => {
    onDrain = () => resolve(true);
    session.stream.once('drain', onDrain);
  });
  const ended = session.done.then(() => false);
  try {
    return await Promise.race([drained, ended, abort]);
  } finally {
    if (onDrain) session.stream.removeListener('drain', onDrain);
  }
}

export async function GET(request: NextRequest, props: { params: Promise<RouteParams> }) {
  const params = await props.params;
  const auth = await requireAuth(request);
  if (auth instanceof NextResponse) return auth;
  const p = params;
  const started = Date.now();
  let prepared: PreparedStream | null = null;
  try {
    const found = await loadStreamAction(request, auth, p, 'download');
    if (found instanceof NextResponse) return found;
    prepared = await prepareStreamAction(p.serverId, found.loaded, found.action, found.params, { instanceId: instanceOf(request) });
    const session = await openStreamSession(p.serverId, prepared.action.as, prepared.command, {
      platform: prepared.platform, idleTimeoutMs: prepared.idleTimeoutMs, jobId: prepared.jobId, signal: request.signal,
      stdinPrefix: prepared.stdinPrefix, endStdinAfterPrefix: Boolean(prepared.stdinPrefix),
    });

    // The script may print one small header line first (`{"name":...,"type":...,"size":...}`); everything else is body.
    const pending: Buffer[] = [];
    let pendingBytes = 0;
    let ended = false;
    let streamError: Error | null = null;
    let wake: (() => void) | null = null;
    const notify = () => { const w = wake; wake = null; w?.(); };
    const HIGH_WATER = 1024 * 1024;
    session.stream.on('data', (d: Buffer) => {
      pending.push(d);
      pendingBytes += d.length;
      session.touch();
      if (pendingBytes > HIGH_WATER) session.stream.pause();
      notify();
    });
    session.stream.on('close', () => { ended = true; notify(); });
    session.stream.on('error', (err: Error) => { streamError = err; ended = true; notify(); });

    const wait = () => new Promise<void>(resolve => { wake = resolve; });
    const take = (n: number): Buffer => {
      const out: Buffer[] = [];
      let left = n;
      while (left > 0 && pending.length) {
        const head = pending[0];
        if (head.length <= left) { out.push(head); pending.shift(); left -= head.length; pendingBytes -= head.length; }
        else { out.push(head.subarray(0, left)); pending[0] = head.subarray(left); pendingBytes -= left; left = 0; }
      }
      return Buffer.concat(out);
    };
    const takeUntilNewline = async (max: number): Promise<Buffer> => {
      for (;;) {
        const acc = Buffer.concat(pending);
        const nl = acc.indexOf(0x0a);
        if (nl >= 0) {
          const head = take(nl);
          take(1); // the newline
          return head;
        }
        if (acc.length > max || ended) return take(acc.length);
        await wait();
      }
    };

    const head = await takeUntilNewline(MAX_HEADER_BYTES);
    const firstLine = head.toString('utf8');
    const scriptError = parseStreamError(firstLine);
    if (scriptError) {
      void session.kill();
      const { status, code } = streamErrorStatus(scriptError);
      throw new StreamError(scriptError.slice(0, 300), status, code);
    }
    const header = parseStreamHeader(firstLine);
    const prefix = header ? Buffer.alloc(0) : head;
    const name = header?.name || prepared.name;
    const type = streamContentType(header, prepared.action);
    let bytes = 0;

    // A download writes nothing, so it has no post step to run: only the widget it was asked from goes on the record.
    const instanceId = instanceOf(request);
    void session.done.then(end => {
      const success = end.exitCode === 0 && !end.timedOut && !end.aborted;
      void logAudit({
        userId: auth.userId, serverId: p.serverId, action: AuditActions.WIDGET_STREAM,
        status: success ? 'success' : 'failure',
        details: auditDetails(p, prepared!, { bytes, exitCode: end.exitCode, timedOut: end.timedOut, aborted: end.aborted, ...(instanceId ? { widget_id: instanceId } : {}) }),
        durationMs: Date.now() - started, ipAddress: clientIp(request) ?? undefined,
      });
    });

    const body = new ReadableStream<Uint8Array>({
      start(controller) {
        if (prefix.length) { bytes += prefix.length; controller.enqueue(new Uint8Array(prefix)); }
      },
      async pull(controller) {
        for (;;) {
          if (pending.length) {
            const chunk = pending.shift()!;
            pendingBytes -= chunk.length;
            if (pendingBytes < HIGH_WATER / 2) session.stream.resume();
            bytes += chunk.length;
            if (bytes > prepared!.maxBytes) {
              void session.kill();
              controller.error(new StreamError(`The download is larger than the ${prepared!.maxBytes} byte limit of this action`, 413, 'STREAM_TOO_LARGE'));
              return;
            }
            controller.enqueue(new Uint8Array(chunk));
            return;
          }
          if (streamError) { controller.error(streamError); return; }
          if (ended) { controller.close(); return; }
          await wait();
        }
      },
      cancel() { void session.kill(); },
    });

    const csp = streamCsp(type, prepared!.action.stream?.csp);
    return new NextResponse(body, {
      status: 200,
      headers: {
        'Content-Type': type,
        'Content-Disposition': contentDisposition(name, prepared!.action.stream?.disposition ?? 'attachment'),
        ...(csp ? { 'Content-Security-Policy': csp } : {}),
        ...(header?.size !== undefined ? { 'Content-Length': String(header.size) } : {}),
        'Cache-Control': 'no-store, max-age=0',
        'X-Content-Type-Options': 'nosniff',
      },
    });
  } catch (error) {
    if (prepared) {
      void logAudit({
        userId: auth.userId, serverId: p.serverId, action: AuditActions.WIDGET_STREAM, status: 'failure',
        details: auditDetails(p, prepared, { error: String(error).slice(0, 300) }), durationMs: Date.now() - started,
        ipAddress: clientIp(request) ?? undefined,
      });
    }
    if (error instanceof StreamError) return fail(error.message, error.status, error.code);
    if (error instanceof RuntimeError) return fail(error.message, error.status, error.code);
    return failFrom(error);
  }
}

export async function PUT(request: NextRequest, props: { params: Promise<RouteParams> }) {
  const params = await props.params;
  const auth = await requireAuth(request);
  if (auth instanceof NextResponse) return auth;
  const p = params;
  const started = Date.now();
  let prepared: PreparedStream | null = null;
  let openedSession: StreamSession | null = null;
  let sizeChecked = false;
  try {
    const found = await loadStreamAction(request, auth, p, 'upload');
    if (found instanceof NextResponse) return found;
    const contentType = request.headers.get('content-type') || '';
    if (contentType.toLowerCase().startsWith('multipart/form-data')) {
      return fail('Send the file as the raw request body (Content-Type: application/octet-stream), not as a multipart form.', 415, 'STREAM_RAW_BODY_REQUIRED');
    }
    // The body length the client declared is the one thing that tells the script a transfer ended early: an upload that
    // is cut looks like a finished one to the host (the stream just ends). The script checks it when it declares the
    // parameter; whatever the client put in the query string is replaced.
    const declaredLength = request.headers.get('content-length');
    const declaredSize = declaredLength !== null && /^\d{1,20}$/.test(declaredLength) ? Number(declaredLength) : null;
    if ('expected_bytes' in found.action.params && declaredLength !== null && /^\d{1,20}$/.test(declaredLength)) {
      found.params.expected_bytes = declaredLength;
    }
    prepared = await prepareStreamAction(p.serverId, found.loaded, found.action, found.params, { declaredSize, instanceId: instanceOf(request) });
    const declared = declaredSize ?? 0;
    if (Number.isFinite(declared) && declared > prepared.maxBytes) {
      return fail(`The upload is larger than the ${prepared.maxBytes} byte limit of this action`, 413, 'STREAM_TOO_LARGE');
    }

    // A cancelled upload can only be cleaned up by the script when it can tell the body was short: the declared size
    // must reach upload.sh/upload.ps1 (expected_bytes / BOSUN_STREAM_SIZE). A chunked body has no size, so an early end
    // would look complete and the partial file would be promoted; that case keeps the kill.
    sizeChecked = declaredSize !== null && 'expected_bytes' in found.action.params && 'expected_bytes' in prepared.values;
    const session = await openStreamSession(p.serverId, prepared.action.as, prepared.command, {
      platform: prepared.platform, idleTimeoutMs: prepared.idleTimeoutMs, jobId: prepared.jobId, signal: request.signal,
      stdinPrefix: prepared.stdinPrefix,
      ...(sizeChecked ? { onAbort: 'end-stdin' as const } : {}),
    });
    openedSession = session;
    let stdout = '';
    session.stream.on('data', (d: Buffer) => {
      session.touch();
      if (stdout.length < 64 * 1024) stdout += d.toString('utf8');
    });

    let bytes = 0;
    let tooLarge = false;
    let readerError: unknown = null;
    let sessionEnded = false;
    void session.done.then(() => { sessionEnded = true; });
    const signal = request.signal;
    let wakeAbort: (() => void) | null = null;
    const abortWait = new Promise<false>(resolve => {
      if (signal.aborted) { resolve(false); return; }
      wakeAbort = () => resolve(false);
      signal.addEventListener('abort', wakeAbort, { once: true });
    });
    const reader = request.body?.getReader();
    try {
      if (reader) {
        for (;;) {
          if (signal.aborted || sessionEnded) break;
          let chunk: ReadableStreamReadResult<Uint8Array>;
          try { chunk = await reader.read(); }
          catch (err) { readerError = err ?? new Error('The upload body failed'); break; }
          if (chunk.done) break;
          const value = chunk.value;
          if (!value || !value.length) continue;
          // The client may have gone away, or the script may have exited, while this chunk was in flight: never write
          // after the channel was ended.
          if (signal.aborted || sessionEnded) break;
          bytes += value.length;
          if (bytes > prepared.maxBytes) { tooLarge = true; break; }
          session.touch();
          const accepted = session.stream.write(Buffer.from(value));
          if (!accepted) {
            const more = await waitForDrain(session, abortWait);
            if (!more) break;
          }
        }
        try { await reader.cancel(); } catch { /* already closed */ }
      }
    } finally {
      if (wakeAbort) signal.removeEventListener('abort', wakeAbort);
    }
    if (tooLarge) {
      await session.kill();
      await session.done;
      void logAudit({
        userId: auth.userId, serverId: p.serverId, action: AuditActions.WIDGET_STREAM, status: 'failure',
        details: auditDetails(p, prepared, { bytes, error: 'too large' }), durationMs: Date.now() - started,
        ipAddress: clientIp(request) ?? undefined,
      });
      return fail(`The upload is larger than the ${prepared.maxBytes} byte limit of this action`, 413, 'STREAM_TOO_LARGE');
    }
    // The client went away, the body failed without the signal, or the script exited early: end the script so it
    // removes its temporary file. Without a declared size a short body looks complete, so that case keeps the kill.
    // The session's own abort handling already did this for a signal; repeating it is safe and covers a body error.
    if (readerError !== null || signal.aborted || sessionEnded) {
      if (sizeChecked) session.endForAbort();
      else await session.kill();
    } else if (!session.stream.writableEnded && !session.stream.destroyed) {
      try { session.stream.end(); } catch { /* the channel already closed */ }
    }
    const end = await session.done;

    // The script prints one JSON line with what it did (the final path, the size); it never contains the file's bytes.
    let result: unknown = null;
    const last = stdout.trim().split('\n').reverse().find(l => l.trim().startsWith('{'));
    if (last) { try { result = JSON.parse(last); } catch { result = null; } }
    const success = end.exitCode === 0 && !end.timedOut && !end.aborted;
    let post: PostStepResult | null = null;
    if (success) {
      post = await runPostStep({
        serverId: p.serverId, loaded: found.loaded, action: found.action, success: true,
        instanceId: instanceOf(request), actionArgs: prepared.values, stdout,
        as: found.loaded.spec.scripts?.[prepared.scriptId]?.as ?? prepared.action.as,
      });
    }
    const uploadInstance = instanceOf(request);
    void logAudit({
      userId: auth.userId, serverId: p.serverId, action: AuditActions.WIDGET_STREAM, status: success ? 'success' : 'failure',
      details: auditDetails(p, prepared, { bytes, exitCode: end.exitCode, timedOut: end.timedOut, aborted: end.aborted, ...(uploadInstance ? { widget_id: uploadInstance } : {}), ...(post ? { post: post.audit } : {}) }),
      durationMs: Date.now() - started, ipAddress: clientIp(request) ?? undefined,
    });
    if (end.timedOut) return fail('The upload stalled: the host stopped answering', 504, 'STREAM_TIMEOUT');
    if (end.aborted) return fail('The upload was cancelled', 408, 'STREAM_ABORTED');
    if (end.exitCode !== 0) {
      const message = (result && typeof result === 'object' && 'error' in result ? String((result as { error: unknown }).error) : '')
        || stdout.trim().split('\n').pop() || 'The upload failed';
      if (end.exitCode === found.action.stream?.conflictExitCode) {
        return fail(message.slice(0, 300), 409, 'CONFLICT');
      }
      const { status, code } = streamErrorStatus(message);
      return fail(message.slice(0, 300), status, code);
    }
    // The post step's own sentence wins; without one, what the script itself said about the upload ("Uploaded
    // benchy.gcode") is what the person reads, so a package does not need a post step just to report success.
    const said = result && typeof result === 'object' && typeof (result as { message?: unknown }).message === 'string'
      ? String((result as { message: string }).message).slice(0, 300)
      : null;
    return ok({ success: true, bytes, result, message: post?.message ?? said });
  } catch (error) {
    // Anything that threw after the channel opened must not leave the session to its idle timeout.
    if (openedSession) {
      try {
        if (sizeChecked) openedSession.endForAbort();
        else await openedSession.kill();
        await openedSession.done;
      } catch { /* done never rejects */ }
    }
    if (prepared) {
      void logAudit({
        userId: auth.userId, serverId: p.serverId, action: AuditActions.WIDGET_STREAM, status: 'failure',
        details: auditDetails(p, prepared, { error: String(error).slice(0, 300) }), durationMs: Date.now() - started,
        ipAddress: clientIp(request) ?? undefined,
      });
    }
    if (error instanceof StreamError) return fail(error.message, error.status, error.code);
    if (error instanceof RuntimeError) return fail(error.message, error.status, error.code);
    return failFrom(error);
  }
}
