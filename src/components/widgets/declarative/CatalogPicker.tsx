'use client';

import { useCallback, useEffect, useRef, useState } from 'react';
import { AlertTriangle, Loader2, Search } from 'lucide-react';
import { fetchWithAuth } from '@/lib/api/fetchWithAuth';
import { buttonClass, inputClass } from './styles';

/** What the catalogue API answers for one app: the same `fill` a button's tool gets, plus the risks to show first. */
export interface CatalogPick {
  fill?: unknown;
  errors: string[];
  notes: string[];
  risks: { kind: string; text: string }[];
}

interface Source { id: string; label: string; description: string; placeholder: string; submit: boolean }
interface Summary { source: string; id: string; name: string; image: string; overview: string; categories: string[]; author: string }
interface Page { apps: Summary[]; total: number; stale: boolean; categories: string[]; hint?: string }

const PAGE = 20;

async function getJson<T>(url: string): Promise<{ ok: true; data: T } | { ok: false; error: string }> {
  try {
    const res = await fetchWithAuth(url);
    const body = await res.json().catch(() => ({}));
    if (!res.ok) return { ok: false, error: String(body?.error?.message ?? body?.error ?? `The request failed (${res.status})`) };
    return { ok: true, data: body.data as T };
  } catch {
    return { ok: false, error: 'Bosun could not be reached.' };
  }
}

/**
 * The `catalog` form field: search a catalogue of apps (the core `/api/app-sources` API) and fill the form from the one picked.
 * Nothing is created here; the person still reviews the form and creates the container as usual.
 */
export function CatalogPicker({ catalog, big, unraid, onPick }: { catalog: string; big: boolean; unraid?: boolean; onPick: (pick: CatalogPick, app: Summary) => void }) {
  const [sources, setSources] = useState<Source[] | null>(null);
  const [source, setSource] = useState('');
  const [query, setQuery] = useState('');
  const [category, setCategory] = useState('');
  const [page, setPage] = useState<Page | null>(null);
  const [apps, setApps] = useState<Summary[]>([]);
  const [busy, setBusy] = useState(false);
  const [picking, setPicking] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [risky, setRisky] = useState(false);
  const [picked, setPicked] = useState<{ name: string; pick: CatalogPick } | null>(null);
  const seq = useRef(0);
  const text = big ? 'text-sm' : 'text-xs';

  useEffect(() => {
    let live = true;
    void getJson<Source[]>(`/api/${catalog}`).then(r => {
      if (!live) return;
      if (!r.ok) { setError(r.error); setSources([]); return; }
      setSources(r.data);
      if (r.data[0]) setSource(r.data[0].id);
    });
    return () => { live = false; };
  }, [catalog]);

  const search = useCallback(async (offset: number) => {
    if (!source) return;
    const mine = ++seq.current;
    setBusy(true); setError(null);
    const qs = new URLSearchParams({ q: query, category, limit: String(PAGE), offset: String(offset) });
    const r = await getJson<Page>(`/api/${catalog}/${encodeURIComponent(source)}/apps?${qs}`);
    if (mine !== seq.current) return;
    setBusy(false);
    if (!r.ok) { setError(r.error); return; }
    setPage(r.data);
    setApps(prev => (offset === 0 ? r.data.apps : [...prev, ...r.data.apps]));
  }, [catalog, source, query, category]);

  // Search as the person types (after a short pause), and when the source or category changes.
  const submitOnly = sources?.find(s => s.id === source)?.submit === true;
  useEffect(() => {
    if (!source || submitOnly) return;
    const t = setTimeout(() => { void search(0); }, query ? 300 : 0);
    return () => clearTimeout(t);
  }, [source, query, category, search, submitOnly]);

  const choose = async (app: Summary) => {
    setPicking(app.id); setError(null); setPicked(null);
    const qs = new URLSearchParams({ id: app.id, ...(risky ? { include_risky: '1' } : {}), ...(unraid ? { unraid: '1' } : {}) });
    const r = await getJson<CatalogPick>(`/api/${catalog}/${encodeURIComponent(app.source)}/app?${qs}`);
    setPicking(null);
    if (!r.ok) { setError(r.error); return; }
    const pick: CatalogPick = { fill: r.data.fill, errors: r.data.errors ?? [], notes: r.data.notes ?? [], risks: r.data.risks ?? [] };
    setPicked({ name: app.name, pick });
    onPick(pick, app);
  };

  if (sources === null) return <div className={`${text} text-muted-foreground`}><Loader2 className="mr-1 inline size-3 animate-spin motion-reduce:animate-none" aria-hidden />Loading…</div>;
  if (sources.length === 0) return <div role="alert" className={`${text} text-destructive`}>{error ?? 'No app sources are available.'}</div>;

  return (
    <div className="space-y-2">
      <div className="flex flex-wrap items-center gap-2">
        {sources.length > 1 && (
          <select aria-label="Source" className={inputClass} value={source} onChange={e => { setSource(e.target.value); setApps([]); setPage(null); setQuery(''); setCategory(''); }}>
            {sources.map(s => <option key={s.id} value={s.id}>{s.label}</option>)}
          </select>
        )}
        <label className="relative min-w-40 flex-1">
          <Search className="pointer-events-none absolute left-2 top-1/2 size-3 -translate-y-1/2 text-muted-foreground" aria-hidden />
          <input className={`${inputClass} w-full pl-7`} type="search" aria-label="Search apps" placeholder={sources.find(s => s.id === source)?.placeholder || 'Search apps, e.g. plex or uptime'} value={query}
            onChange={e => setQuery(e.target.value)} onKeyDown={e => { if (submitOnly && e.key === 'Enter') { e.preventDefault(); void search(0); } }} />
        </label>
        {submitOnly && <button type="button" className={buttonClass} disabled={busy || query.trim() === ''} onClick={() => void search(0)}>Find</button>}
        {page && page.categories.length > 0 && (
          <select aria-label="Category" className={inputClass} value={category} onChange={e => setCategory(e.target.value)}>
            <option value="">All categories</option>
            {page.categories.map(c => <option key={c} value={c}>{c}</option>)}
          </select>
        )}
      </div>
      <label className={`flex items-center gap-2 ${text}`}>
        <input type="checkbox" checked={risky} onChange={e => setRisky(e.target.checked)} /> Keep elevated options (the Docker socket, sensitive host folders)
      </label>
      {sources.find(s => s.id === source)?.description && <p className="text-[11px] text-muted-foreground">{sources.find(s => s.id === source)?.description}</p>}
      {page?.stale && <p className="text-[11px] text-amber-700 dark:text-amber-400">The list could not be refreshed; an older copy is shown.</p>}
      {error && <div role="alert" className={`rounded-md border border-destructive/30 bg-destructive/10 px-2 py-1.5 ${text} text-destructive`}>{error}</div>}
      {picked && (
        <div role="status" className="space-y-1 rounded-md border border-green-300 bg-green-50 px-2 py-1.5 text-xs text-green-900 dark:border-green-900 dark:bg-green-950/40 dark:text-green-200">
          <div>Filled the form from {picked.name}. Check the fields below before you create it.</div>
          {picked.pick.errors.length > 0 && <ul className="list-disc pl-4">{picked.pick.errors.map((e, i) => <li key={i}>{e}</li>)}</ul>}
          {picked.pick.risks.length > 0 && (
            <div className="flex gap-1 text-amber-900 dark:text-amber-200"><AlertTriangle className="mt-0.5 size-3 shrink-0" aria-hidden />
              <div>This app asks for elevated options (creating it needs the elevated permission):<ul className="list-disc pl-4">{picked.pick.risks.map((r, i) => <li key={i}>{r.text}</li>)}</ul></div>
            </div>
          )}
          {picked.pick.notes.length > 0 && <ul className="list-disc pl-4 text-muted-foreground">{picked.pick.notes.map((n, i) => <li key={i}>{n}</li>)}</ul>}
        </div>
      )}
      <ul className="max-h-64 divide-y divide-border overflow-y-auto rounded-md border border-border" aria-busy={busy}>
        {apps.map(a => (
          <li key={`${a.source}/${a.id}`} className="flex items-start gap-2 px-2 py-1.5">
            <div className="min-w-0 flex-1">
              <div className={`truncate font-medium ${text}`}>{a.name} <span className="font-normal text-muted-foreground">{a.author}</span></div>
              <div className="truncate font-mono text-[11px] text-muted-foreground">{a.image}</div>
              {a.overview && <div className="line-clamp-2 text-[11px] text-muted-foreground">{a.overview}</div>}
            </div>
            <button type="button" className={buttonClass} disabled={picking !== null} onClick={() => void choose(a)}>
              {picking === a.id && <Loader2 className="size-3 animate-spin motion-reduce:animate-none" aria-hidden />}Use
            </button>
          </li>
        ))}
        {!busy && apps.length === 0 && page && <li className={`px-2 py-3 text-center ${text} text-muted-foreground`}>{page.hint ?? 'No app matches.'}</li>}
        {busy && apps.length === 0 && <li className={`px-2 py-3 text-center ${text} text-muted-foreground`}><Loader2 className="mr-1 inline size-3 animate-spin motion-reduce:animate-none" aria-hidden />Loading… (the first time can take a few seconds)</li>}
      </ul>
      {page && apps.length < page.total && (
        <div className="flex items-center gap-2">
          <button type="button" className={buttonClass} disabled={busy} onClick={() => void search(apps.length)}>Show more</button>
          <span className="text-[11px] text-muted-foreground">{apps.length} of {page.total}</span>
        </div>
      )}
    </div>
  );
}
