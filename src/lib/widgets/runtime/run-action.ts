/**
 * Run a widget action once its permission is settled: by the widget-actions route (the caller holds the permission), or
 * for an approved one-time access request (the approver decided). Validates the parameters, runs the script or command
 * (or starts its job) and writes the audit entry. Answers like the route.
 */
import { NextResponse } from 'next/server';
import type { TokenPayload } from '@/lib/auth/jwt';
import { logAudit, AuditActions } from '@/lib/audit/logger';
import { instanceDetail, instanceIdProblem } from '@/lib/audit/instance';
import { ok, fail } from '@/lib/api/response';
import { runAction, runRegistryAction, runScript, prepareScriptAction, loadInstance, loadServer, type LoadedSpec } from '@/lib/widgets/runtime/execute';
import type { ActionSpec } from '@/lib/widgets/runtime/spec';
import { startJob } from '@/lib/widgets/jobs/runtime';
import { rqlite } from '@/lib/db/rqlite-client';
import { storeActionData } from '@/lib/widgets/runtime/store-data';
import { storeActionConfig } from '@/lib/widgets/runtime/store-config';
import { ParamError, validateParams } from '@/lib/widgets/runtime/command';
import { decryptOrigin, editorFieldsOf, encryptOrigin, maskValues, resolveTokens, sanitizeOrigin } from '@/lib/widgets/jobs/origin';
import { getJob, getOriginEnc, redactParams } from '@/lib/widgets/jobs/store';
import { explainElevatedFor } from '@/lib/widgets/runtime/elevated';
import { unsealParams } from '@/lib/widgets/runtime/dataset-secrets';
import { targetName } from '@/lib/widgets/runtime/sealed-secrets';
import { invalidateActionDatasets, invalidateServerPackageData } from '@/lib/widgets/runtime/invalidate';
import { extraBootPermissions } from '@/lib/widgets/runtime/boot-access';
import { appendPostMessage, runPostStep, type PostStepResult } from '@/lib/widgets/runtime/post-step';
import { hashParamNames, resolveHashParamSecrets } from '@/lib/widgets/runtime/secret-hash';
import { resolveSecretRef, SecretError } from '@/lib/secrets/store';
import { hasPermission } from '@/lib/permissions/authorize';
import { principalInfo } from '@/lib/auth/principal';
import { performServerPower } from '@/lib/servers/power';
import { guardHostBusy } from '@/lib/servers/busy-guard';
import { endpointForDisplay, parseDisplayEndpoint } from '@/lib/display/endpoint';
import { connectTtlSec, createDisplaySession, idleTimeoutMs } from '@/lib/display/session';

/**
 * The one line a script action's result carries. A failure never reports the `DONE` text of a script that then failed:
 * the script's own `ERROR:` line (explained when it is a refusal that another action would answer) or nothing, so the
 * caller falls back to the output and the exit code. Generic: every package's scripts use the same protocol.
 */
export function actionResultMessage(
  result: { success: boolean; protocol: { done: string | null; error: string | null }; stdout?: string },
  explained?: string | null,
): string | null {
  if (result.protocol.error) return explained ?? result.protocol.error;
  if (result.success && result.protocol.done) return result.protocol.done;
  // A package may answer with one JSON object instead of the DONE/ERROR protocol (the File Manager does). Read its
  // human `message`/`error`, never the JSON itself, so a toast never shows `{"ok":true,...}`.
  for (const line of String(result.stdout ?? '').trim().split(/\r?\n/).reverse()) {
    try {
      const body = JSON.parse(line) as { message?: unknown; error?: unknown };
      const text = result.success ? body.message : body.error;
      if (typeof text === 'string' && text.trim()) return text.trim();
    } catch { /* not a JSON result line */ }
  }
  return null;
}

/**
 * The machine-readable line a host-network script prints when it has staged a rollback. `PENDING <token> <seconds>`
 * means core should run the follow-up confirmation with that token; `CONFIRMED <token>` cancels it when the action
 * finished without leaving a pending change (idempotent no-op). Without a PENDING line there is nothing to confirm.
 */
export function pendingChange(stdout: string): { token: string; confirmSec: number } | null {
  let pending: { token: string; confirmSec: number } | null = null;
  const confirmed = new Set<string>();
  for (const raw of stdout.split(/\r?\n/)) {
    const line = raw.trim();
    const p = /^PENDING[ \t]+([A-Za-z0-9._-]+)[ \t]+(\d+)$/.exec(line);
    if (p) { pending = { token: p[1], confirmSec: Number(p[2]) }; continue; }
    const c = /^CONFIRMED[ \t]+([A-Za-z0-9._-]+)$/.exec(line);
    if (c) confirmed.add(c[1]);
  }
  return pending && !confirmed.has(pending.token) ? pending : null;
}

/** The route wraps a result as `{ data: { success, message } }` and an error as `{ error: { message } }`. */
export function followUpOutcome(json: unknown): { success: boolean; message: string | null } {
  const body = json as { data?: { success?: unknown; message?: unknown }; error?: { message?: unknown } } | null;
  const message = body?.data?.message ?? body?.error?.message;
  return { success: body?.data?.success === true, message: typeof message === 'string' ? message : null };
}

export interface ActionBody {
  params?: unknown; confirm?: unknown; ref?: unknown; widgetId?: unknown; origin?: unknown; savedFrom?: unknown;
  /** An optional test-lab instance label, stamped on the audit entries of this run. */
  instance_id?: unknown;
  /** The busy-guard override: honoured only from the REST action route, for a signed-in person with Full access. */
  override_busy?: unknown;
  override_text?: unknown;
}

/** A restart command returns before the host goes down; give it time to come back before the forced poll. */
const POWER_RESTART_SETTLE_MS = 15_000;

/**
 * Ask the server's busy guards before a disruptive action runs. Called after the permission, confirmation, validation
 * and rate limit and immediately before the command or job starts; a power action is covered by performServerPower.
 */
async function busyGuardRefusal(
  auth: TokenPayload, serverId: string, loaded: LoadedSpec, action: ActionSpec, body: ActionBody,
  opts: { ip?: string; allowOverride?: boolean },
): Promise<NextResponse | null> {
  if (!action.disruptive || action.kind === 'power') return null;
  return guardHostBusy(auth, serverId, {
    action: action.id, auditAction: AuditActions.WIDGET_ACTION, widgetType: loaded.type, permission: action.permission, ip: opts.ip,
    allowOverride: opts.allowOverride === true, overrideBusy: body.override_busy, overrideText: body.override_text,
  });
}

export async function runWidgetAction(
  auth: TokenPayload, serverId: string, loaded: LoadedSpec, action: ActionSpec, body: ActionBody,
  opts: { ip?: string; approvedBy?: string; requestId?: string; secrets?: Record<string, string>; followUp?: boolean; ownMode?: boolean; allowOverride?: boolean } = {},
): Promise<NextResponse> {
  const widgetType = loaded.type;
  const actionId = action.id;
  const instanceProblem = instanceIdProblem(body.instance_id);
  if (instanceProblem) return fail(instanceProblem, 400, 'INVALID_PARAMS');
  const instanceStamp = instanceDetail(typeof body.instance_id === 'string' ? body.instance_id : null);
  // Own mode and label stamping read the authenticated caller, never a parameter: a client cannot ask to act as
  // another principal, and a caller that holds only the own permission never reaches the full-permission scripts.
  const principal = principalInfo(auth);
  const principalId = principal.id;
  const extraEnv: Record<string, string> = {};
  if (action.own || action.stamp) {
    extraEnv.BOSUN_PRINCIPAL_ID = principalId;
    extraEnv.BOSUN_PRINCIPAL_NAME = principal.name;
    if (typeof body.instance_id === 'string' && body.instance_id) extraEnv.BOSUN_OWN_INSTANCE = body.instance_id;
  }
  if (opts.ownMode) extraEnv.BOSUN_OWN_PRINCIPAL = principalId;
  const ownStamp = opts.ownMode ? { own_mode: true } : {};
  // A boot action also needs the ordinary read permission of the operation it replaces.
  for (const permission of extraBootPermissions(widgetType, 'action', actionId)) {
    if (!(await hasPermission(auth, permission, serverId))) {
      const path = body.params && typeof body.params === 'object' && typeof (body.params as Record<string, unknown>).path === 'string'
        ? (body.params as Record<string, unknown>).path as string : undefined;
      await logAudit({
        userId: auth.userId, serverId, action: AuditActions.WIDGET_ACTION, status: 'failure',
        details: JSON.stringify({ widget: widgetType, action: actionId, ...instanceStamp, ...(path ? { path } : {}), error: `requires ${permission}` }).slice(0, 900),
        ipAddress: opts.ip,
      });
      return fail(`Not permitted: requires the "${permission}" permission`, 403, 'FORBIDDEN');
    }
  }
  const started = Date.now();
    // What the audit log records: before saved secrets are put back, with text and secret-looking values masked.
    const auditParams = redactParams(body.params);
    const ip = opts.ip;
    // The caller's own parameters, kept for the audit and job records: a secret handle stays a handle there.
    const recordParams = body.params;
    let resolvedSecretValues: string[] = [];

    // An ownership dismissal writes Bosun's report row and runs nothing on the host. The permission check happened above;
    // the row is found by its label id, so a caller cannot clear another server's suggestion.
    if (action.dismiss) {
      const rowId = body.params && typeof body.params === 'object' ? (body.params as Record<string, unknown>)[action.dismiss.rowParam] : undefined;
      if (typeof rowId !== 'string' || !rowId) return fail(`"${action.dismiss.rowParam}" is required`, 400, 'INVALID_PARAMS');
      const { clearOwnershipSuggestion } = await import('@/lib/widgets/ownership/report');
      const cleared = await clearOwnershipSuggestion(serverId, rowId);
      await logAudit({
        userId: auth.userId, serverId, action: AuditActions.WIDGET_ACTION, status: 'success',
        details: JSON.stringify({ widget: widgetType, action: actionId, ...instanceStamp, ...ownStamp, row: rowId, dismissed: cleared }).slice(0, 900),
        durationMs: Date.now() - started, ipAddress: ip,
      });
      return ok({ success: true, message: cleared ? 'Re-attach suggestion dismissed' : 'There was no suggestion to dismiss' });
    }

    // A parameter that feeds a hashed script parameter may carry a secret handle: resolve it here, once, before anything
    // refuses a handle, so the value is only ever hashed. Every other parameter keeps the normal refusal.
    if (action.kind === 'script') {
      const hashNames = hashParamNames(action, loaded.spec.scripts);
      if (hashNames.length) {
        try {
          const resolved = await resolveHashParamSecrets(body.params, hashNames, {
            serverId, actionName: actionId, principal: auth, ip, resolve: resolveSecretRef,
          });
          if (resolved.params !== body.params) {
            body.params = resolved.params;
            resolvedSecretValues = resolved.values;
          }
        } catch (error) {
          await logAudit({
            userId: auth.userId, serverId, action: AuditActions.WIDGET_ACTION, status: 'failure',
            details: JSON.stringify({ widget: widgetType, action: actionId, ...(opts.approvedBy ? { approved_by: opts.approvedBy, request: opts.requestId } : {}), params: auditParams, error: (error instanceof Error ? error.message : String(error)).slice(0, 300) }).slice(0, 900),
            ipAddress: ip,
          });
          if (error instanceof SecretError) return fail(error.message, error.status, error.code);
          throw error;
        }
      }
    }

    // Values the person saw sealed (dataset-secrets) and sent back unchanged: open them for this server and target only.
    let unsealed: string[] = [];
    try {
      const target = targetName(action, body.params);
      const p = unsealParams(body.params, { serverId, target });
      const o = unsealParams(body.origin, { serverId, target });
      body.params = p.params;
      body.origin = o.params;
      unsealed = [...p.opened, ...o.opened];
    } catch (e) { return fail(e instanceof Error ? e.message : 'A hidden value can no longer be used', 409, 'SEALED_GONE'); }

    // A registry action ("Test login") runs inside Bosun against the registry: no host and no token to one.
    if (action.runtime === 'registry') {
      try {
        const r = await runRegistryAction(serverId, loaded, action, body.params);
        await logAudit({
          userId: auth.userId, serverId, action: AuditActions.WIDGET_ACTION, status: r.success ? 'success' : 'failure',
          details: JSON.stringify({ widget: widgetType, action: actionId, ...instanceStamp, ...ownStamp, ...(opts.approvedBy ? { approved_by: opts.approvedBy, request: opts.requestId } : {}), params: auditParams, registry: true, message: r.stdout.slice(0, 200) }).slice(0, 900),
          durationMs: Date.now() - started, ipAddress: ip,
        });
        return ok({ success: r.success, output: r.stdout, error: r.stderr, exitCode: r.exitCode, timedOut: r.timedOut, message: r.stdout });
      } catch (error) {
        await logAudit({
          userId: auth.userId, serverId, action: AuditActions.WIDGET_ACTION, status: 'failure',
          details: JSON.stringify({ widget: widgetType, action: actionId, ...instanceStamp, ...ownStamp, ...(opts.approvedBy ? { approved_by: opts.approvedBy, request: opts.requestId } : {}), params: auditParams, registry: true, error: String(error).slice(0, 300) }).slice(0, 900),
          ipAddress: ip,
        });
        if (error instanceof ParamError) return fail(error.message, 400, 'INVALID_PARAMS');
        throw error;
      }
    }

    // Version 2 power action: Bosun's own restart/shutdown, with the same permission, confirmation, rate limit,
    // sudo check and audit entry as the server power menu. Nothing of the package runs.
    if (action.kind === 'power') {
      const outcome = await performServerPower(auth, serverId, action.power, body.confirm, ip, {
        allowOverride: opts.allowOverride === true, overrideBusy: body.override_busy, overrideText: body.override_text,
      });
      if (!outcome.ok) return outcome.response;
      await logAudit({
        userId: auth.userId, serverId, action: AuditActions.WIDGET_ACTION, status: 'success',
        details: JSON.stringify({ widget: widgetType, action: actionId, ...instanceStamp, ...ownStamp, ...(opts.approvedBy ? { approved_by: opts.approvedBy, request: opts.requestId } : {}), power: action.power }).slice(0, 900),
        ipAddress: ip,
      });
      // The host is about to go down: everything the package collectors stored for it is stale, and polling now would
      // only collect the pre-reboot answer again. Drop it and ask for a forced poll once the host has had time to come
      // back; a poll that still fails forces a full collection when the connection returns.
      await invalidateServerPackageData(serverId);
      if (outcome.action === 'restart') {
        await rqlite.execute('UPDATE servers SET poll_requested_at = ? WHERE id = ?', [Date.now() + POWER_RESTART_SETTLE_MS, serverId]).catch(() => undefined);
      }
      return ok({ success: true, action: outcome.action });
    }

    // Level 21 display action: the package's display script prints the endpoint; core creates the short-lived session
    // (bound to this principal) and returns the URL of the console page. Nothing VM-specific is known here.
    if (action.kind === 'display') {
      const scriptId = action.display?.script;
      const targetParam = action.target && 'param' in action.target ? action.target.param : undefined;
      const targetValue = targetParam && body.params && typeof body.params === 'object'
        ? String((body.params as Record<string, unknown>)[targetParam] ?? '').trim() : '';
      if (!scriptId) return fail('This display action has no script', 400, 'NOT_RUNNABLE');
      if (!targetValue) return fail('The display action needs a target', 400, 'INVALID_PARAMS');
      try {
        const r = await runScript(serverId, loaded, scriptId, body.params);
        if (!r.success) {
          const message = r.protocol.error || r.stderr.trim().split('\n').pop() || 'The display script failed';
          await logAudit({
            userId: auth.userId, serverId, action: AuditActions.WIDGET_ACTION, status: 'failure',
            details: JSON.stringify({ widget: widgetType, action: actionId, ...instanceStamp, ...ownStamp, params: auditParams, error: message.slice(0, 300) }).slice(0, 900),
            ipAddress: ip,
          });
          return fail(message, 409, 'DISPLAY_UNAVAILABLE');
        }
        const parsed = parseDisplayEndpoint(r.stdout);
        if (!parsed.ok) return fail(parsed.error, 409, 'DISPLAY_UNAVAILABLE');
        const resolved = endpointForDisplay(parsed.value, action.display, { widgetType, actionId, targetParam });
        if (!resolved.ok) return fail(resolved.error, 409, 'DISPLAY_UNAVAILABLE');
        const endpoint = resolved.value;
        const snapshot = endpoint.protocol === 'snapshot';
        const session = await createDisplaySession({
          userId: auth.userId, serverId, vmId: targetValue, vmName: endpoint.name ?? null,
          protocol: endpoint.protocol, host: endpoint.host ?? '127.0.0.1', port: endpoint.port ?? 0, password: endpoint.password,
          warning: endpoint.warning ?? null, permission: action.permission,
          config: snapshot
            ? { type: 'snapshot', provider: endpoint.provider, screenshot: endpoint.screenshot, input: endpoint.input, widgetType, actionId, targetParam }
            : null,
        });
        await logAudit({
          userId: auth.userId, serverId, action: 'display.open', status: 'success',
          details: `session ${session.id} (${endpoint.protocol}) for ${targetValue}${endpoint.name ? ` (${endpoint.name})` : ''}`,
          ipAddress: ip,
        });
        return ok({
          success: true,
          display: {
            sessionId: session.id,
            url: `/display/${session.id}`,
            protocol: endpoint.protocol,
            name: endpoint.name ?? null,
            warning: endpoint.warning ?? null,
            expiresInSec: connectTtlSec(),
            idleTimeoutSec: Math.round(idleTimeoutMs() / 1000),
          },
        });
      } catch (error) {
        await logAudit({
          userId: auth.userId, serverId, action: AuditActions.WIDGET_ACTION, status: 'failure',
          details: JSON.stringify({ widget: widgetType, action: actionId, ...instanceStamp, ...ownStamp, params: auditParams, error: String(error).slice(0, 300) }).slice(0, 900),
          ipAddress: ip,
        });
        if (error instanceof ParamError) return fail(error.message, 400, 'INVALID_PARAMS');
        throw error;
      }
    }

    // Version 2 script action: the variant that applies to this host runs its package script. With `job: true` it runs
    // in the background (answers 202 with the job to follow), otherwise the answer comes when the script ends.
    if (action.kind === 'script') {
      try {
        // A screen reopened from a job: the placeholders of its saved secrets are replaced by the real values here, on the server.
        let savedSecrets: string[] = [];
        if (typeof body.savedFrom === 'string') {
          const old = await getJob(body.savedFrom);
          const oldOrigin = old && old.widgetType === widgetType && old.serverId === serverId && (old.userId === auth.userId || auth.role === 'admin') ? decryptOrigin(await getOriginEnc(old.id)) : null;
          if (!oldOrigin) return fail('The saved values of that task are no longer available: fill the screen in again.', 409, 'SAVED_GONE');
          savedSecrets = oldOrigin.secrets;
        }
        try {
          if (savedSecrets.length) { body.params = resolveTokens(body.params, savedSecrets); if (body.origin) body.origin = resolveTokens(body.origin, savedSecrets); }
        } catch (e) { return fail(e instanceof Error ? e.message : 'A saved value is no longer available', 409, 'SAVED_GONE'); }
        const instance = await loadInstance(serverId, widgetType, body.widgetId);
        if (action.stores === 'config' && !instance) return fail('This action saves settings, so it must run from a widget on a dashboard', 400, 'WIDGET_REQUIRED');
        const prepared = await prepareScriptAction(serverId, loaded, action, body.params, instance);
        // Validated and permitted: ask the server's guards now, before the job or the first script starts.
        const busy = await busyGuardRefusal(auth, serverId, loaded, action, body, opts);
        if (busy) return busy;
        if (action.job) {
          // Keep where it came from, with the secrets taken out and encrypted, so the screen can be reopened to correct it.
          let originEnc: string | null = null;
          let scrub: string[] = [...unsealed, ...resolvedSecretValues];
          const origin = sanitizeOrigin(body.origin);
          if (origin && instance) {
            const masked = maskValues(editorFieldsOf(loaded.spec.screens?.[origin.screenId]), origin.values);
            scrub = [...unsealed, ...resolvedSecretValues, ...masked.secrets];
            originEnc = encryptOrigin({ screenId: origin.screenId, context: origin.context, values: masked.values, secrets: masked.secrets });
          }
          // A resolved handle stays a handle in the record, so the plaintext is never stored with the job.
          const jobParams = resolvedSecretValues.length ? recordParams : body.params;
          const { job } = await startJob({ serverId, loaded, action, prepared, userId: auth.userId, params: (jobParams && typeof jobParams === 'object' ? jobParams : {}) as Record<string, unknown>, instanceId: instance?.id, ip, originEnc, scrub, extraEnv });
          await logAudit({
            userId: auth.userId, serverId, action: AuditActions.WIDGET_ACTION, status: 'success',
            details: JSON.stringify({ widget: widgetType, action: actionId, ...instanceStamp, ...ownStamp, ...(opts.approvedBy ? { approved_by: opts.approvedBy, request: opts.requestId } : {}), job: job.id, started: true, params: auditParams }).slice(0, 900), ipAddress: ip,
          });
          return ok({ jobId: job.id, status: job.status }, { status: 202 });
        }
        if (prepared.before) {
          const b = await runScript(serverId, loaded, prepared.before.scriptId, prepared.before.args, { credentials: prepared.before.credentials, extraEnv });
          if (!b.success || b.protocol.error) {
            const message = b.protocol.error || b.stderr.trim().split('\n').pop() || 'The script that must run first failed';
            await logAudit({
              userId: auth.userId, serverId, action: AuditActions.WIDGET_ACTION, status: 'failure',
              details: JSON.stringify({ widget: widgetType, action: actionId, ...instanceStamp, ...ownStamp, ...(opts.approvedBy ? { approved_by: opts.approvedBy, request: opts.requestId } : {}), params: auditParams, before: prepared.before.scriptId, error: message.slice(0, 300) }).slice(0, 900), ipAddress: ip,
            });
            return fail(`The action did not run because "${prepared.before.scriptId}" failed: ${message}`, 500, 'BEFORE_FAILED');
          }
        }
        const r = await runScript(serverId, loaded, prepared.scriptId, prepared.args, { credentials: prepared.credentials, secrets: opts.secrets, extraEnv });
        let ran = r.success && !r.protocol.error;
        if (ran && action.stores === 'data') await storeActionData(serverId, loaded.type, loaded.spec.data, instance?.id, r.stdout);
        let saved: { ok: true; keys: string[] } | { ok: false; error: string } | null = null;
        if (ran && action.stores === 'config') {
          saved = await storeActionConfig({
            serverId, widgetType, widgetId: instance?.id, actionId, configMap: action.configMap ?? {}, stdout: r.stdout,
            userId: auth.userId, ip,
          });
        }
        // The action changed something on the host: have the poller look again now (state and data), not at its next period.
        if (ran && action.after === 'refresh') await rqlite.execute('UPDATE servers SET poll_requested_at = ? WHERE id = ?', [Date.now(), serverId]).catch(() => undefined);
        const explained = r.protocol.error ? await explainElevatedFor(r.protocol.error, action, loaded.spec.actions) : null;
        let message = actionResultMessage({ success: ran, protocol: r.protocol, stdout: r.stdout }, explained);
        // A follow-up runs as a separate action, so it is a new command on the host (the pool reconnects when the
        // connection the first action used is gone). This is how a risky network change is confirmed from outside the
        // session that made it; when it fails, the detached rollback timer restores the old configuration.
        let followUp: { action: string; success: boolean; message: string | null } | undefined;
        // A network action that changes the host can lose the SSH session after it applied the change and before it
        // printed DONE. The script leaves `pending` and a detached rollback; a new connection must confirm it. Retry
        // the follow-up for most of the rollback window so the change is kept when the host is reachable again.
        const droppedAfterApply = !ran && !r.protocol.done && !r.protocol.error;
        // Only a script that actually armed a rollback prints PENDING; a plain create/delete has nothing to confirm.
        const pending = pendingChange(r.stdout);
        if (action.followUp && !opts.followUp && pending && (ran || droppedAfterApply)) {
          const target = loaded.spec.actions.find(a => a.id === action.followUp);
          if (target) {
            const params: Record<string, unknown> = {};
            for (const [name, p] of Object.entries(target.params)) {
              const given = body.params && typeof body.params === 'object' ? (body.params as Record<string, unknown>)[name] : undefined;
              params[name] = given === undefined ? p.default : given;
            }
            if ('token' in target.params) params.token = pending.token;
            const confirmSec = Math.min(600, Math.max(15, pending.confirmSec || 180));
            const retryUntil = Date.now() + Math.max(2, confirmSec - 15) * 1000;
            let outcome = { success: false, message: null as string | null };
            for (;;) {
              const res = await runWidgetAction(auth, serverId, loaded, target, { params, widgetId: body.widgetId, instance_id: body.instance_id }, { ...opts, followUp: true });
              outcome = followUpOutcome(await res.clone().json().catch(() => null));
              const text = outcome.message ?? '';
              // These two are answers, not transient connection failures: retrying cannot change them.
              if (text.startsWith('No network change is waiting') || text.includes('already rolled back')) break;
              if (outcome.success || Date.now() >= retryUntil) break;
              await new Promise(resolve => setTimeout(resolve, 2000));
            }
            followUp = { action: target.id, success: outcome.success, message: outcome.message };
            if (outcome.success) {
              if (!ran) { ran = true; message = 'The change was applied before the connection dropped; confirmed by a new connection.'; }
              else message = `${message ? `${message} ` : ''}Confirmed by a new connection.`.trim();
            } else if (!ran && !(outcome.message ?? '').startsWith('No network change is waiting')) {
              // The action did apply (there was a pending change) but the host has not answered the follow-up yet.
              // Keep the success result: the detached timer rolls it back if Bosun never reconnects.
              ran = true;
              message = `The change was applied, waiting for confirmation (rolls back in ${confirmSec} s if Bosun cannot reconnect).`;
            } else {
              message = `${message ? `${message} ` : ''}The confirmation (${target.id}) failed${followUp.message ? `: ${followUp.message}` : ''}; the change will be rolled back unless you confirm from the Networks page.`.trim();
            }
          }
        }
        let post: PostStepResult | null = null;
        if (ran && (!saved || saved.ok)) {
          post = await runPostStep({ serverId, loaded, action, success: true, instanceId: instance?.id, actionArgs: prepared.args, stdout: r.stdout, as: loaded.spec.scripts?.[prepared.scriptId]?.as ?? action.as });
          message = appendPostMessage(message, post);
        }
        if (ran) await invalidateActionDatasets(serverId, widgetType, action);
        await logAudit({
          userId: auth.userId, serverId, action: AuditActions.WIDGET_ACTION, status: ran && (!saved || saved.ok) ? 'success' : 'failure',
          details: JSON.stringify({
            widget: widgetType, action: actionId, ...instanceStamp, ...ownStamp, ...(opts.approvedBy ? { approved_by: opts.approvedBy, request: opts.requestId } : {}),
            as: action.as, params: auditParams, exitCode: r.exitCode, output: r.stdout.slice(0, 200),
            ...(saved?.ok ? { stored: saved.keys } : {}), ...(saved && !saved.ok ? { error: saved.error.slice(0, 300) } : {}),
            ...(post ? { post: post.audit } : {}),
          }).slice(0, 900),
          durationMs: Date.now() - started, ipAddress: ip,
        });
        if (saved && !saved.ok) return fail(saved.error, 500, 'CONFIG_NOT_STORED');
        return ok({ success: ran, output: r.stdout, error: r.stderr, exitCode: r.exitCode, timedOut: r.timedOut, message, ...(followUp ? { followUp } : {}) });
      } catch (error) {
        await logAudit({
          userId: auth.userId, serverId, action: AuditActions.WIDGET_ACTION, status: 'failure',
          details: JSON.stringify({ widget: widgetType, action: actionId, ...instanceStamp, ...ownStamp, ...(opts.approvedBy ? { approved_by: opts.approvedBy, request: opts.requestId } : {}), params: auditParams, error: String(error).slice(0, 300) }).slice(0, 900), ipAddress: ip,
        });
        if (error instanceof ParamError) return fail(error.message, 400, 'INVALID_PARAMS');
        throw error;
      }
    }
    try {
      // A command action is validated here before the guard is asked, so an invalid request costs no check on the host.
      if (action.disruptive) validateParams(action, body.params, (await loadServer(serverId)).platform);
      const busy = await busyGuardRefusal(auth, serverId, loaded, action, body, opts);
      if (busy) return busy;
      const r = await runAction(serverId, action, body.params);
      if (r.success) await invalidateActionDatasets(serverId, widgetType, action);
      await logAudit({
        userId: auth.userId, serverId, action: AuditActions.WIDGET_ACTION, status: r.success ? 'success' : 'failure',
        details: JSON.stringify({ widget: widgetType, action: actionId, ...instanceStamp, ...ownStamp, ...(opts.approvedBy ? { approved_by: opts.approvedBy, request: opts.requestId } : {}), as: action.as, params: auditParams, exitCode: r.exitCode, output: r.stdout.slice(0, 200) }).slice(0, 900),
        durationMs: Date.now() - started, ipAddress: ip,
      });
      return ok({ success: r.success, output: r.stdout, error: r.stderr, exitCode: r.exitCode, timedOut: r.timedOut });
    } catch (error) {
      await logAudit({
        userId: auth.userId, serverId, action: AuditActions.WIDGET_ACTION, status: 'failure',
        details: JSON.stringify({ widget: widgetType, action: actionId, ...instanceStamp, ...ownStamp, ...(opts.approvedBy ? { approved_by: opts.approvedBy, request: opts.requestId } : {}), params: auditParams, error: String(error).slice(0, 300) }).slice(0, 900), ipAddress: ip,
      });
      if (error instanceof ParamError) return fail(error.message, 400, 'INVALID_PARAMS');
      throw error;
    }
}