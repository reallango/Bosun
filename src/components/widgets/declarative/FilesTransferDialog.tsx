'use client';

import { useCallback, useEffect, useId, useMemo, useRef, useState } from 'react';
import { ArrowUp, Check, Folder, HardDrive, Loader2, X } from 'lucide-react';
import { fetchWithAuth } from '@/lib/api/fetchWithAuth';
import { readJson } from '@/lib/api/readJson';
import type { TransferConflict, TransferMode } from '@/lib/transfer/types';
import {
  breadcrumbs, DRIVES_PATH, driveKindLabel, isDrivesPath, joinPath, normalizePath,
  parentPathInRoots, pathProblem, rootUsage, WINDOWS_STYLE,
  type FileItem, type FileListing, type FileRoot, type PathStyle,
} from '@/lib/widgets/runtime/files';
import {
  apiErrorMessage, destinationPathProblem, initialDestinationDir, MOVE_SAFETY_TEXT, transferSummary,
  type TransferDestination, type TransferSummary,
} from '@/lib/widgets/runtime/transfer-view';
import { FilesPortal } from './FilesPortal';
import { buttonClass, iconButtonClass, inputClass } from './styles';

const EMPTY_ARGS: Record<string, string> = {};

interface DestState {
  serverId: string;
  name: string;
  instanceId: string;
  style: PathStyle;
  /** False when neither capabilities nor roots could say which path style the destination uses. */
  styleKnown: boolean;
  roots: FileRoot[];
  /** The widget's own dataset arguments (its jail, when the spec maps one). */
  args: Record<string, string>;
  ready: boolean;
}

export interface FilesTransferDialogProps {
  mode: TransferMode;
  items: FileItem[];
  /** The folder the selected items live in, in the source browser's path style. */
  sourceFolder: string;
  sourceServerId: string;
  sourceStyle: PathStyle;
  sourceJail?: string;
  destinations: TransferDestination[];
  widgetType: string;
  dataset?: string;
  rootsDataset?: string;
  capabilitiesDataset?: string;
  pathParam?: string;
  argMap?: Record<string, string>;
  onClose: () => void;
  onStarted: (ids: string[]) => void;
  onError?: (message: string) => void;
}

async function loadDatasetFor(serverId: string, widgetType: string, dataset: string, args: Record<string, string>): Promise<{ ok: true; data: unknown } | { ok: false; error: string }> {
  try {
    const res = await fetchWithAuth(
      `/api/servers/${encodeURIComponent(serverId)}/widget-datasets/${encodeURIComponent(widgetType)}/${encodeURIComponent(dataset)}`,
      { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ args }) },
    );
    const json = await readJson<{ data?: { data: unknown }; error?: { message?: string } }>(res);
    if (!res.ok || !json.data) return { ok: false, error: json.error?.message || `HTTP ${res.status}` };
    return { ok: true, data: json.data.data };
  } catch (err) {
    return { ok: false, error: err instanceof Error ? err.message : String(err) };
  }
}

function configObject(value: unknown): Record<string, unknown> {
  if (value && typeof value === 'object' && !Array.isArray(value)) return value as Record<string, unknown>;
  if (typeof value === 'string' && value.trim()) {
    try {
      const parsed = JSON.parse(value) as unknown;
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) return parsed as Record<string, unknown>;
    } catch { /* an unreadable config is treated as empty */ }
  }
  return {};
}

function argsFromConfig(config: Record<string, unknown>, argMap: Record<string, string>): Record<string, string> {
  const args: Record<string, string> = {};
  for (const [param, key] of Object.entries(argMap)) {
    const value = config[key];
    if (value !== undefined && value !== null && String(value) !== '') args[param] = String(value);
  }
  return args;
}

/**
 * Pick the server and folder a copy or move goes to, then confirm what will happen. The destination's own File Manager
 * widget supplies the folder listing (so its jail and platform apply), and its config supplies the dataset arguments.
 */
export function FilesTransferDialog(props: FilesTransferDialogProps) {
  const {
    mode, items, sourceFolder, sourceServerId, sourceStyle, sourceJail, destinations, widgetType,
    dataset, rootsDataset, capabilitiesDataset, pathParam = 'path', onClose, onStarted, onError,
  } = props;
  const argMap = props.argMap ?? EMPTY_ARGS;
  const titleId = useId();
  const [step, setStep] = useState<'options' | 'confirm'>('options');
  const [serverId, setServerId] = useState(destinations[0]?.serverId ?? '');
  const [dest, setDest] = useState<DestState | null>(null);
  const [dir, setDir] = useState('');
  const [dirDraft, setDirDraft] = useState('');
  const [listing, setListing] = useState<FileListing | null>(null);
  const [listingBusy, setListingBusy] = useState(false);
  const [listingError, setListingError] = useState<string | null>(null);
  const [conflict, setConflict] = useState<TransferConflict>('skip');
  const [preserveMtime, setPreserveMtime] = useState(true);
  const [submitting, setSubmitting] = useState(false);
  const [apiError, setApiError] = useState<string | null>(null);
  const destination = destinations.find(entry => entry.serverId === serverId) ?? null;
  const destinationRef = useRef(destination);
  destinationRef.current = destination;

  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      if (event.key !== 'Escape' || submitting) return;
      event.preventDefault();
      onClose();
    };
    document.addEventListener('keydown', onKey);
    return () => document.removeEventListener('keydown', onKey);
  }, [onClose, submitting]);

  // A new destination: read its widget config (for the jail), its capabilities (for the path style) and its roots.
  useEffect(() => {
    const target = destinationRef.current;
    if (!target) { setDest(null); return; }
    let live = true;
    setDest({ ...target, style: 'posix', styleKnown: false, roots: [], args: {}, ready: false });
    setDir('');
    setDirDraft('');
    setListing(null);
    setListingError(null);
    (async () => {
      let config: Record<string, unknown> = {};
      try {
        const res = await fetchWithAuth(`/api/widgets/${encodeURIComponent(target.instanceId)}`);
        const json = await readJson<{ data?: { widget?: { config?: unknown } } }>(res);
        if (res.ok) config = configObject(json.data?.widget?.config);
      } catch { /* an unreadable config leaves the dataset arguments empty */ }
      if (!live) return;
      const args = argsFromConfig(config, argMap);
      const [capabilities, roots] = await Promise.all([
        capabilitiesDataset
          ? loadDatasetFor(target.serverId, widgetType, capabilitiesDataset, {})
          : Promise.resolve({ ok: true as const, data: null }),
        rootsDataset
          ? loadDatasetFor(target.serverId, widgetType, rootsDataset, args)
          : Promise.resolve({ ok: true as const, data: null }),
      ]);
      if (!live) return;
      const caps = capabilities.ok ? capabilities.data as { pathStyle?: string } | null : null;
      const rawRoots = roots.ok ? roots.data as { roots?: FileRoot[] } | FileRoot[] | null : null;
      const rootList = (Array.isArray(rawRoots) ? rawRoots : rawRoots?.roots ?? []).filter(root => root && typeof root.path === 'string').slice(0, 20);
      const capStyle: PathStyle | null = caps?.pathStyle === WINDOWS_STYLE ? WINDOWS_STYLE : caps?.pathStyle === 'posix' ? 'posix' : null;
      const rootStyle: PathStyle | null = rootList.some(root => /^[A-Za-z]:[\\/]/.test(root.path) || root.path.startsWith('\\\\'))
        ? WINDOWS_STYLE
        : rootList.some(root => root.path.startsWith('/')) ? 'posix' : null;
      const style = capStyle ?? rootStyle;
      if (!style) {
        setDest({ ...target, style: 'posix', styleKnown: false, roots: rootList, args, ready: true });
        setDir('');
        setDirDraft('');
        setListingError(capabilities.ok ? 'The destination did not report whether it uses POSIX or Windows paths.' : capabilities.error);
        return;
      }
      const start = initialDestinationDir(style, args.jail);
      setDest({ ...target, style, styleKnown: true, roots: rootList, args, ready: true });
      setDir(start);
      setDirDraft(start);
      if (!roots.ok && rootsDataset) setListingError(roots.error);
    })();
    return () => { live = false; };
  }, [destination?.serverId, destination?.instanceId, capabilitiesDataset, rootsDataset, widgetType, argMap]);

  // The folder browser: the destination server's own list dataset, so its jail and platform rules apply.
  useEffect(() => {
    if (!dest?.ready || !dest.styleKnown || !dataset || !dir) { setListing(null); setListingBusy(false); return; }
    if (dest.style === WINDOWS_STYLE && isDrivesPath(dir)) { setListing(null); setListingBusy(false); setListingError(null); return; }
    let live = true;
    setListingBusy(true);
    setListingError(null);
    void loadDatasetFor(dest.serverId, widgetType, dataset, { ...dest.args, [pathParam]: dir }).then(result => {
      if (!live) return;
      if (!result.ok) {
        setListing(null);
        setListingError(result.error);
      } else {
        const data = result.data as FileListing | null;
        if (data && Array.isArray(data.items)) setListing(data);
        else { setListing(null); setListingError('The destination did not return a folder listing.'); }
      }
      setListingBusy(false);
    });
    return () => { live = false; };
  }, [dest, dir, dataset, pathParam, widgetType]);

  const navigate = useCallback((path: string) => {
    if (!dest?.styleKnown) return;
    const next = normalizePath(path, dest.style);
    setDir(next);
    setDirDraft(next);
  }, [dest?.style, dest?.styleKnown]);

  const go = () => {
    if (!dest?.styleKnown) return;
    const style = dest.style;
    const value = dirDraft.trim();
    if (style === WINDOWS_STYLE && !value) { navigate(DRIVES_PATH); return; }
    const problem = pathProblem(value, style);
    if (problem) { setListingError(problem); return; }
    navigate(value);
  };

  // Review uses what is in the path field, so a typed folder does not need a separate Go click first.
  const review = () => {
    if (!dest?.styleKnown) return;
    const value = dirDraft.trim();
    const problem = value ? pathProblem(value, dest.style) : destinationPathProblem('', dest.style);
    if (problem) { setListingError(problem); return; }
    if (normalizePath(value, dest.style) !== dir) navigate(value);
    setApiError(null);
    setStep('confirm');
  };

  const pathProblemText = !dest?.ready
    ? 'Choose a destination server.'
    : !dest.styleKnown
      ? (listingError ?? 'The destination path style is unknown.')
      : destinationPathProblem(dir, dest.style);
  const draftValue = dirDraft.trim();
  const draftProblem = !dest?.ready
    ? 'Choose a destination server.'
    : !dest.styleKnown
      ? (listingError ?? 'The destination path style is unknown.')
      : (draftValue ? pathProblem(draftValue, dest.style) : destinationPathProblem('', dest.style));
  const canReview = !!dest?.ready && dest.styleKnown && !draftProblem;
  const folders = useMemo(
    () => (listing?.items ?? []).filter(item => item.kind === 'dir').slice(0, 500),
    [listing],
  );
  const summary: TransferSummary | null = useMemo(() => (destination && dest?.ready && dest.styleKnown && !pathProblemText
    ? transferSummary({
      mode, items, sourcePath: sourceFolder, destination, dir: normalizePath(dir, dest.style),
      conflict, preserveMtime, style: dest.style,
    })
    : null), [mode, items, sourceFolder, destination, dir, conflict, preserveMtime, dest, pathProblemText]);

  const start = async () => {
    if (!dest?.styleKnown || !destination || pathProblemText || submitting) return;
    setSubmitting(true);
    setApiError(null);
    const ids: string[] = [];
    let failure: string | null = null;
    const toDir = normalizePath(dir, dest.style);
    for (const item of items) {
      const body = {
        from: { serverId: sourceServerId, path: joinPath(sourceFolder, item.name, sourceStyle), ...(sourceJail ? { jail: sourceJail } : {}) },
        to: { serverId: dest.serverId, dir: toDir, ...(dest.args.jail ? { jail: dest.args.jail } : {}) },
        mode,
        conflict,
        preserveMtime,
      };
      try {
        const res = await fetchWithAuth('/api/transfers', {
          method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body),
        });
        const json = await readJson<{ data?: { id?: string }; error?: unknown }>(res);
        if (!res.ok || !json.data?.id) { failure = apiErrorMessage(res.status, json); break; }
        ids.push(json.data.id);
      } catch (err) {
        failure = err instanceof Error ? err.message : String(err);
        break;
      }
    }
    setSubmitting(false);
    if (failure) {
      if (ids.length) { onStarted(ids); onError?.(failure); }
      else setApiError(failure);
      return;
    }
    onStarted(ids);
  };

  return (
    <FilesPortal>
      <div
        role="dialog" aria-modal="true" aria-labelledby={titleId}
        className="fixed inset-0 z-50 flex items-start justify-center overflow-y-auto bg-black/30 p-4"
        onClick={() => { if (!submitting) onClose(); }}
      >
        <div className="my-8 w-full max-w-xl rounded-lg border border-border bg-card p-4 text-xs shadow-xl" onClick={event => event.stopPropagation()}>
          <div className="flex items-center gap-2">
            <h3 id={titleId} className="min-w-0 flex-1 truncate text-sm font-semibold">
              {step === 'options'
                ? `${mode === 'move' ? 'Move' : 'Copy'} to another server`
                : summary?.title ?? 'Confirm the transfer'}
            </h3>
            <button type="button" className={iconButtonClass} aria-label="Close" onClick={onClose} disabled={submitting}><X className="size-4" aria-hidden /></button>
          </div>

          {step === 'options' ? (
            <>
              <label className="mt-3 block">
                <span className="font-medium">Destination server</span>
                <select
                  className={`${inputClass} mt-1`} value={serverId} aria-label="Destination server"
                  onChange={event => { setServerId(event.target.value); setStep('options'); }}
                >
                  {!destinations.length && <option value="">No server you may write to has a File Manager</option>}
                  {destinations.map(entry => <option key={entry.serverId} value={entry.serverId}>{entry.name}</option>)}
                </select>
              </label>

              <div className="mt-3">
                <div className="flex items-center justify-between gap-2">
                  <span className="font-medium">Destination folder</span>
                  <span className="text-[11px] text-muted-foreground">{dest?.ready ? (dest.styleKnown ? (dest.style === WINDOWS_STYLE ? 'Windows paths' : 'POSIX paths') : 'Path style unknown') : 'Checking…'}</span>
                </div>
                <div className="mt-1 flex items-center gap-1">
                  <input
                    className={`${inputClass} min-w-0 flex-1`} aria-label="Destination folder path" value={dirDraft}
                    disabled={!dest?.ready || !dest.styleKnown}
                    placeholder={dest?.style === WINDOWS_STYLE ? 'C:\\Backups' : '/srv/backups'}
                    onChange={event => setDirDraft(event.target.value)}
                    onKeyDown={event => { if (event.key === 'Enter') { event.preventDefault(); go(); } }}
                  />
                  <button type="button" className={buttonClass} onClick={go} disabled={!dest?.ready || !dest.styleKnown}>Go</button>
                  <button
                    type="button" className={`${iconButtonClass} shrink-0`} aria-label="Up one folder" title="Up one folder"
                    disabled={!dest?.ready || !dest.styleKnown || (dest.style === WINDOWS_STYLE ? isDrivesPath(dir) : dir === '/')}
                    onClick={() => navigate(parentPathInRoots(dir, dest?.roots ?? [], dest?.style ?? 'posix'))}
                  >
                    <ArrowUp className="size-4" aria-hidden />
                  </button>
                </div>
                {dest?.ready && (
                  <div className="mt-1 flex flex-wrap items-center gap-1 text-[11px] text-muted-foreground">
                    {breadcrumbs(dir, dest.style, dest.roots).map((crumb, index) => (
                      <span key={`${crumb.path}-${index}`} className="flex items-center gap-1">
                        {index > 0 && <span>{dest.style === WINDOWS_STYLE ? '\\' : '/'}</span>}
                        <button type="button" className="rounded px-0.5 hover:bg-muted hover:text-foreground" onClick={() => navigate(crumb.path)} title={crumb.path || 'This PC'}>
                          {crumb.name || (dest.style === WINDOWS_STYLE ? 'This PC' : '/')}
                        </button>
                      </span>
                    ))}
                  </div>
                )}
                {(draftProblem ?? pathProblemText) && dest?.ready && <p className="mt-1 text-[11px] text-amber-700 dark:text-amber-300">{draftProblem ?? pathProblemText}</p>}
              </div>

              <div className="mt-2 max-h-56 overflow-auto rounded border border-border" aria-label="Destination folders">
                {!dest?.ready && <p className="p-2 text-muted-foreground"><Loader2 className="mr-1 inline size-3 animate-spin motion-reduce:animate-none" aria-hidden />Loading the destination…</p>}
                {dest?.ready && dest.style === WINDOWS_STYLE && isDrivesPath(dir) && (
                  <div className="grid grid-cols-1 gap-1 p-2 sm:grid-cols-2">
                    {dest.roots.length ? dest.roots.map(root => {
                      const usage = rootUsage(root);
                      return (
                        <button key={root.path} type="button" className="flex min-w-0 items-center gap-2 rounded p-1 text-left hover:bg-muted" onClick={() => navigate(root.path)} title={root.path}>
                          <HardDrive className="size-4 shrink-0 text-primary" aria-hidden />
                          <span className="min-w-0 flex-1">
                            <span className="block truncate font-medium">{root.name}{root.label ? ` · ${root.label}` : ''}</span>
                            <span className="block truncate text-[10px] text-muted-foreground">{driveKindLabel(root.drive)}</span>
                            {usage && (
                              <>
                                <span className="mt-1 block h-1 overflow-hidden rounded bg-muted"><span className="block h-full bg-primary" style={{ width: `${usage.percent}%` }} /></span>
                                <span className="block truncate text-[10px] text-muted-foreground">{usage.text}</span>
                              </>
                            )}
                          </span>
                        </button>
                      );
                    }) : <p className="col-span-full p-1 text-muted-foreground">No drives were reported. Type a path such as C:\Backups.</p>}
                  </div>
                )}
                {dest?.ready && !(dest.style === WINDOWS_STYLE && isDrivesPath(dir)) && (
                  <>
                    {listingBusy && <p className="p-2 text-muted-foreground"><Loader2 className="mr-1 inline size-3 animate-spin motion-reduce:animate-none" aria-hidden />Loading…</p>}
                    {!listingBusy && listingError && <p role="alert" className="p-2 text-destructive">{listingError}</p>}
                    {!listingBusy && !listingError && !folders.length && <p className="p-2 text-muted-foreground">No folders here. Use this folder or type another path.</p>}
                    {!listingBusy && folders.map(item => (
                      <button key={item.name} type="button" className="flex w-full items-center gap-2 border-b border-border px-2 py-1 text-left last:border-0 hover:bg-muted" onClick={() => navigate(joinPath(dir, item.name, dest.style))}>
                        <Folder className="size-3.5 shrink-0 text-primary" aria-hidden />
                        <span className="min-w-0 flex-1 truncate">{item.name}</span>
                      </button>
                    ))}
                  </>
                )}
              </div>

              <fieldset className="mt-3">
                <legend className="font-medium">If a file already exists at the destination</legend>
                <div className="mt-1 flex flex-wrap gap-3">
                  <label className="flex items-center gap-1"><input type="radio" name="transfer-conflict" checked={conflict === 'skip'} onChange={() => setConflict('skip')} /> Skip it</label>
                  <label className="flex items-center gap-1"><input type="radio" name="transfer-conflict" checked={conflict === 'rename'} onChange={() => setConflict('rename')} /> Keep both (rename the new copy)</label>
                  <label className="flex items-center gap-1"><input type="radio" name="transfer-conflict" checked={conflict === 'overwrite'} onChange={() => setConflict('overwrite')} /> Replace it</label>
                </div>
                <p className="mt-1 text-[11px] text-muted-foreground">Folders are never replaced in place: an existing folder is skipped or the new folder gets a different name.</p>
              </fieldset>

              <label className="mt-3 flex items-center gap-2">
                <input type="checkbox" checked={preserveMtime} onChange={event => setPreserveMtime(event.target.checked)} />
                Preserve the modified time
              </label>

              {mode === 'move' && (
                <p className="mt-3 rounded border border-amber-300 bg-amber-50 px-2 py-1 text-[11px] text-amber-900 dark:border-amber-800 dark:bg-amber-950/40 dark:text-amber-200">
                  {MOVE_SAFETY_TEXT}
                </p>
              )}

              <div className="mt-4 flex justify-end gap-2">
                <button type="button" className={buttonClass} onClick={onClose}>Cancel</button>
                <button type="button" className={buttonClass} disabled={!canReview} onClick={review}>
                  Review…
                </button>
              </div>
            </>
          ) : (
            <>
              {summary && (
                <div className="mt-3 space-y-2">
                  <p className="font-medium">{summary.what}</p>
                  <ul className="list-disc space-y-1 pl-4 text-muted-foreground">
                    {summary.lines.map(line => <li key={line}>{line}</li>)}
                  </ul>
                  {mode === 'move' && (
                    <p className="rounded border border-amber-300 bg-amber-50 px-2 py-1 text-[11px] text-amber-900 dark:border-amber-800 dark:bg-amber-950/40 dark:text-amber-200">
                      {MOVE_SAFETY_TEXT}
                    </p>
                  )}
                </div>
              )}
              {apiError && <p role="alert" className="mt-3 break-words rounded border border-destructive/30 bg-destructive/10 px-2 py-1 text-destructive">{apiError}</p>}
              <div className="mt-4 flex justify-end gap-2">
                <button type="button" className={buttonClass} onClick={() => setStep('options')} disabled={submitting}>Back</button>
                <button type="button" className={buttonClass} onClick={() => void start()} disabled={submitting || !summary}>
                  {submitting ? 'Starting…' : items.length === 1 ? (mode === 'move' ? 'Start the move' : 'Start the copy') : `Start ${items.length} transfers`}
                </button>
              </div>
            </>
          )}

          {step === 'options' && apiError && <p role="alert" className="mt-3 break-words rounded border border-destructive/30 bg-destructive/10 px-2 py-1 text-destructive">{apiError}</p>}
          {step === 'options' && (
            <p className="mt-3 flex items-center gap-1 text-[11px] text-muted-foreground"><Check className="size-3" aria-hidden />The bytes travel between the two servers through Bosun, never through this browser.</p>
          )}
        </div>
      </div>
    </FilesPortal>
  );
}
