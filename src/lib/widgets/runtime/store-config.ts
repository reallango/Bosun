/**
 * `stores: "config"` (level 20): a script action writes the fields its `configMap` names into the settings of the
 * widget instance it ran from. Only those keys are touched; the merged settings keep every other key. The write is
 * audited like a settings change, the widget's cached data is dropped and the poller is asked to collect again, so a
 * collector whose `when` just became true runs right away.
 */
import { rqlite, rowsToObjects } from '@/lib/db/rqlite-client';
import { logAudit, AuditActions } from '@/lib/audit/logger';
import { parseOutput } from '@/lib/widgets/runtime/data';

/** The settings a single action run may write; larger output is refused instead of stored. */
export const MAX_CONFIG_STORE_BYTES = 64 * 1024;
const UNSAFE = new Set(['__proto__', 'prototype', 'constructor']);

type Obj = Record<string, unknown>;

const isObj = (v: unknown): v is Obj => !!v && typeof v === 'object' && !Array.isArray(v);

/** A field of the script's JSON output; a dotted path reads inside it. */
function fieldOf(output: unknown, path: string): unknown {
  let cur = output;
  for (const part of path.split('.')) {
    if (!isObj(cur) && !Array.isArray(cur)) return undefined;
    if (UNSAFE.has(part)) return undefined;
    cur = (cur as Obj)[part];
  }
  return cur;
}

/**
 * The JSON object a script printed. Protocol lines (`[step]`, `DONE`) are tolerated when the object is the last line,
 * which keeps a job's output readable while the script itself only prints the document.
 */
export function parseActionJson(stdout: string): Obj | null {
  const text = String(stdout ?? '').replace(/\u001b\[[0-9;]*[A-Za-z]/g, '').trim();
  if (!text) return null;
  try {
    const parsed = parseOutput('json', text);
    return isObj(parsed) ? parsed : null;
  } catch { /* fall through to the last line that starts an object */ }
  const line = text.split(/\r?\n/).reverse().find(l => l.trim().startsWith('{'));
  if (!line) return null;
  try { const parsed = JSON.parse(line.trim()); return isObj(parsed) ? parsed : null; } catch { return null; }
}

/** The patch a `configMap` names: settings key path -> value, only for the mapped keys the output actually has. */
export function configPatch(configMap: Record<string, string>, output: Obj): { patch: Obj; keys: string[]; missing: string[] } {
  const patch: Obj = {};
  const keys: string[] = [];
  const missing: string[] = [];
  for (const [key, field] of Object.entries(configMap)) {
    const value = fieldOf(output, field);
    if (value === undefined) { missing.push(field); continue; }
    patch[key] = value;
    keys.push(key);
  }
  return { patch, keys, missing };
}

/** Merge dotted settings key paths into a copy of the settings, creating intermediate objects. */
export function mergeConfig(existing: Obj, patch: Obj): Obj {
  const next: Obj = JSON.parse(JSON.stringify(existing));
  for (const [key, value] of Object.entries(patch)) {
    const parts = key.split('.');
    if (parts.some(p => UNSAFE.has(p))) continue;
    let cur: Obj = next;
    for (let i = 0; i < parts.length - 1; i += 1) {
      const p = parts[i];
      if (!isObj(cur[p])) cur[p] = {};
      cur = cur[p] as Obj;
    }
    cur[parts[parts.length - 1]] = value;
  }
  return next;
}

/** The settings row of one widget instance on this server, or null when the id is not such a widget. */
export async function widgetSettings(serverId: string, widgetType: string, widgetId: string): Promise<{ config: Obj } | null> {
  const r = rowsToObjects(await rqlite.query(
    'SELECT config FROM widgets WHERE id = ? AND server_id = ? AND widget_type = ?', [widgetId, serverId, widgetType], { level: 'none' }));
  if (!r.length) return null;
  try {
    const config = JSON.parse(String(r[0].config ?? '{}'));
    return { config: isObj(config) ? config : {} };
  } catch { return { config: {} }; }
}

/** The audit entry a settings change writes; an action that stores settings writes the same one. */
export async function logWidgetConfigChange(opts: {
  serverId: string; widgetType: string; widgetId: string; keys: string[]; userId?: string | null; ip?: string;
  source: 'settings' | 'action'; actionId?: string;
}): Promise<void> {
  try {
    await logAudit({
      userId: opts.userId ?? undefined, serverId: opts.serverId, action: AuditActions.WIDGET_SETTINGS, status: 'success',
      details: JSON.stringify({
        widget: opts.widgetType, widget_id: opts.widgetId, keys: opts.keys.slice(0, 40), source: opts.source,
        ...(opts.actionId ? { action: opts.actionId } : {}),
      }).slice(0, 900),
      ipAddress: opts.ip,
    });
  } catch (err) {
    console.warn('Could not write the widget settings audit entry:', err);
  }
}

/**
 * Write the mapped fields of an action's JSON output into the settings of the widget instance it ran from. Returns
 * the keys written, or an error the caller can show. A run without a widget instance is refused: there is nowhere to
 * save the values.
 */
export async function storeActionConfig(opts: {
  serverId: string; widgetType: string; widgetId: string | undefined; actionId: string;
  configMap: Record<string, string>; stdout: string; userId?: string | null; ip?: string;
}): Promise<{ ok: true; keys: string[] } | { ok: false; error: string }> {
  if (!opts.widgetId) return { ok: false, error: 'This action saves settings, so it must run from a widget on a dashboard' };
  const output = parseActionJson(opts.stdout);
  if (!output) return { ok: false, error: 'The script did not print the JSON object the action saves' };
  const { patch, keys } = configPatch(opts.configMap, output);
  if (!keys.length) return { ok: false, error: 'The script printed none of the fields the action saves' };
  let encoded: string;
  try { encoded = JSON.stringify(patch); } catch { return { ok: false, error: 'The values the action saves cannot be stored as JSON' }; }
  if (Buffer.byteLength(encoded, 'utf8') > MAX_CONFIG_STORE_BYTES) {
    return { ok: false, error: `The values the action saves are larger than ${MAX_CONFIG_STORE_BYTES / 1024} KB` };
  }
  const current = await widgetSettings(opts.serverId, opts.widgetType, opts.widgetId);
  if (!current) return { ok: false, error: 'The widget this action ran from no longer exists' };
  const next = mergeConfig(current.config, patch);
  const nextJson = JSON.stringify(next);
  if (Buffer.byteLength(nextJson, 'utf8') > MAX_CONFIG_STORE_BYTES) {
    return { ok: false, error: `The widget settings would be larger than ${MAX_CONFIG_STORE_BYTES / 1024} KB` };
  }
  await rqlite.execute(
    'UPDATE widgets SET config = ?, updated_at = CURRENT_TIMESTAMP WHERE id = ? AND server_id = ? AND widget_type = ?',
    [nextJson, opts.widgetId, opts.serverId, opts.widgetType]);
  await logWidgetConfigChange({
    serverId: opts.serverId, widgetType: opts.widgetType, widgetId: opts.widgetId, keys,
    userId: opts.userId, ip: opts.ip, source: 'action', actionId: opts.actionId,
  });
  // The widget's own data (and its state, when per instance) was collected under the old settings: drop it and ask the
  // poller to look now, so a collector whose `when` just became true starts instead of waiting for its period.
  await rqlite.execute(
    "DELETE FROM host_snapshots WHERE server_id = ? AND (section IN (?, ?, ?, ?) OR section LIKE ?)",
    [opts.serverId, `pkg:${opts.widgetType}`, `pkg:${opts.widgetType}#${opts.widgetId}`,
      `pkg:${opts.widgetType}:state`, `pkg:${opts.widgetType}:state#${opts.widgetId}`, `pkg:${opts.widgetType}#${opts.widgetId}:%`])
    .catch(err => console.warn('Could not drop the widget data after saving its settings:', err));
  await rqlite.execute('UPDATE servers SET poll_requested_at = ? WHERE id = ?', [Date.now(), opts.serverId]).catch(() => undefined);
  return { ok: true, keys };
}
