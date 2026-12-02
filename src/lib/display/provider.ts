/**
 * Finds the package that offers a display for a target and runs its `display` script. This is how the generic MCP
 * tools accept a `server_id` + VM id instead of a session id: the only thing core needs to know is that some installed
 * package declared an action of kind `display` whose target is the value the caller passed.
 */
import { rqlite, rowsToObjects } from '@/lib/db/rqlite-client';
import { loadWidgetSpec, runScript, type LoadedSpec } from '@/lib/widgets/runtime/execute';
import type { ActionSpec } from '@/lib/widgets/runtime/spec';
import { parseDisplayEndpoint, type DisplayEndpoint } from './endpoint';

export interface DisplayProvider {
  widgetType: string;
  actionId: string;
  permission: string;
  action: ActionSpec;
  loaded: LoadedSpec;
}

/** Every `display` action of every enabled package widget. */
export async function findDisplayProviders(): Promise<DisplayProvider[]> {
  const rows = rowsToObjects(await rqlite.query(
    'SELECT type FROM custom_widgets WHERE package_id IS NOT NULL AND spec IS NOT NULL AND enabled = 1 ORDER BY display_name',
  ));
  const out: DisplayProvider[] = [];
  for (const row of rows) {
    const loaded = await loadWidgetSpec(String(row.type)).catch(() => null);
    if (!loaded) continue;
    for (const action of loaded.spec.actions) {
      if (action.kind !== 'display' || !action.display) continue;
      out.push({ widgetType: loaded.type, actionId: action.id, permission: action.permission, action, loaded });
    }
  }
  return out;
}

/** Pick the provider for a target, optionally narrowed by widget type or action id. */
export async function resolveDisplayProvider(opts: {
  serverId: string; vmId: string; widgetType?: string; actionId?: string;
}): Promise<DisplayProvider> {
  const providers = await findDisplayProviders();
  const matching = providers.filter(p => {
    if (opts.widgetType && p.widgetType !== opts.widgetType) return false;
    if (opts.actionId && p.actionId !== opts.actionId) return false;
    return !!p.action.target && 'param' in p.action.target;
  });
  if (!matching.length) {
    throw new Error('No installed widget offers a display for this target. Open the console from the widget first.');
  }
  return matching[0];
}

export interface ProviderRun {
  ok: boolean;
  endpoint?: DisplayEndpoint;
  error?: string;
}

/** Run the provider's display script with `{ <target param>: vmId }` and any declared defaults. */
export async function runDisplayProvider(serverId: string, provider: DisplayProvider, params: Record<string, unknown> = {}): Promise<ProviderRun> {
  const scriptId = provider.action.display?.script;
  if (!scriptId) return { ok: false, error: 'The display action has no script.' };
  const target = provider.action.target && 'param' in provider.action.target ? provider.action.target.param : undefined;
  const args = { ...(target ? { [target]: params[target] } : {}), ...params };
  try {
    const r = await runScript(serverId, provider.loaded, scriptId, args);
    if (!r.success) {
      return { ok: false, error: r.protocol.error || r.stderr.trim().split('\n').pop() || 'The display script failed.' };
    }
    const parsed = parseDisplayEndpoint(r.stdout);
    if (!parsed.ok) return { ok: false, error: parsed.error };
    const display = provider.action.display;
    const targetParam = target ?? 'id';
    const snapshot = parsed.value.protocol === 'snapshot';
    if (display?.type === 'snapshot' && !snapshot) {
      return { ok: false, error: 'The display script must report protocol=snapshot for this action.' };
    }
    if (display?.type === 'vnc' && snapshot) {
      return { ok: false, error: 'The display script reported a snapshot but the action declares VNC.' };
    }
    if (snapshot) {
      if (!display?.screenshot || !display?.input) {
        return { ok: false, error: 'The snapshot display action has no screenshot/input script.' };
      }
      return {
        ok: true,
        endpoint: {
          ...parsed.value,
          protocol: 'snapshot',
          screenshot: display.screenshot,
          input: display.input,
          widgetType: provider.widgetType,
          actionId: provider.actionId,
          targetParam,
        },
      };
    }
    return { ok: true, endpoint: { ...parsed.value, widgetType: provider.widgetType, actionId: provider.actionId, targetParam } };
  } catch (err) {
    return { ok: false, error: err instanceof Error ? err.message : String(err) };
  }
}
