'use client';

import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { Eye, EyeOff, Loader2, RefreshCw } from 'lucide-react';
import { fetchWithAuth } from '@/lib/api/fetchWithAuth';
import { readJson } from '@/lib/api/readJson';
import type { ScreenSpec } from '@/lib/widgets/runtime/spec-screens';
import type { CredentialKindView, CredentialResult, CredentialWriteView } from '@/lib/widgets/runtime/credential-view';
import { screenArgs, text, type DatasetLoadState, type PublicActionLike, type ViewContext } from '@/lib/widgets/runtime/layout';
import { joinedAliases } from '@/lib/widgets/runtime/join';
import { applyStored, EMPTY_STORED, storedEntries, type StoredPayload } from '@/lib/widgets/runtime/stored-display';
import { LayoutBlocks, type LayoutUi } from './LayoutView';
import { TrendProvider } from './trends';
import { buttonClass } from './styles';

type Datasets = Record<string, unknown>;

/**
 * Loads the datasets a screen asks for. The stored copies come first, in one batch request
 * (POST /api/servers/:id/widget-datasets/:type/stored) and are shown as soon as they arrive; then each dataset is
 * loaded live (POST /api/servers/:id/widget-datasets/:type/:dataset), each with the arguments its `load` entry takes
 * from the screen's context. `reload` loads them again (after something was changed).
 */
export function useScreenDatasets(serverId: string, widgetType: string, screen: ScreenSpec | null, context: ViewContext, canLoad?: (dataset: string) => boolean, widgetId?: string) {
  const [datasets, setDatasets] = useState<Datasets>({});
  const [errors, setErrors] = useState<Record<string, string>>({});
  const [loading, setLoading] = useState(false);
  const [loadedAt, setLoadedAt] = useState(0);
  // Secret values come back sealed; with `reveal` the datasets are asked for the real values (audited on the server).
  const [reveal, setReveal] = useState(false);
  const [revealDenied, setRevealDenied] = useState(false);
  const [loadedRevealed, setLoadedRevealed] = useState(false);
  // A list another table joins (a slow registry check) must not hold back the screen's first paint: its table shows
  // its own rows with a "Checking…" placeholder until it arrives.
  const deferred = useMemo(() => joinedAliases(screen?.blocks ?? []), [screen]);
  // The widget instance is part of the key: two widgets of one type on one server may fill the same dataset's `config.*`
  // arguments from different settings, so switching between them must load again.
  const key = JSON.stringify([widgetId ?? null, Object.entries(screen?.load ?? {}).map(([alias, l]) => [alias, l.dataset, screenArgs(l.args, context)])]);
  // Only the newest load may write state. A reload can start while another runs (the widget's data arriving changes
  // `key`); the older one must not turn the frame's spinner off or show its stale rows.
  const run = useRef(0);

  const load = useCallback(async () => {
    if (!screen) return;
    const mine = ++run.current;
    const current = () => mine === run.current;
    // A dataset the person may not load (example paths need a higher permission) is skipped: its blocks stay hidden
    // instead of the whole screen showing a denial.
    const entries = Object.entries(screen.load).filter(([, l]) => !canLoad || canLoad(l.dataset));
    if (!entries.length) { setLoading(false); setLoadedAt(Date.now()); return; }
    setLoading(true);
    const next: Datasets = {};
    const errs: Record<string, string> = {};
    let denied = false;
    let shown: Datasets = {};
    let readyAt = 0;
    const blocking = entries.filter(([alias]) => !deferred.has(alias));
    const finished = new Set<string>();
    const markReady = () => {
      if (readyAt || !current()) return;
      readyAt = Date.now();
      setDatasets({ ...shown, ...next });
      setErrors({ ...errs });
      setLoadedAt(readyAt);
    };
    const base = `/api/servers/${serverId}/widget-datasets/${encodeURIComponent(widgetType)}/`;
    const fetchOne = async (dataset: string, args: Record<string, unknown>) => {
      const res = await fetchWithAuth(`/api/servers/${serverId}/widget-datasets/${encodeURIComponent(widgetType)}/${encodeURIComponent(dataset)}`, {
        method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ args, ...(widgetId ? { widget_id: widgetId } : {}) }),
      });
      return { res, json: await readJson<{ data?: { data: unknown }; error?: { message?: string; code?: string } }>(res) };
    };
    const fetchStored = async (dataset: string, args: Record<string, unknown>) => {
      const scope = widgetId ? `&widget_id=${encodeURIComponent(widgetId)}` : '';
      const res = await fetchWithAuth(`${base}${encodeURIComponent(dataset)}?args=${encodeURIComponent(JSON.stringify(args))}${scope}`);
      return { res, json: await readJson<{ data?: { data: unknown; collectedAt?: string } }>(res) };
    };
    if (!reveal) {
      let state = EMPTY_STORED;
      const apply = (arrived: Record<string, StoredPayload | undefined>) => {
        state = applyStored(state, arrived);
        if (!current() || !Object.keys(state.datasets).length) return;
        setDatasets(state.datasets);
        setLoadedAt(state.loadedAt || Date.now());
      };
      try {
        const res = await fetchWithAuth(`${base}stored`, {
          method: 'POST', headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ entries: storedEntries(screen, context, widgetId) }),
        });
        if (res.ok) {
          const json = await readJson<{ data?: { datasets?: Record<string, StoredPayload> } }>(res);
          apply(json.data?.datasets ?? {});
        } else if (res.status === 404 || res.status === 405 || res.status === 501) {
          // A node without the batch route: ask for each dataset and show each one as it arrives.
          await Promise.all(entries.map(async ([alias, l]) => {
            try {
              const r = await fetchStored(l.dataset, screenArgs(l.args, context));
              if (r.res.ok && r.json.data) apply({ [alias]: r.json.data });
            } catch { /* the live load below is the source of truth */ }
          }));
        }
      } catch { /* the live load below is the source of truth */ }
      shown = state.datasets;
      if (Object.keys(shown).length && current()) setErrors({});
    }
    if (!blocking.length) markReady();
    await Promise.all(entries.map(async ([alias, l]) => {
      try {
        const args = screenArgs(l.args, context);
        let r = await fetchOne(l.dataset, reveal ? { ...args, reveal_secrets: true } : args);
        if (reveal && r.res.status === 403 && r.json.error?.code === 'REVEAL_NOT_ALLOWED') { denied = true; r = await fetchOne(l.dataset, args); }
        if (!r.res.ok || !r.json.data) errs[alias] = r.json.error?.message || `HTTP ${r.res.status}`;
        else next[alias] = r.json.data.data;
      } catch (err) {
        errs[alias] = err instanceof Error ? err.message : String(err);
      }
      finished.add(alias);
      if (blocking.every(([a]) => finished.has(a))) markReady();
    }));
    if (!current()) return;
    setDatasets({ ...shown, ...next });
    setErrors(errs);
    setRevealDenied(denied);
    setLoadedRevealed(reveal);
    setLoading(false);
    setLoadedAt(Date.now());
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [serverId, widgetType, screen, key, reveal, widgetId]);

  useEffect(() => { void load(); }, [load]);
  const sealed = useMemo(() => JSON.stringify(datasets).includes('bosun-sealed:'), [datasets]);
  return { datasets, errors, loading, loadedAt, reload: load, reveal, setReveal, sealed, revealDenied, loadedRevealed };
}

/** "Show hidden values" / "Hide values": shown when the screen's data has sealed secrets, or while they are shown. */
function RevealButton({ reveal, sealed, denied, loading, onChange }: { reveal: boolean; sealed: boolean; denied: boolean; loading: boolean; onChange: (v: boolean) => void }) {
  if (!reveal && !sealed) return null;
  return (
    <div className="flex items-center gap-2">
      {reveal && denied && <span className="text-xs text-muted-foreground">Some values stay hidden: your permissions do not allow showing them.</span>}
      <button type="button" className={buttonClass} disabled={loading} onClick={() => onChange(!reveal)}
        title={reveal ? 'Hide secret values again' : 'Load the real values of hidden settings. Showing them is recorded in the audit log.'}>
        {reveal ? <EyeOff className="size-3" aria-hidden /> : <Eye className="size-3" aria-hidden />} {reveal ? 'Hide values' : 'Show hidden values'}
      </button>
    </div>
  );
}

interface Props {
  screen: ScreenSpec;
  context: ViewContext;
  serverId: string;
  widgetType: string;
  ui: LayoutUi;
  /** Called after an editor's submit succeeded (a dialog closes itself). */
  onDone?: () => void;
  /** Reload the screen's datasets whenever this changes (an action changed something). */
  reloadToken?: number;
  /** Leave out the built-in Reload button (a page frame has its own refresh control). */
  hideReload?: boolean;
  /** Reports when the datasets were last loaded, for a page frame's "updated N s ago". */
  onStatus?: (status: { loadedAt: number; loading: boolean }) => void;
}

/** The body of a screen: its datasets, then its blocks. Shared by the pop-up and the full page. */
export function ScreenView({ screen, context, serverId, widgetType, ui, onDone, reloadToken, hideReload, onStatus }: Props) {
  const { datasets, errors, loading, loadedAt, reload, reveal, setReveal, sealed, revealDenied, loadedRevealed } = useScreenDatasets(serverId, widgetType, screen, context, ui.canLoadDataset, ui.widgetId);
  useEffect(() => { if (reloadToken) void reload(); }, [reloadToken, reload]);
  useEffect(() => { onStatus?.({ loadedAt, loading }); }, [loadedAt, loading, onStatus]);
  const datasetState = useMemo(() => {
    const out: Record<string, DatasetLoadState> = {};
    for (const alias of Object.keys(screen.load)) {
      if (datasets[alias] !== undefined) out[alias] = 'ready';
      else if (errors[alias]) out[alias] = 'error';
      else out[alias] = loading || loadedAt === 0 ? 'loading' : 'error';
    }
    return out;
  }, [screen.load, datasets, errors, loading, loadedAt]);
  // A screen may show as soon as one stored dataset arrives, but an editor's fields read their starting values from
  // a dataset that may have no stored copy yet. So the blocks wait for every blocking dataset (all but the ones a table
  // joins) to be present, stored or live; a failed one settles the screen with its error banner instead.
  const deferred = useMemo(() => joinedAliases(screen.blocks), [screen.blocks]);
  const canLoadDataset = ui.canLoadDataset;
  const blocking = useMemo(
    () => Object.entries(screen.load).filter(([alias, l]) => !deferred.has(alias) && (!canLoadDataset || canLoadDataset(l.dataset))),
    [screen.load, deferred, canLoadDataset],
  );
  const settled = (!loading && loadedAt > 0) || blocking.every(([alias]) => datasets[alias] !== undefined || errors[alias] !== undefined);
  const { actions, allowed } = ui;
  const can = useMemo(() => Object.fromEntries([...actions.values()].map(a => [a.id, allowed(a)])), [actions, allowed]);
  const ctx: ViewContext = useMemo(() => ({ ...context, datasets, datasetState, can }), [context, datasets, datasetState, can]);
  const loadDataset = useCallback(async (dataset: string, args: Record<string, string>, opts?: { fresh?: boolean }): Promise<{ ok: true; data: unknown } | { ok: false; error: string }> => {
    try {
      const res = await fetchWithAuth(`/api/servers/${serverId}/widget-datasets/${encodeURIComponent(widgetType)}/${encodeURIComponent(dataset)}`, {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ args, ...(ui.widgetId ? { widget_id: ui.widgetId } : {}), ...(opts?.fresh ? { fresh: true } : {}) }),
      });
      const json = await readJson<{ data?: { data: unknown }; error?: { message?: string } }>(res);
      if (!res.ok || !json.data) return { ok: false, error: json.error?.message || `HTTP ${res.status}` };
      return { ok: true, data: json.data.data };
    } catch (err) {
      return { ok: false, error: err instanceof Error ? err.message : String(err) };
    }
  }, [serverId, widgetType, ui.widgetId]);
  const credentialsBase = `/api/widgets/${encodeURIComponent(widgetType)}/credentials`;
  const loadCredentialKind = useCallback(async (kind: string): Promise<CredentialResult<CredentialKindView>> => {
    try {
      const res = await fetchWithAuth(`${credentialsBase}?kind=${encodeURIComponent(kind)}&server_id=${encodeURIComponent(serverId)}`, { cache: 'no-store' });
      const json = await readJson<{ data?: { kinds?: CredentialKindView[] }; error?: { message?: string } }>(res);
      if (!res.ok || !json.data) return { ok: false, error: json.error?.message || `HTTP ${res.status}` };
      const found = json.data.kinds?.[0];
      return found ? { ok: true, value: found } : { ok: false, error: 'This widget type declares no such credential kind.' };
    } catch (err) {
      return { ok: false, error: err instanceof Error ? err.message : String(err) };
    }
  }, [credentialsBase, serverId]);
  const saveCredential = useCallback(async (kind: string, entry: CredentialWriteView): Promise<CredentialResult> => {
    try {
      const res = await fetchWithAuth(credentialsBase, {
        method: entry.id ? 'PUT' : 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ ...entry, kind }),
      });
      const json = await readJson<{ error?: { message?: string } }>(res);
      return res.ok ? { ok: true, value: json } : { ok: false, error: json.error?.message || `HTTP ${res.status}` };
    } catch (err) {
      return { ok: false, error: err instanceof Error ? err.message : String(err) };
    }
  }, [credentialsBase]);
  const removeCredential = useCallback(async (kind: string, id: string): Promise<CredentialResult> => {
    try {
      const res = await fetchWithAuth(`${credentialsBase}?kind=${encodeURIComponent(kind)}&id=${encodeURIComponent(id)}`, { method: 'DELETE' });
      const json = await readJson<{ error?: { message?: string } }>(res);
      return res.ok ? { ok: true, value: json } : { ok: false, error: json.error?.message || `HTTP ${res.status}` };
    } catch (err) {
      return { ok: false, error: err instanceof Error ? err.message : String(err) };
    }
  }, [credentialsBase]);
  const serverChoices = useCallback(async () => {
    const res = await fetchWithAuth(`${credentialsBase}/servers`);
    const json = await readJson<{ data?: { servers?: { id: string; name: string }[] } }>(res);
    return json.data?.servers ?? [];
  }, [credentialsBase]);
  const credentialOptions = useCallback(async (kind: string) => {
    const r = await loadCredentialKind(kind);
    if (!r.ok) throw new Error(r.error);
    return [{ value: 'auto', label: 'Automatic (match by URL)' }, ...r.value.entries.map(e => ({ value: e.id, label: e.name }))];
  }, [loadCredentialKind]);
  const fillHeight = screen.kind === 'page' && screen.blocks.some(b => b.type === 'terminal');
  // Stable identity: a credentials block reloads when its API changes, and a re-render must not race a save with a stale list.
  const credentialsUi = useMemo(() => ({ load: loadCredentialKind, save: saveCredential, remove: removeCredential, servers: serverChoices }),
    [loadCredentialKind, saveCredential, removeCredential, serverChoices]);
  const screenUi: LayoutUi = useMemo(() => ({
    ...ui,
    large: true,
    page: screen.kind === 'page',
    fillHeight,
    serverId,
    widgetType,
    loadDataset,
    credentials: credentialsUi,
    credentialOptions,
    onSubmitted: ok => { if (ok) { onDone?.(); void reload(); } },
  }), [ui, serverId, widgetType, onDone, reload, loadDataset, screen.kind, fillHeight, credentialsUi, credentialOptions]);
  const failed = Object.entries(errors);
  const waiting = !settled;
  return (
    <div className={fillHeight ? 'flex min-h-0 flex-1 flex-col gap-3' : 'space-y-3'}>
      {screen.description && <p className="shrink-0 text-sm text-muted-foreground">{text(screen.description, ctx)}</p>}
      {failed.map(([alias, msg]) => (
        <div key={alias} role="alert" className="shrink-0 rounded-md border border-destructive/30 bg-destructive/10 px-3 py-2 text-sm text-destructive">{msg}</div>
      ))}
      {waiting ? (
        <div className="flex shrink-0 items-center gap-2 py-6 text-sm text-muted-foreground"><Loader2 className="size-4 animate-spin motion-reduce:animate-none" aria-hidden /> Loading from the host…</div>
      ) : (
        <div className={fillHeight ? 'flex min-h-0 flex-1 flex-col' : undefined}>
          {((screen.kind === 'page' && !hideReload && Object.keys(screen.load).length > 0) || sealed || reveal || (loading && loadedAt > 0 && !hideReload)) && (
            <div className="mb-2 flex shrink-0 flex-wrap items-center justify-end gap-2">
              {loading && loadedAt > 0 && !hideReload && (
                <span className="mr-auto flex items-center gap-1 text-xs text-muted-foreground">
                  <Loader2 className="size-3 animate-spin motion-reduce:animate-none" aria-hidden /> Refreshing…
                </span>
              )}
              <RevealButton reveal={reveal} sealed={sealed} denied={revealDenied} loading={loading} onChange={setReveal} />
              {screen.kind === 'page' && !hideReload && Object.keys(screen.load).length > 0 && (
                <button type="button" onClick={() => void reload()} disabled={loading}
                  className={buttonClass}>
                  <RefreshCw className={`size-3 ${loading ? 'animate-spin motion-reduce:animate-none' : ''}`} aria-hidden /> Reload
                </button>
              )}
            </div>
          )}
          <TrendProvider serverId={serverId} source={screen} refreshKey={context.data}>
            {/* Remounted when hidden values are shown or hidden again, so editors start from the newly loaded values. */}
            <LayoutBlocks key={loadedRevealed ? 'revealed' : 'sealed'} blocks={screen.blocks} ctx={ctx} ui={screenUi} />
          </TrendProvider>
        </div>
      )}
    </div>
  );
}

export type { PublicActionLike };
