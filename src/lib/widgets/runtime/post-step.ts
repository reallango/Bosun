/**
 * Level 32: the action-level `post` step. After a write succeeds, core runs one more package script as the service
 * account with values read from the widget's stored settings (never from the request) and the destination paths the
 * action itself reported in its `touched` result array. A post failure is a warning on a successful action, never a
 * failed write, because the bytes are already on the host.
 */
import { rqlite, rowsToObjects } from '@/lib/db/rqlite-client';
import { configValue } from '@/lib/collect/package-state';
import { loadShellTarget } from '@/lib/ssh/shell-target';
import { runScript, type LoadedSpec } from './execute';
import { evalCond, type ActionSpec, type RunAs } from './spec';
import type { ScriptSpec } from './spec-v2';

export interface PostStepInput {
  serverId: string;
  loaded: LoadedSpec;
  action: ActionSpec;
  /** Only a successful action gets its post step. */
  success: boolean;
  /** The widget instance the action ran from; when absent, the first instance of the type on the server is used. */
  instanceId?: string | null;
  /** The validated arguments of the action that just ran. Only `jail` is read. */
  actionArgs?: Record<string, unknown>;
  /** The action's stdout, from which the `touched` array is read. */
  stdout: string;
  /** The account the selected variant actually ran as; defaults to the action's own `as`. */
  as?: RunAs;
}

export interface PostStepResult {
  /** What the toast or job message adds, or null when there is nothing to say. */
  message: string | null;
  /** A clear warning when the post step could not apply its policy; the action itself still succeeded. */
  warning: string | null;
  /** The compact facts the audit entry records (counts, owner, modes; never contents). */
  audit: Record<string, unknown>;
}

/** The most destination paths one action may hand to its post step. */
export const MAX_POST_TOUCHED = 4096;
/** A text parameter may carry at most 64 KiB and 2000 lines, so a long list is split into several post runs. */
const TOUCHED_CHUNK_BYTES = 60_000;
const TOUCHED_CHUNK_LINES = 2000;

/** The paths an action reported as its destination items. Only absolute strings are accepted. */
export function actionResultTouched(stdout: string): { paths: string[]; truncated: boolean } {
  for (const raw of String(stdout ?? '').trim().split(/\r?\n/).reverse()) {
    const line = raw.trim();
    if (!line.startsWith('{')) continue;
    let body: unknown;
    try { body = JSON.parse(line); } catch { continue; }
    if (!body || typeof body !== 'object' || Array.isArray(body)) continue;
    const list = (body as { touched?: unknown }).touched;
    if (!Array.isArray(list)) continue;
    const seen = new Set<string>();
    const paths: string[] = [];
    let truncated = false;
    for (const value of list) {
      if (typeof value !== 'string' || !value.startsWith('/') || value.length > 4096 || value.includes('\u0000')) continue;
      if (seen.has(value)) continue;
      seen.add(value);
      if (paths.length >= MAX_POST_TOUCHED) { truncated = true; break; }
      paths.push(value);
    }
    return { paths, truncated };
  }
  return { paths: [], truncated: false };
}

/** The stored settings of the widget instance, or of the first widget of this type when the caller named none. */
async function storedConfig(serverId: string, widgetType: string, instanceId?: string | null): Promise<Record<string, unknown>> {
  const parse = (text: unknown): Record<string, unknown> | null => {
    try {
      const value = JSON.parse(String(text ?? '{}'));
      return value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : null;
    } catch { return null; }
  };
  if (typeof instanceId === 'string' && instanceId) {
    const row = rowsToObjects(await rqlite.query(
      'SELECT config FROM widgets WHERE id = ? AND server_id = ? AND widget_type = ?', [instanceId, serverId, widgetType], { level: 'none' },
    ))[0];
    const parsed = row ? parse(row.config) : null;
    if (parsed) return parsed;
  }
  const row = rowsToObjects(await rqlite.query(
    'SELECT config FROM widgets WHERE server_id = ? AND widget_type = ? ORDER BY created_at, id LIMIT 1', [serverId, widgetType], { level: 'none' },
  ))[0];
  return (row && parse(row.config)) ?? {};
}

/**
 * The settings a post script receives. A missing (or empty) stored value takes the post script parameter's default, so
 * an older widget instance that never stored the key gets the package's default without a migration.
 */
export function postSettings(config: Record<string, unknown>, script: ScriptSpec, keys: readonly string[]): Record<string, string> {
  const out: Record<string, string> = {};
  for (const key of keys) {
    const raw = configValue(config, key);
    if (raw === undefined || raw === null || raw === '') {
      const fallback = script.params[key]?.default;
      out[key] = fallback === undefined ? '' : String(fallback);
    } else {
      out[key] = String(raw);
    }
  }
  return out;
}

/** The server fields a post condition reads; `os_type` is how a package can make a preset apply on one host type. */
async function postServer(serverId: string): Promise<Record<string, unknown>> {
  const row = rowsToObjects(await rqlite.query(
    'SELECT id, name, hostname, platform, os_type, os_version FROM servers WHERE id = ?', [serverId], { level: 'none' },
  ))[0];
  return row ?? {};
}

function lastJsonObject(stdout: string): Record<string, unknown> | null {
  for (const raw of String(stdout ?? '').trim().split(/\r?\n/).reverse()) {
    const line = raw.trim();
    if (!line.startsWith('{')) continue;
    try {
      const value = JSON.parse(line);
      if (value && typeof value === 'object' && !Array.isArray(value)) return value as Record<string, unknown>;
    } catch { /* not the result line */ }
  }
  return null;
}

function text(value: unknown, max = 400): string | null {
  return typeof value === 'string' && value.trim() ? value.trim().slice(0, max) : null;
}

/** The audit entry: the script's scalar result fields (counts, owner, modes), never its message or any content. */
function auditOf(script: string, body: Record<string, unknown> | null, extra: Record<string, unknown> = {}): Record<string, unknown> {
  const out: Record<string, unknown> = { script, ...extra };
  if (!body) return out;
  for (const [key, raw] of Object.entries(body)) {
    if (key === 'message' || key === 'warning' || key === 'touched') continue;
    if (typeof raw === 'number' && Number.isFinite(raw)) out[key] = Math.floor(raw);
    else if (typeof raw === 'boolean') out[key] = raw;
    else if (typeof raw === 'string' && raw.length <= 64) out[key] = raw;
  }
  const warning = text(body.warning, 300);
  if (warning) out.warning = warning;
  return out;
}

/**
 * Run the action's post step. It never throws: a failure becomes a warning, and the caller keeps the action's success.
 * A null answer means the step did not run (no post, a condition that does not hold, or nothing was touched).
 */
export async function runPostStep(input: PostStepInput): Promise<PostStepResult | null> {
  const { serverId, loaded, action, success } = input;
  const post = action.post;
  if (!success || !post) return null;
  const script = loaded.spec.scripts?.[post.script];
  if (!script) return null;
  try {
    const config = await storedConfig(serverId, loaded.type, input.instanceId);
    const settings = postSettings(config, script, post.settings);
    if (post.when && !evalCond(post.when, { config: { ...config, ...settings }, server: await postServer(serverId) })) return null;
    const touched = actionResultTouched(input.stdout);
    if (!touched.paths.length) return null;
    const wroteAs = input.as ?? action.as;
    let writeUser = '';
    if (wroteAs === 'shell') {
      try { writeUser = (await loadShellTarget(serverId)).config.username; } catch { writeUser = ''; }
    }
    // The stored `jail` setting is the widget's own boundary; a request cannot widen it for the post step.
    const storedJail = typeof config.jail === 'string' && config.jail.startsWith('/') ? config.jail : null;
    const jail = storedJail ?? (input.actionArgs && typeof input.actionArgs.jail === 'string' ? input.actionArgs.jail : '/');
    const base: Record<string, string> = { ...settings, jail, wrote_as: wroteAs, write_user: writeUser };
    const encoded = touched.paths.map(path => Buffer.from(path, 'utf8').toString('base64'));
    const chunks: string[][] = [];
    let chunk: string[] = [];
    let chunkBytes = 0;
    for (const line of encoded) {
      if (chunk.length && (chunkBytes + line.length + 1 > TOUCHED_CHUNK_BYTES || chunk.length >= TOUCHED_CHUNK_LINES)) {
        chunks.push(chunk); chunk = []; chunkBytes = 0;
      }
      chunk.push(line);
      chunkBytes += line.length + 1;
    }
    if (chunk.length) chunks.push(chunk);
    const extra = touched.truncated ? { touched_truncated: true } : {};
    const totals: Record<string, number> = {};
    const flags: Record<string, boolean> = {};
    let applied = false;
    let warning: string | null = null;
    let message: string | null = null;
    let first: Record<string, unknown> | null = null;
    let skippedAll = true;
    for (const part of chunks) {
      const r = await runScript(serverId, loaded, post.script, { ...base, touched: part.join('\n') });
      const body = lastJsonObject(r.stdout);
      if (!r.success && !body) {
        const detail = r.stderr.trim().split('\n').filter(Boolean).pop() || `exit ${r.exitCode}`;
        warning = `Ownership was not applied: ${detail.slice(0, 240)}`;
        return { message: warning, warning, audit: auditOf(post.script, null, { ...extra, ...totals, error: detail.slice(0, 240) }) };
      }
      if (!body) continue;
      const skipped = body.skipped === true;
      if (!skipped) {
        skippedAll = false;
        first ??= body;
        applied = applied || body.applied === true;
        for (const [key, value] of Object.entries(body)) {
          if (typeof value === 'number' && Number.isFinite(value) && value > 0) totals[key] = (totals[key] ?? 0) + Math.floor(value);
          else if (typeof value === 'boolean') flags[key] = (flags[key] ?? false) || value;
        }
      }
      // A script may report a problem even when it decided there was nothing to change; that warning must reach the
      // action result, not disappear with the skip.
      const partWarning = text(body.warning, 300);
      if (partWarning) { skippedAll = false; warning = partWarning; break; }
      if (skipped) continue;
      message = text(body.message, 300) ?? message;
    }
    if (skippedAll) return { message: null, warning: null, audit: auditOf(post.script, null, extra) };
    if (touched.truncated) {
      const more = `Ownership was applied to only the first ${MAX_POST_TOUCHED} destinations`;
      warning = warning ? `${warning}; ${more}` : more;
    }
    const aggregate: Record<string, unknown> = { ...(first ?? {}), ...totals, ...flags, applied, ...(warning ? { warning } : {}) };
    return {
      message: warning ?? message,
      warning,
      audit: auditOf(post.script, aggregate, extra),
    };
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error);
    const warning = `Ownership was not applied: ${detail.slice(0, 240)}`;
    return { message: warning, warning, audit: auditOf(post.script, null, { error: detail.slice(0, 240) }) };
  }
}

/** Add the post step's message to an action's message, without a doubled full stop. */
export function appendPostMessage(message: string | null, post: PostStepResult | null): string | null {
  if (!post?.message) return message;
  if (!message) return post.message;
  const left = message.replace(/\.\s*$/, '');
  return `${left}. ${post.message}`;
}
