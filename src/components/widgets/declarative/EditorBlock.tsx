'use client';

import { useEffect, useId, useMemo, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { AlertTriangle, ChevronDown, ChevronRight, Copy, Download, Loader2, Plus, Upload, X } from 'lucide-react';
import { getPath } from '@/lib/widgets/runtime/spec';
import type { Block, EditorField, EditorReview, EditorTab, RowColumn } from '@/lib/widgets/runtime/spec-v2';
import {
  actionApplies, applyFill, datasetArgsFromForm, editorFieldVisible, editorInitial, editorMissingFields, editorOptions, editorSubmitParams,
  editorWarnings, hiddenByHeading, newEditorRow, remoteOptions, text,
  type EditorValue, type EditorValues, type RowValue, type ViewContext,
} from '@/lib/widgets/runtime/layout';
import { editorTabBadges, elevatedSet, fieldTab, visibleSubmits } from '@/lib/widgets/runtime/editor-tabs';
import { columnProblem, editorProblems, fieldProblem } from '@/lib/widgets/runtime/editor-validation';
import { hiddenPair, mergeEnvRows, nameFixes, parseEnvText, publishedPorts, suggestValues } from '@/lib/widgets/runtime/editor-input';
import { previewCommand } from '@/lib/widgets/runtime/preview';
import type { LayoutUi } from './LayoutView';
import { CatalogPicker, type CatalogPick } from './CatalogPicker';
import { useDialogFooterSlot } from './dialog-footer-slot';
import { buttonClass, dangerSubmitClass, DIALOG_FOOTER, iconButtonClass, inputClass, placeholderClass, primarySubmitClass } from './styles';

/** A secret the server sent sealed (see sealed-secrets): shown as hidden, and sent back unchanged. */
const SEALED_PREFIX = 'bosun-sealed:';

type EditorBlockSpec = Extract<Block, { type: 'editor' }>;
type Option = { value: string; label: string };

const asRows = (v: EditorValue | undefined): RowValue[] => (Array.isArray(v) ? (v as RowValue[]).filter(r => r && typeof r === 'object' && !Array.isArray(r)) : []);
const asStrings = (v: EditorValue | undefined): string[] => (Array.isArray(v) ? (v as unknown[]).filter((x): x is string => typeof x === 'string') : []);

/** A short placeholder reads as an example, never as a value ("nginx:latest" -> "e.g. nginx:latest"); a long one stays. */
const example = (p?: string): string | undefined => (
  p && p.length <= 40 && !p.includes('\n') ? (/^(e\.g\.|for example)\b/i.test(p) ? p : `e.g. ${p}`) : p
);

export function Warn({ text: t }: { text: string }) {
  return <span className="flex items-start gap-1 text-[11px] text-amber-700 dark:text-amber-400"><AlertTriangle className="mt-0.5 size-3 shrink-0" aria-hidden />{t}</span>;
}

/** A `code` block: text from the context in a box, with Copy and Download. */
export function CodeBlock({ title, text, filename }: { title?: string; text: string; filename?: string }) {
  const [copied, setCopied] = useState(false);
  const copy = async () => {
    try { await navigator.clipboard.writeText(text); setCopied(true); setTimeout(() => setCopied(false), 1500); } catch { /* the box can still be selected by hand */ }
  };
  const download = () => {
    const url = URL.createObjectURL(new Blob([text], { type: 'text/plain' }));
    const a = document.createElement('a');
    a.href = url; a.download = filename || 'export.txt'; a.click();
    URL.revokeObjectURL(url);
  };
  return (
    <div className="space-y-1">
      <div className="flex items-center gap-2">
        {title && <span className="text-sm font-medium">{title}</span>}
        <span className="ml-auto flex gap-1.5">
          <button type="button" className={buttonClass} onClick={copy}><Copy className="size-3" aria-hidden /> {copied ? 'Copied' : 'Copy'}</button>
          <button type="button" className={buttonClass} onClick={download}><Download className="size-3" aria-hidden /> Download</button>
        </span>
      </div>
      <pre className="max-h-96 overflow-auto whitespace-pre rounded-md border border-border bg-muted p-3 font-mono text-xs leading-snug">{text || '(nothing to show)'}</pre>
    </div>
  );
}

/** A select of the entries of a credential kind: "Automatic" first, then each entry the caller may see. */
function CredentialSelect({ f, value, onChange, ui, cls }: { f: EditorField; value: string; onChange: (v: string) => void; ui: LayoutUi; cls: string }) {
  const kind = f.credentialsKind!;
  const [options, setOptions] = useState<Option[]>([]);
  const [error, setError] = useState<string | null>(null);
  useEffect(() => {
    if (!ui.credentialOptions) { setError('Credentials are not available here.'); return; }
    let live = true;
    void ui.credentialOptions(kind).then(o => { if (live) { setOptions(o); setError(null); } }).catch(e => { if (live) setError(e instanceof Error ? e.message : String(e)); });
    return () => { live = false; };
  }, [kind, ui]);
  const cur = value || 'auto';
  return (
    <div className="space-y-1">
      <select className={cls} value={cur} onChange={e => onChange(e.target.value)}>
        {!options.some(o => o.value === cur) && <option value={cur}>{cur === 'auto' ? 'Automatic' : cur}</option>}
        {options.map(o => <option key={o.value} value={o.value}>{o.label}</option>)}
      </select>
      {error && <span className="block text-[11px] text-amber-700 dark:text-amber-400">Could not load the entries: {error}</span>}
    </div>
  );
}

/** A select whose options come from the host (the branches of a repository), with an optional "Custom" entry that shows a box. */
function RemoteSelect({ f, value, onChange, ctx, values, ui, cls }: { f: EditorField; value: string; onChange: (v: string) => void; ctx: ViewContext; values: EditorValues; ui: LayoutUi; cls: string }) {
  const remote = f.remote!;
  const { args, missing } = datasetArgsFromForm(remote.args, values, ctx);
  const key = JSON.stringify([remote.dataset, args]);
  const [state, setState] = useState<{ loading: boolean; options: Option[]; error: string | null; done: boolean }>({ loading: false, options: [], error: null, done: false });
  const [custom, setCustom] = useState(false);
  const valueRef = useRef(value);
  valueRef.current = value;

  useEffect(() => {
    if (missing.length || !ui.loadDataset) { setState({ loading: false, options: [], error: null, done: false }); return; }
    let live = true;
    setState(s => ({ ...s, loading: true, error: null }));
    const timer = setTimeout(async () => {
      const r = await ui.loadDataset!(remote.dataset, args);
      if (!live) return;
      if (!r.ok) { setState({ loading: false, options: [], error: r.error, done: true }); setCustom(true); return; }
      const options = remoteOptions(f, r.data);
      setState({ loading: false, options, error: null, done: true });
      const cur = valueRef.current;
      if (!options.length) setCustom(true);
      else if (!cur) onChange(options[0].value);
      else if (!options.some(o => o.value === cur)) { if (f.custom) setCustom(true); else onChange(options[0].value); }
    }, 350);
    return () => { live = false; clearTimeout(timer); };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [key]);

  const inList = state.options.some(o => o.value === value);
  const showBox = f.custom ? (custom || (state.done && !state.options.length)) : (state.done && !state.options.length);
  return (
    <div className="space-y-1">
      {state.options.length > 0 && (
        <select className={cls} value={showBox && !inList ? '__custom__' : value} disabled={state.loading}
          onChange={e => { if (e.target.value === '__custom__') { setCustom(true); } else { setCustom(false); onChange(e.target.value); } }}>
          {!inList && !showBox && <option value={value}>{value || '—'}</option>}
          {state.options.map(o => <option key={o.value} value={o.value}>{o.label}</option>)}
          {f.custom && <option value="__custom__">{f.custom}</option>}
        </select>
      )}
      {(showBox || !state.options.length) && (
        <input className={cls} value={value} placeholder={example(f.placeholder)} spellCheck={false} onChange={e => onChange(e.target.value)} aria-label={f.label} />
      )}
      {state.loading && <span className="flex items-center gap-1 text-[11px] text-muted-foreground"><Loader2 className="size-3 animate-spin motion-reduce:animate-none" aria-hidden /> Asking the host…</span>}
      {state.error && <span className="block text-[11px] text-amber-700 dark:text-amber-400">Could not look this up: {state.error}. Type it instead.</span>}
      {missing.length > 0 && !state.loading && <span className="block text-[11px] text-muted-foreground">Fill in the field above to look up the choices.</span>}
    </div>
  );
}

/** The options a rows field's `remote` finds on the host (for its select columns marked remote), asked again when the arguments change. */
function useRemoteList(f: EditorField, values: EditorValues, ctx: ViewContext, ui: LayoutUi): { options: Option[]; loading: boolean; error: string | null } {
  const remote = f.remote;
  const { args, missing } = remote ? datasetArgsFromForm(remote.args, values, ctx) : { args: {}, missing: ['x'] };
  const key = JSON.stringify([remote?.dataset, args]);
  const [state, setState] = useState<{ options: Option[]; loading: boolean; error: string | null }>({ options: [], loading: false, error: null });
  useEffect(() => {
    if (!remote || missing.length || !ui.loadDataset) { setState({ options: [], loading: false, error: null }); return; }
    let live = true;
    setState(s => ({ ...s, loading: true, error: null }));
    const timer = setTimeout(async () => {
      const r = await ui.loadDataset!(remote.dataset, args);
      if (!live) return;
      setState(r.ok ? { options: remoteOptions(f, r.data), loading: false, error: null } : { options: [], loading: false, error: r.error });
    }, 400);
    return () => { live = false; clearTimeout(timer); };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [key]);
  return state;
}

/**
 * The columns of a `rows` field as labelled boxes, one row per entry. A column marked `advanced` waits behind "More"; on a
 * phone the boxes stack in one column. A host port a container already publishes gets a warning under its row.
 */
function RowsField({ f, rows, onChange, ctx, cls, values, ui }: {
  f: EditorField; rows: RowValue[]; onChange: (rows: RowValue[]) => void; ctx: ViewContext; cls: string; values: EditorValues; ui: LayoutUi;
}) {
  const all = f.columns as RowColumn[];
  const [more, setMore] = useState(false);
  const [typed, setTyped] = useState<Set<string>>(new Set());
  const remote = useRemoteList(f, values, ctx, ui);
  const cols = more ? all : all.filter(c => !c.advanced);
  const advancedCount = all.length - cols.length;
  // One grid for the header and every row, so the labels stand over their boxes (one column on a phone).
  const template = cols.map(c => (c.input === 'number' ? '6.5rem' : c.input === 'select' || c.custom ? 'minmax(9rem, 13rem)' : 'minmax(8rem, 1fr)')).join(' ');
  const gridClass = 'grid grid-cols-1 items-center gap-x-1.5 gap-y-1 sm:[grid-template-columns:var(--cols)]';
  const gridStyle = { '--cols': `${template} 1.75rem` } as React.CSSProperties;
  const setCell = (i: number, name: string, v: string) => {
    onChange(rows.map((r, j) => {
      if (j !== i) return r;
      const next = { ...r, [name]: v };
      for (const [col, rule] of Object.entries(f.derive ?? {})) if (rule.from === name) next[col] = v.startsWith(rule.startsWith) ? rule.then : rule.else;
      return next;
    }));
  };
  const listId = (c: RowColumn) => `dl-${f.name}-${c.name}`;
  const suggestions = (c: RowColumn): string[] => suggestValues(c.suggest, ctx);
  const used = f.conflict ? publishedPorts(getPath(ctx, f.conflict.path), f.conflict.value) : new Map<number, string>();
  const setTypedCell = (key: string, on: boolean) => setTyped(s => { const n = new Set(s); if (on) n.add(key); else n.delete(key); return n; });

  return (
    <div className="space-y-1.5">
      {rows.length > 0 && (
        <div className="hidden text-[11px] text-muted-foreground sm:grid" style={gridStyle} aria-hidden>
          {cols.map(c => <span key={c.name} className="truncate" title={c.label}>{c.label}</span>)}
          <span aria-hidden />
        </div>
      )}
      {rows.map((r, i) => {
        const problems = cols.map(c => ({ c, message: columnProblem(c, r) })).filter(x => x.message);
        const clash = f.conflict ? Number(r[f.conflict.column] ?? '') : 0;
        const own = f.conflict?.exclude ? String(getPath(ctx, f.conflict.exclude) ?? '') : '';
        const found = clash > 0 ? used.get(clash) : undefined;
        const clashName = found !== undefined && found !== own ? found : undefined;
        return (
          <div key={i} className="space-y-1">
            <div className={gridClass} style={gridStyle}>
              {cols.map(c => {
                const val = r[c.name] ?? '';
                const options = c.remote ? remote.options : (c.options ?? []);
                const customKey = `${i}:${c.name}`;
                const customMode = c.custom !== undefined && (typed.has(customKey) || (val !== '' && !suggestions(c).includes(val)));
                let control: React.ReactNode;
                if (c.input === 'select' && !(c.remote && remote.options.length === 0)) {
                  control = (
                    <select className={cls} value={val} aria-label={`${f.label} ${c.label} ${i + 1}`} onChange={e => setCell(i, c.name, e.target.value)}>
                      {!options.some(o => o.value === val) && <option value={val}>{val || '—'}</option>}
                      {options.map(o => <option key={o.value} value={o.value}>{o.label}</option>)}
                    </select>
                  );
                } else if (c.custom !== undefined) {
                  const list = suggestions(c);
                  control = customMode ? (
                    <span className="flex min-w-0 items-center gap-1">
                      <input className={`${cls} font-mono`} value={val} placeholder={example(c.placeholder)} spellCheck={false}
                        aria-label={`${f.label} ${c.label} ${i + 1}`} onChange={e => setCell(i, c.name, e.target.value)} />
                      <button type="button" className="rounded px-1 text-[11px] text-muted-foreground hover:bg-muted hover:text-foreground"
                        onClick={() => { setTypedCell(customKey, false); setCell(i, c.name, ''); }}>List</button>
                    </span>
                  ) : (
                    <select className={cls} value={val} aria-label={`${f.label} ${c.label} ${i + 1}`}
                      onChange={e => { if (e.target.value === '__new__') { setTypedCell(customKey, true); setCell(i, c.name, ''); } else setCell(i, c.name, e.target.value); }}>
                      <option value="">Choose…</option>
                      {list.map(s => <option key={s} value={s}>{s}</option>)}
                      <option value="__new__">{c.custom}</option>
                    </select>
                  );
                } else {
                  control = (
                    <span className="min-w-0">
                      <input className={`${cls} font-mono`} type={c.input === 'number' ? 'number' : 'text'} value={val} placeholder={example(c.placeholder)} spellCheck={false}
                        list={c.suggest ? listId(c) : undefined} aria-label={`${f.label} ${c.label} ${i + 1}`} onChange={e => setCell(i, c.name, e.target.value)} />
                      {c.suggest && i === 0 && <datalist id={listId(c)}>{suggestions(c).map(s => <option key={s} value={s} />)}</datalist>}
                    </span>
                  );
                }
                return (
                  <span key={c.name} className="min-w-0">
                    <span className="block text-[10px] text-muted-foreground sm:hidden">{c.label}</span>
                    {control}
                  </span>
                );
              })}
              <button type="button" className={`${iconButtonClass} justify-self-end`} aria-label={`Remove ${f.label} ${i + 1}`} onClick={() => onChange(rows.filter((_, j) => j !== i))}><X className="size-3.5" /></button>
            </div>
            {problems.map(({ c, message }) => <span key={c.name} className="block text-[11px] text-destructive">{c.label}: {message}</span>)}
            {clashName !== undefined && <span role="status" className="block text-[11px] text-amber-700 dark:text-amber-400">Port {clash} is already published by “{clashName}”.</span>}
          </div>
        );
      })}
      <div className="flex flex-wrap items-center gap-2">
        <button type="button" className={buttonClass} onClick={() => onChange([...rows, newEditorRow(f)])}><Plus className="size-3" aria-hidden /> Add</button>
        {advancedCount > 0 && (
          <button type="button" className={buttonClass} aria-expanded={more} onClick={() => setMore(v => !v)}>
            {more ? <ChevronDown className="size-3" aria-hidden /> : <ChevronRight className="size-3" aria-hidden />}{more ? 'Fewer' : 'More'}
          </button>
        )}
      </div>
    </div>
  );
}

interface ToolResult { errors: string[]; notes: string[]; applied: boolean }

/** The tabs of an editor: tabs on a wide screen, a picker on a phone. A red mark names a tab with something to fix. */
function TabStrip({ tabs, active, onSelect, badges, issues, large }: {
  tabs: EditorTab[]; active: string; onSelect: (id: string) => void; badges: Record<string, number>; issues: ReadonlySet<string>; large: boolean;
}) {
  const base = useId().replace(/:/g, '');
  const refs = useRef<(HTMLButtonElement | null)[]>([]);
  const onKeyDown = (e: React.KeyboardEvent<HTMLButtonElement>, i: number) => {
    const last = tabs.length - 1;
    const next = e.key === 'ArrowRight' ? (i === last ? 0 : i + 1)
      : e.key === 'ArrowLeft' ? (i === 0 ? last : i - 1)
      : e.key === 'Home' ? 0
      : e.key === 'End' ? last
      : null;
    if (next === null) return;
    e.preventDefault();
    onSelect(tabs[next].id);
    refs.current[next]?.focus();
  };
  const badge = (id: string) => badges[id] ?? 0;
  return (
    <div className="space-y-2">
      <div className="sm:hidden">
        <label className="sr-only" htmlFor={`${base}-select`}>Section</label>
        <select id={`${base}-select`} className={`${inputClass} py-1.5`} value={active} onChange={e => onSelect(e.target.value)}>
          {tabs.map(t => <option key={t.id} value={t.id}>{issues.has(t.id) ? '⚠ ' : ''}{t.label}{badge(t.id) > 0 ? ` (${badge(t.id)})` : ''}</option>)}
        </select>
      </div>
      <div role="tablist" className="hidden flex-nowrap gap-1 overflow-x-auto border-b border-border sm:flex sm:flex-wrap sm:overflow-visible">
        {tabs.map((t, i) => {
          const selected = t.id === active;
          const count = badge(t.id);
          return (
            <button key={t.id} ref={el => { refs.current[i] = el; }} type="button" role="tab" id={`${base}-tab-${t.id}`}
              aria-selected={selected} tabIndex={selected ? 0 : -1} onClick={() => onSelect(t.id)}
              onKeyDown={e => onKeyDown(e, i)}
              className={`-mb-px inline-flex shrink-0 items-center gap-1.5 whitespace-nowrap rounded-t-md border-b-2 px-3 py-1.5 ${large ? 'text-sm' : 'text-xs'} font-medium ${selected ? 'border-primary text-primary' : 'border-transparent text-muted-foreground hover:text-foreground'}`}>
              {issues.has(t.id) && <AlertTriangle className="size-3 text-destructive" aria-label="Needs a fix" />}
              {t.label}
              {count > 0 && <span className={`rounded-full px-1.5 py-0.5 text-[10px] font-semibold ${selected ? 'bg-primary/10 text-primary' : 'bg-muted text-muted-foreground'}`}>{count}</span>}
            </button>
          );
        })}
      </div>
    </div>
  );
}

/** The Review panel: the command the settings become, a summary, or the text of a field. Nothing here has run yet. */
function ReviewPanel({ review, fields, values, ctx }: { review: EditorReview; fields: EditorField[]; values: EditorValues; ctx: ViewContext }) {
  const command = review.preview ? previewCommand(review.preview, fields, values) : '';
  const file = review.text ? String(values[review.text] ?? '') : '';
  const summary = review.template ? text(review.template, { ...ctx, values } as ViewContext) : '';
  return (
    <div className="space-y-2">
      {summary && <p className="whitespace-pre-line text-sm text-muted-foreground">{summary}</p>}
      {review.preview && <CodeBlock title={review.label} text={command} filename="command.txt" />}
      {review.text && file.trim() !== '' && <CodeBlock title="Content" text={file} filename={review.text === 'yaml' ? 'docker-compose.yml' : undefined} />}
      <p className="text-[11px] text-muted-foreground">Nothing has run yet. Use the button below to create it.</p>
    </div>
  );
}

export function EditorBlock({ block, ctx, ui, dialog }: { block: EditorBlockSpec; ctx: ViewContext; ui: LayoutUi; dialog?: boolean }) {
  // The starting values are resolved again whenever the context changes: a dataset an editor field reads may arrive
  // after the editor mounted. Untouched fields follow the new values; a field the person edited keeps its value.
  const seed = useMemo<EditorValues>(() => {
    const start = editorInitial(block.fields, ctx);
    // Reopened from a task: what was filled in then (secrets come back as placeholders).
    for (const f of block.fields) { const r = ctx.restore?.values[f.name]; if (r !== undefined && r !== null && f.input !== 'heading' && f.input !== 'button' && f.input !== 'catalog') start[f.name] = r as EditorValue; }
    return start;
  }, [block.fields, ctx]);
  const seedKey = useMemo(() => JSON.stringify(seed), [seed]);
  const [values, setValues] = useState<EditorValues>(seed);
  // A field the person typed in is no longer filled from another one (the name that follows the image).
  const [touched, setTouched] = useState<Set<string>>(() => new Set(
    block.fields.filter(f => f.defaultFrom && String(seed[f.name] ?? '').trim() !== '').map(f => f.name),
  ));
  const seeded = useRef(seedKey);
  useEffect(() => {
    if (seeded.current === seedKey) return;
    seeded.current = seedKey;
    setValues(current => {
      let next = current;
      for (const [name, value] of Object.entries(seed)) {
        if (touched.has(name) || JSON.stringify(current[name]) === JSON.stringify(value)) continue;
        if (next === current) next = { ...current };
        next[name] = value;
      }
      return next;
    });
  }, [seedKey, seed, touched]);
  const [revealed, setRevealed] = useState<Set<string>>(new Set());
  const [problem, setProblem] = useState<string | null>(null);
  const [failure, setFailure] = useState<string | null>(null);
  const [sending, setSending] = useState<string | null>(null);
  const [open, setOpen] = useState<Set<string>>(new Set());
  const [toolBusy, setToolBusy] = useState<string | null>(null);
  const [toolResult, setToolResult] = useState<Record<string, ToolResult | undefined>>({});
  const [tab, setTab] = useState<string | undefined>(block.tabs?.[0]?.id);
  const [envBox, setEnvBox] = useState<{ field: string; text: string } | null>(null);
  const big = ui.large === true;
  const field = `${inputClass} ${placeholderClass} ${big ? 'py-1.5 !text-sm' : ''}`;
  const set = (name: string, v: EditorValue) => { setTouched(s => new Set(s).add(name)); setValues(s => ({ ...s, [name]: v })); };
  const warnings = editorWarnings(block.fields, values);
  const hidden = useMemo(() => hiddenByHeading(block.fields, open, f => fieldTab(f, block.tabs ?? [])), [block.fields, open, block.tabs]);
  const errorRef = useRef<HTMLDivElement>(null);
  const footerSlot = useDialogFooterSlot();
  const footerClaimId = useId();
  const tabs = useMemo(() => block.tabs ?? [], [block.tabs]);
  const review = block.review;
  const reviewShown = !!review && editorFieldVisible({ name: '__review', label: '', input: 'text', when: review.when }, values);
  const badges = useMemo(() => editorTabBadges(block.fields, tabs, values), [block.fields, tabs, values]);
  const problems = useMemo(() => editorProblems(block.fields, values), [block.fields, values]);
  const elevated = elevatedSet(block.fields, values);
  const submitList = visibleSubmits(block.submits, elevated);
  const issueTabs = useMemo(() => {
    const s = new Set<string>();
    for (const p of problems) { const f = block.fields.find(x => x.name === p.name); const id = f && fieldTab(f, tabs); if (id) s.add(id); }
    return s;
  }, [problems, block.fields, tabs]);
  const reviewId = '__review__';
  const displayTabs: EditorTab[] = review && reviewShown ? [...tabs, { id: reviewId, label: review.label }] : tabs;
  const allTabIds = displayTabs.map(t => t.id);
  const active = tab && allTabIds.includes(tab) ? tab : allTabIds[0];

  useEffect(() => {
    if (allTabIds.length && !allTabIds.includes(tab ?? '')) setTab(allTabIds[0]);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [allTabIds.join('|'), tab]);

  // The name follows the image until the person edits the name (or a name arrives with the screen or from an import).
  useEffect(() => {
    const next = nameFixes(block.fields, values, touched);
    if (Object.keys(next).length) setValues(s => ({ ...s, ...next }));
  }, [values, touched, block.fields]);

  const send = async (s: (typeof block.submits)[number]) => {
    const action = ui.actions.get(s.action);
    if (!action || !ui.submit) return;
    const lackingRequired = editorMissingFields(block.fields, values);
    const bad = editorProblems(block.fields, values);
    if (lackingRequired.length || bad.length) {
      const firstBad = bad[0] ? block.fields.find(f => f.name === bad[0].name) : undefined;
      const first = firstBad ?? lackingRequired[0];
      const id = first && fieldTab(first, tabs);
      if (id && tabs.length) setTab(id);
      const lines = [
        ...(lackingRequired.length ? [`Fill in: ${lackingRequired.map(f => f.label).join(', ')}.`] : []),
        ...bad.map(p => `${p.label}: ${p.message}`),
      ];
      setProblem(lines.join(' '));
      return;
    }
    const { params, missing: lacking } = editorSubmitParams(action, s, block.param, block.fields, values, ctx);
    if (lacking.length) { setProblem(`This screen cannot fill: ${lacking.join(', ')}`); return; }
    setProblem(null); setFailure(null);
    setSending(s.action + s.label);
    try {
      const sendable = Object.fromEntries(block.fields.filter(x => x.input !== 'heading' && x.input !== 'button' && x.input !== 'catalog' && !x.transient).map(x => [x.name, values[x.name]]));
      const extra = ctx.screenId ? { origin: { screenId: ctx.screenId, context: ctx.context ?? null, values: sendable }, confirmContext: ctx.context ?? null, ...(ctx.restore ? { savedFrom: ctx.restore.savedFrom } : {}) } : undefined;
      const r = await ui.submit(action, params, extra);
      if (!r.ok) { setFailure(r.error ?? null); setTimeout(() => errorRef.current?.scrollIntoView({ block: 'nearest' }), 50); }
      ui.onSubmitted?.(r.ok);
    } finally { setSending(null); }
  };

  const runTool = async (f: EditorField) => {
    if (!f.tool || !ui.loadDataset) return;
    const { args, missing } = datasetArgsFromForm(f.tool.args, values, ctx);
    if (missing.length) { setToolResult(r => ({ ...r, [f.name]: { errors: ['Fill in the box first.'], notes: [], applied: false } })); return; }
    setToolBusy(f.name);
    try {
      const r = await ui.loadDataset(f.tool.dataset, args);
      if (!r.ok) { setToolResult(x => ({ ...x, [f.name]: { errors: [r.error], notes: [], applied: false } })); return; }
      const data = (r.data ?? {}) as { fill?: unknown; errors?: unknown; notes?: unknown };
      const errors = Array.isArray(data.errors) ? data.errors.map(String) : [];
      const notes = Array.isArray(data.notes) ? data.notes.map(String) : [];
      const applied = applyFill(block.fields, values, data.fill, ctx);
      const hasFill = data.fill && typeof data.fill === 'object' && Object.keys(data.fill as object).length > 0;
      if (hasFill) {
        // What a tool filled counts as edited, so the name the import brought is not replaced by the image slug.
        setTouched(prev => { const n = new Set(prev); for (const name of applied.filled) n.add(name); return n; });
        setValues(applied.values);
      }
      if (applied.unknown.length) errors.push(`The host answered with settings this form does not have: ${applied.unknown.join(', ')}`);
      setToolResult(x => ({ ...x, [f.name]: { errors, notes, applied: !!hasFill } }));
    } finally { setToolBusy(null); }
  };

  /** An app picked from a catalogue: fill the form exactly as a button's tool does, and count what it filled as edited. */
  const applyPick = (pick: CatalogPick) => {
    const applied = applyFill(block.fields, values, pick.fill, ctx);
    if (pick.fill && typeof pick.fill === 'object' && Object.keys(pick.fill as object).length > 0) {
      setTouched(prev => { const n = new Set(prev); for (const name of applied.filled) n.add(name); return n; });
      setValues(applied.values);
    }
    if (applied.unknown.length) pick.errors.push(`The catalogue answered with settings this form does not have: ${applied.unknown.join(', ')}`);
  };

  const upload = (f: EditorField, file: File | undefined) => {
    if (!file) return;
    if (file.size > 256 * 1024) { setProblem('That file is too large (256 KB at most).'); return; }
    void file.text().then(t => set(f.name, t));
  };

  const listId = (f: EditorField) => `dl-${f.name}`;

  const renderField = (f: EditorField) => {
    if (f.input === 'heading') {
      if (f.collapsed) {
        const isOpen = open.has(f.name);
        return (
          <button key={f.name} type="button" aria-expanded={isOpen} className={`mt-1 flex w-full items-center gap-1 rounded-md border border-border px-2 py-1.5 text-left font-semibold hover:bg-muted ${big ? 'text-sm' : 'text-xs'}`}
            onClick={() => setOpen(s => { const n = new Set(s); if (n.has(f.name)) n.delete(f.name); else n.add(f.name); return n; })}>
            {isOpen ? <ChevronDown className="size-3.5" aria-hidden /> : <ChevronRight className="size-3.5" aria-hidden />}{f.label}
          </button>
        );
      }
      return <h4 key={f.name} className={`pt-2 font-semibold ${big ? 'text-sm' : 'text-xs'}`}>{f.label}</h4>;
    }
    if (f.input === 'catalog' && f.catalog) {
      return (
        <div key={f.name} className="space-y-1">
          <CatalogPicker catalog={f.catalog} big={big} unraid={String(ctx.server?.platform ?? '') === 'unraid'} onPick={applyPick} />
          {f.help && <span className="block text-[11px] text-muted-foreground">{f.help}</span>}
        </div>
      );
    }
    if (f.input === 'button') {
      const res = toolResult[f.name];
      return (
        <div key={f.name} className="space-y-1.5">
          <button type="button" className={`${buttonClass} ${big ? '!text-sm' : ''}`} disabled={toolBusy !== null} onClick={() => runTool(f)}>
            {toolBusy === f.name && <Loader2 className="size-3 animate-spin motion-reduce:animate-none" aria-hidden />}{toolBusy === f.name && f.tool?.busy ? f.tool.busy : f.label}
          </button>
          {res && res.errors.length > 0 && (
            <div role="alert" className="space-y-0.5 rounded-md border border-destructive/30 bg-destructive/10 px-2 py-1.5 text-xs text-destructive">
              <div className="font-medium">{res.applied ? 'Imported what could be converted. These parts were not:' : 'Nothing could be imported:'}</div>
              <ul className="list-disc pl-4">{res.errors.map((e, i) => <li key={i}>{e}</li>)}</ul>
            </div>
          )}
          {res && res.errors.length === 0 && res.applied && <div role="status" className="rounded-md border border-green-300 bg-green-50 px-2 py-1 text-xs text-green-900 dark:border-green-900 dark:bg-green-950/40 dark:text-green-200">Done. Check the fields below.</div>}
          {res && res.notes.length > 0 && <ul className="list-disc space-y-0.5 pl-5 text-[11px] text-muted-foreground">{res.notes.map((n, i) => <li key={i}>{n}</li>)}</ul>}
        </div>
      );
    }
    const used = f.warn && (f.input === 'checkbox' ? values[f.name] === true : Array.isArray(values[f.name]) ? (values[f.name] as unknown[]).length > 0 : String(values[f.name] ?? '').trim() !== '');
    const label = <span className={`${big ? 'text-sm' : 'text-xs'} text-muted-foreground`}>{f.label}{f.required && <span className="text-destructive"> *</span>}</span>;
    const problemText = problem || touched.has(f.name) ? fieldProblem(f, values) : null;
    if (f.input === 'checkbox') {
      return (
        <div key={f.name} className="space-y-0.5">
          <label className={`flex items-center gap-2 ${big ? 'text-sm' : 'text-xs'}`}>
            <input type="checkbox" checked={values[f.name] === true} onChange={e => set(f.name, e.target.checked)} /> {f.label}
          </label>
          {f.help && <span className="block text-[11px] text-muted-foreground">{f.help}</span>}
          {used && <Warn text={f.warn!} />}
        </div>
      );
    }
    let control: React.ReactNode;
    let labelled = true;   // false when the control needs its own label line (several boxes)
    if (f.input === 'select' && f.remote) {
      control = <RemoteSelect f={f} value={String(values[f.name] ?? '')} onChange={v => set(f.name, v)} ctx={ctx} values={values} ui={ui} cls={field} />;
      labelled = false;
    } else if (f.input === 'select' && f.credentialsKind) {
      control = <CredentialSelect f={f} value={String(values[f.name] ?? '')} onChange={v => set(f.name, v)} ui={ui} cls={field} />;
      labelled = false;
    } else if (f.input === 'select') {
      const opts = editorOptions(f, ctx);
      const cur = String(values[f.name] ?? '');
      control = (
        <select className={field} value={cur} onChange={e => set(f.name, e.target.value)}>
          {!opts.some(o => o.value === cur) && <option value={cur}>{cur || '—'}</option>}
          {opts.map(o => <option key={o.value} value={o.value}>{o.label}</option>)}
        </select>
      );
    } else if (f.input === 'textarea') {
      control = (
        <div className="space-y-1">
          <textarea className={`${field} font-mono`} rows={f.height ?? 6} value={String(values[f.name] ?? '')} placeholder={example(f.placeholder)} spellCheck={false} onChange={e => set(f.name, e.target.value)} />
          {f.templates && f.templates.length > 0 && (
            <div className="flex flex-wrap items-center gap-1.5">
              <span className="text-[11px] text-muted-foreground">Start from:</span>
              {f.templates.map(t => (
                <button key={t.label} type="button" className={buttonClass} onClick={() => set(f.name, t.text)}>{t.label}</button>
              ))}
            </div>
          )}
        </div>
      );
      if (f.upload) {
        labelled = false;
        const fileInput = (
          <label className={`${buttonClass} cursor-pointer`}>
            <Upload className="size-3" aria-hidden /> Upload
            <input type="file" className="sr-only" accept=".yml,.yaml,.txt,.json,.md,.env,text/*" onChange={e => { upload(f, e.target.files?.[0]); e.target.value = ''; }} />
          </label>
        );
        control = <div className="space-y-1.5">{control}<div>{fileInput}</div></div>;
      }
    } else if (f.input === 'rows') {
      control = <RowsField f={f} rows={asRows(values[f.name])} onChange={rows => set(f.name, rows)} ctx={ctx} cls={field} values={values} ui={ui} />;
      labelled = false;
    } else if (f.input === 'lines' || f.input === 'pairs') {
      const rows = asStrings(values[f.name]);
      const setRow = (i: number, v: string) => set(f.name, rows.map((r, j) => (j === i ? v : r)));
      const pasted = envBox?.field === f.name ? parseEnvText(envBox.text) : [];
      control = (
        <div className="space-y-1.5">
          {rows.map((r, i) => {
            const eq = r.indexOf('=');
            const k = f.input === 'pairs' ? (eq < 0 ? r : r.slice(0, eq)) : '';
            const v = f.input === 'pairs' ? (eq < 0 ? '' : r.slice(eq + 1)) : r;
            return (
              <div key={i} className="flex items-center gap-1.5">
                {f.input === 'pairs'
                  ? (
                    <>
                      <input className={`${field} basis-2/5 font-mono`} value={k} placeholder="KEY" spellCheck={false} aria-label={`${f.label} name ${i + 1}`} onChange={e => setRow(i, `${e.target.value}=${v}`)} />
                      {f.mask && hiddenPair(k, v) ? (
                        <>
                          <input className={`${field} font-mono`} type={revealed.has(`${f.name}:${i}`) && !v.startsWith(SEALED_PREFIX) ? 'text' : 'password'} value={v} placeholder="value" spellCheck={false} autoComplete="off" aria-label={`${f.label} value ${i + 1}`} onChange={e => setRow(i, `${k}=${e.target.value}`)} />
                          {v.startsWith(SEALED_PREFIX)
                            ? <span className="whitespace-nowrap px-1.5 text-[11px] text-muted-foreground" title="Kept as it is when you save. Use “Show hidden values” at the top to see it.">hidden</span>
                            : <button type="button" className="rounded px-1.5 py-0.5 text-[11px] text-muted-foreground hover:bg-muted hover:text-foreground" onClick={() => setRevealed(s => { const n = new Set(s); const key = `${f.name}:${i}`; if (n.has(key)) n.delete(key); else n.add(key); return n; })}>{revealed.has(`${f.name}:${i}`) ? 'Hide' : 'Show'}</button>}
                        </>
                      ) : (
                        <input className={`${field} font-mono`} value={v} placeholder="value" spellCheck={false} aria-label={`${f.label} value ${i + 1}`} onChange={e => setRow(i, `${k}=${e.target.value}`)} />
                      )}
                    </>
                  )
                  : <input className={`${field} font-mono`} value={v} placeholder={example(f.placeholder)} spellCheck={false} aria-label={`${f.label} ${i + 1}`} onChange={e => setRow(i, e.target.value)} />}
                <button type="button" className={iconButtonClass} aria-label={`Remove ${f.label} ${i + 1}`} onClick={() => set(f.name, rows.filter((_, j) => j !== i))}><X className="size-3.5" /></button>
              </div>
            );
          })}
          <div className="flex flex-wrap items-center gap-2">
            <button type="button" className={buttonClass} onClick={() => set(f.name, [...rows, ''])}><Plus className="size-3" aria-hidden /> Add</button>
            {f.bulk === 'env' && (
              <button type="button" className={buttonClass} aria-expanded={envBox?.field === f.name} onClick={() => setEnvBox(b => (b?.field === f.name ? null : { field: f.name, text: '' }))}>
                {envBox?.field === f.name ? 'Close the .env box' : 'Paste .env'}
              </button>
            )}
          </div>
          {f.bulk === 'env' && envBox?.field === f.name && (
            <div className="space-y-1.5 rounded-md border border-border bg-muted/30 p-2">
              <label className="block text-[11px] text-muted-foreground" htmlFor={`env-${f.name}`}>One KEY=value per line. Comments and blank lines are skipped.</label>
              <textarea id={`env-${f.name}`} className={`${field} font-mono`} rows={4} value={envBox.text} placeholder={example('POSTGRES_PASSWORD=...')} spellCheck={false}
                onChange={e => setEnvBox({ field: f.name, text: e.target.value })} />
              <button type="button" className={buttonClass} disabled={pasted.length === 0}
                onClick={() => { set(f.name, mergeEnvRows(rows, pasted)); setEnvBox(null); }}>
                {pasted.length > 0 ? `Add ${pasted.length} variable${pasted.length === 1 ? '' : 's'}` : 'Add variables'}
              </button>
              <span className="block text-[11px] text-muted-foreground">Secret-looking names stay hidden; nothing pasted is written to the logs.</span>
            </div>
          )}
        </div>
      );
      labelled = false;
    } else {
      control = (
        <span className="min-w-0">
          <input className={field} type={f.input === 'number' ? 'number' : 'text'} value={String(values[f.name] ?? '')} placeholder={example(f.placeholder)}
            spellCheck={false} list={f.suggest ? listId(f) : undefined} onChange={e => set(f.name, e.target.value)} />
          {f.suggest && <datalist id={listId(f)}>{suggestValues(f.suggest, ctx).map(s => <option key={s} value={s} />)}</datalist>}
        </span>
      );
    }
    return (
      <div key={f.name} className="space-y-0.5">
        {labelled ? <label className="block space-y-0.5">{label}{control}</label> : <><div>{label}</div>{control}</>}
        {f.help && <span className="block text-[11px] text-muted-foreground">{f.help}</span>}
        {problemText && <span className="block text-[11px] text-destructive">{problemText}</span>}
        {used && <Warn text={f.warn!} />}
      </div>
    );
  };

  const grouped = tabs.length > 0;
  const shownFields = block.fields.filter(f => editorFieldVisible(f, values) && !hidden.has(f.name) && (!grouped || fieldTab(f, tabs) === active));
  const body = (
    <>
      {grouped && (
        <TabStrip tabs={displayTabs} active={active ?? ''} onSelect={setTab} badges={badges} issues={issueTabs} large={big} />
      )}
      <div role={grouped ? 'tabpanel' : undefined} className="space-y-2">
        {grouped && active === reviewId && review && reviewShown
          ? <ReviewPanel review={review} fields={block.fields} values={values} ctx={ctx} />
          : (
            <>
              {shownFields.map(f => renderField(f))}
              {!grouped && review && reviewShown && (
                <div className="mt-3 space-y-2 border-t border-border pt-3">
                  <h4 className={`font-semibold ${big ? 'text-sm' : 'text-xs'}`}>{review.label}</h4>
                  <ReviewPanel review={review} fields={block.fields} values={values} ctx={ctx} />
                </div>
              )}
            </>
          )}
      </div>
      {problem && <div role="alert" className="text-xs text-destructive">{problem}</div>}
      {elevated && warnings.length > 0 && <div role="status" className="rounded-md border border-amber-300 bg-amber-50 px-2 py-1.5 text-xs text-amber-900 dark:border-amber-800 dark:bg-amber-950/40 dark:text-amber-200">Elevated options are set: they can give this container control over the host.</div>}
      {failure && (
        <div ref={errorRef} role="alert" className="rounded-md border border-destructive/30 bg-destructive/10 px-3 py-2 text-sm text-destructive">
          <div className="font-medium">That did not work</div>
          <div className="whitespace-pre-wrap break-words text-xs">{failure}</div>
        </div>
      )}
    </>
  );
  const submitButtons = submitList.map(s => {
    const action = ui.actions.get(s.action);
    if (!action || !ui.allowed(action) || !actionApplies(action, ctx)) return null;
    return (
      <button key={s.action + s.label} type="button" disabled={ui.busy !== null || sending !== null}
        className={`${s.style === 'danger' ? dangerSubmitClass : primarySubmitClass} ${big ? 'text-sm' : 'text-xs'}`}
        onClick={() => send(s)}>
        {sending === s.action + s.label && <Loader2 className="size-3 animate-spin motion-reduce:animate-none" aria-hidden />}{s.label}
      </button>
    );
  });
  const submitCount = submitButtons.filter(Boolean).length;
  const portalToFooter = !dialog && !!footerSlot?.target && submitCount > 0;
  useEffect(() => {
    if (dialog || !footerSlot?.target || submitCount === 0) return;
    return footerSlot.claim(footerClaimId);
  }, [dialog, footerSlot, submitCount, footerClaimId]);
  if (dialog) {
    return (
      <div className="flex min-h-0 flex-1 flex-col">
        <div className="min-h-0 flex-1 space-y-3 overflow-auto pr-1">{body}</div>
        <div className={DIALOG_FOOTER}>{submitButtons}</div>
      </div>
    );
  }
  if (portalToFooter && footerSlot?.target) {
    return (
      <>
        <div className="space-y-3">{body}</div>
        {createPortal(<>{submitButtons}</>, footerSlot.target)}
      </>
    );
  }
  return (
    <div className="space-y-3">
      {body}
      <div className="flex flex-wrap gap-2 pt-1">{submitButtons}</div>
    </div>
  );
}
