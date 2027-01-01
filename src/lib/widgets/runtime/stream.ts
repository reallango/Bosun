/**
 * Stream actions (widget API level 30): a package script whose stdout (download) or stdin (upload) is the HTTP body.
 * This module prepares one run exactly like an ordinary script action (the same parameter validation and the same
 * composed package script). On POSIX the script is the launcher's argument, so stdin is free for the file. On Windows
 * (level 33) the script travels in `stdinPrefix` (`<length>\n<script>`), which the route writes before the body.
 * Nothing here knows what a file is: the header line and the filename come from the script or the action.
 */
import crypto from 'crypto';
import { rqlite } from '@/lib/db/rqlite-client';
import { findAdapter } from '@/lib/os/registry';
import { platformOrDefault, type PlatformId } from '@/lib/os/platforms';
import { buildStreamInvocation, validateParamValues } from './script-run';
import { configValue } from '@/lib/collect/package-state';
import { loadInstance, loadScriptText, type LoadedSpec } from './execute';
import type { ActionSpec } from './spec';

export class StreamError extends Error {
  status: number;
  code: string;
  constructor(message: string, status = 400, code = 'STREAM_ERROR') {
    super(message);
    this.name = 'StreamError';
    this.status = status;
    this.code = code;
  }
}

export interface PreparedStream {
  action: ActionSpec;
  scriptId: string;
  /** Validated script arguments (environment variables, never part of the command text). */
  values: Record<string, string>;
  /** The launcher command. On POSIX it does not use stdin; on Windows it is the constant bootstrap. */
  command: string;
  /** Windows only: `<length>\n<script bytes>` to write to stdin before the body (or before ending stdin for a download). */
  stdinPrefix?: Buffer;
  /** The upload's declared Content-Length (Windows streams put it in `$env:BOSUN_STREAM_SIZE`). */
  declaredSize?: number;
  platform: PlatformId;
  maxBytes: number;
  idleTimeoutMs: number;
  jobId: string;
  /** The filename the action parameters suggest, when the script prints no header. */
  name: string;
}

async function serverPlatform(serverId: string): Promise<PlatformId> {
  const r = await rqlite.query('SELECT platform FROM servers WHERE id = ?', [serverId]);
  const row = r.values?.[0];
  if (!row) throw new StreamError('Server not found', 404, 'NOT_FOUND');
  return platformOrDefault(row[0]);
}

/** A path parameter is the usual name hint: `name` if declared, else the last segment of `path`. */
export function nameHint(values: Record<string, string>): string {
  const explicit = (values.name ?? '').trim();
  if (explicit && !explicit.includes('/')) return explicit;
  const path = (values.path ?? values.dir ?? '').replace(/\/+$/, '');
  const base = path.split('/').pop() ?? '';
  return base || 'download';
}

/**
 * Validate the action's parameters and compose the script for this host. Throws StreamError for anything the route
 * should answer as a normal action failure (unknown script, wrong platform, invalid parameters).
 */
export async function prepareStreamAction(
  serverId: string, loaded: LoadedSpec, action: ActionSpec, rawParams: unknown,
  opts: { declaredSize?: number | null; instanceId?: string | null } = {},
): Promise<PreparedStream> {
  if (action.kind !== 'download' && action.kind !== 'upload') {
    throw new StreamError('This action does not stream bytes', 400, 'NOT_STREAM');
  }
  const spec = action.stream;
  if (!spec) throw new StreamError('This stream action declares no script', 400, 'NOT_STREAM');
  const platform = await serverPlatform(serverId);
  const adapter = findAdapter(platform);
  if (!adapter) throw new StreamError(`This stream action is not available on ${platform} hosts`, 409, 'PLATFORM_UNSUPPORTED');
  const powershell = adapter.family === 'powershell';
  // An aborted upload looks like a normal end of input to the host, so a Windows upload must know how many bytes to
  // expect (the script checks `$env:BOSUN_STREAM_SIZE` and refuses a short file). A chunked upload declares no length.
  const declaredSize = opts.declaredSize ?? null;
  if (action.kind === 'upload' && powershell && (declaredSize === null || !Number.isSafeInteger(declaredSize) || declaredSize < 0)) {
    throw new StreamError('A Windows upload needs a Content-Length header', 411, 'LENGTH_REQUIRED');
  }
  const script = loaded.spec.scripts?.[spec.script];
  if (!script) throw new StreamError(`The package has no script "${spec.script}"`, 404, 'SCRIPT_NOT_FOUND');
  let actionValues: Record<string, string>;
  try {
    actionValues = validateParamValues(action.params, rawParams ?? {}, platform);
  } catch (err) {
    throw new StreamError(err instanceof Error ? err.message : 'Invalid parameters', 400, 'INVALID_PARAMS');
  }
  // Only the script's own parameters reach it; its defaults fill what the action did not declare.
  const scriptArgs = Object.fromEntries(
    Object.keys(script.params).filter(n => n in actionValues).map(n => [n, actionValues[n]]),
  );
  // Level 36: values from the settings of the widget the request names. Without that name Bosun would have to guess which
  // of two widgets is meant, and a file would go to the wrong device, so it refuses. An unset setting takes the script's
  // default; an invalid one is refused below, never replaced.
  if (spec.args) {
    const instance = await loadInstance(serverId, loaded.type, opts.instanceId);
    if (!instance) throw new StreamError('Name the widget this file belongs to (widget_id)', 400, 'WIDGET_REQUIRED');
    for (const [name, path] of Object.entries(spec.args)) {
      const value = configValue(instance.config, path);
      if (value === undefined || value === null || value === '') continue;
      scriptArgs[name] = typeof value === 'string' ? value : String(value);
    }
  }
  let values: Record<string, string>;
  try {
    values = validateParamValues(script.params, scriptArgs, platform);
  } catch (err) {
    throw new StreamError(err instanceof Error ? err.message : 'Invalid parameters', 400, 'INVALID_PARAMS');
  }
  const text = await loadScriptText(loaded.packageId, script, platform);
  const jobId = crypto.randomUUID();
  let invocation: { command: string; stdinPrefix?: Buffer };
  try {
    invocation = buildStreamInvocation(platform, text, values, {
      jobId, account: script.as, declaredSize: action.kind === 'upload' ? (declaredSize ?? undefined) : undefined,
    });
  } catch (err) {
    throw new StreamError(err instanceof Error ? err.message : 'The stream script could not be prepared', 500, 'STREAM_PREPARE_FAILED');
  }
  return {
    action, scriptId: spec.script, values, command: invocation.command, platform,
    ...(invocation.stdinPrefix ? { stdinPrefix: invocation.stdinPrefix } : {}),
    ...(action.kind === 'upload' && declaredSize !== null ? { declaredSize } : {}),
    maxBytes: spec.maxBytes, idleTimeoutMs: spec.timeoutSec * 1000, jobId,
    name: nameHint(values),
  };
}

/** The optional first stdout line of a download: `{"name":"a.txt","type":"text/plain","size":12}`. */
export interface StreamHeader { name?: string; type?: string; size?: number }

export function parseStreamHeader(line: string): StreamHeader | null {
  const text = line.trim();
  if (!text.startsWith('{')) return null;
  try {
    const raw = JSON.parse(text) as Record<string, unknown>;
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
    const out: StreamHeader = {};
    if (typeof raw.name === 'string' && raw.name && !/[\u0000-\u001f]/.test(raw.name)) out.name = raw.name;
    if (typeof raw.type === 'string' && /^[a-z0-9.+-]+\/[a-z0-9.+-]+$/i.test(raw.type)) out.type = raw.type;
    if (typeof raw.size === 'number' && Number.isFinite(raw.size) && raw.size >= 0) out.size = Math.floor(raw.size);
    return Object.keys(out).length ? out : null;
  } catch {
    return null;
  }
}

/** A failed script prints one JSON line (`{"error":"..."}`) before it exits; that is an error, never file content. */
export function parseStreamError(line: string): string | null {
  const text = line.trim();
  if (!text.startsWith('{')) return null;
  try {
    const raw = JSON.parse(text) as Record<string, unknown>;
    if (!raw || typeof raw !== 'object' || Array.isArray(raw) || raw.name !== undefined) return null;
    return typeof raw.error === 'string' && raw.error.trim() ? raw.error : null;
  } catch {
    return null;
  }
}

/** The HTTP answer for a script error line, before any download headers or body bytes are sent. */
export function streamErrorStatus(message: string): { status: number; code: string } {
  if (/does not exist|not found/i.test(message)) return { status: 404, code: 'NOT_FOUND' };
  if (/outside the allowed folder|outside the jail|permission denied|operation not permitted|read-only file system|cannot write in that folder|cannot write the file|cannot set the file mode/i.test(message)) {
    return { status: 403, code: 'FORBIDDEN' };
  }
  return { status: 400, code: 'STREAM_FAILED' };
}

/** A header line is small; anything longer than this is body, not a header. */
export const MAX_HEADER_BYTES = 4096;

/** `Content-Disposition` that survives hostile names: an ASCII fallback plus the exact UTF-8 name. */
export function contentDisposition(name: string, disposition: 'attachment' | 'inline' = 'attachment'): string {
  const clean = name.replace(/[\u0000-\u001f\u007f]/g, '_');
  const fallback = clean.replace(/[^\x20-\x7e]/g, '_').replace(/["\\]/g, '_') || 'download';
  return `${disposition}; filename="${fallback.slice(0, 180)}"; filename*=UTF-8''${encodeURIComponent(clean).slice(0, 900)}`;
}

/** A `Content-Type` from the script or the action, or the generic binary type. Never carries a line break. */
export function streamContentType(header: StreamHeader | null, action: ActionSpec): string {
  const candidate = header?.type || action.stream?.type || 'application/octet-stream';
  return /^[a-z0-9.+-]+\/[a-z0-9.+-]+$/i.test(candidate) ? candidate : 'application/octet-stream';
}

/**
 * The CSP a download may send. Chromium's built-in PDF viewer does not start inside a sandboxed document, so a PDF
 * gets no CSP here (the frame also drops its `sandbox` attribute); every other type keeps the package's policy.
 */
export function streamCsp(type: string, csp: string | undefined): string | undefined {
  if (!csp) return undefined;
  return type.split(';')[0].trim().toLowerCase() === 'application/pdf' ? undefined : csp;
}
