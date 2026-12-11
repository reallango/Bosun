'use client';

import { useCallback, useEffect, useMemo, useReducer, useRef, useState } from 'react';
import { usePathname, useRouter, useSearchParams } from 'next/navigation';
import {
  ArrowLeft, ArrowRight, ArrowUp, Check, Clipboard, Copy, Download, Eye, File, FilePlus, Folder, Info,
  FolderPlus, Grid2X2, List, Loader2, MoreVertical, Pencil, RefreshCw, Scissors, Trash2, Upload, X,
} from 'lucide-react';
import type { Block } from '@/lib/widgets/runtime/spec-v2';
import type { ViewContext } from '@/lib/widgets/runtime/layout';
import type { PublicActionLike } from '@/lib/widgets/runtime/layout';
import {
  breadcrumbs, createFilesState, dropDirectory, dropProblem, filesReducer, joinPath, normalizePath, pathFromSearch,
  selectedItems, setPathInSearch, visibleItems, type FileItem, type FileListing, type FileSort,
} from '@/lib/widgets/runtime/files';
import { useWidgetSize } from '@/components/dashboard/widget-size';
import { useWidgetFill } from './fill';
import type { LayoutUi } from './LayoutView';
import { buttonClass, iconButtonClass, inputClass, toolbarButtonClass } from './styles';

type FilesBlockSpec = Extract<Block, { type: 'files' }>;

interface Root { name: string; path: string; detail?: string }
interface UploadTask { id: string; name: string; size: number; loaded: number; status: 'queued' | 'uploading' | 'done' | 'error' | 'cancelled'; error?: string; conflict?: boolean; file?: File; xhr?: XMLHttpRequest }

const KIND_ICON = { dir: Folder, file: File, link: File, other: File } as const;
const KIND_LABEL: Record<string, string> = { dir: 'folder', file: 'file', link: 'link', other: 'other' };

function bytes(n: number | undefined): string {
  if (n === undefined || !Number.isFinite(n)) return '';
  if (n < 1024) return `${n} B`;
  const units = ['KB', 'MB', 'GB', 'TB'];
  let v = n / 1024;
  let i = 0;
  while (v >= 1024 && i < units.length - 1) { v /= 1024; i++; }
  return `${v >= 10 ? v.toFixed(0) : v.toFixed(1)} ${units[i]}`;
}

function mimeGuess(name: string): string {
  const ext = (name.split('.').pop() ?? '').toLowerCase();
  if (['png'].includes(ext)) return 'image/png';
  if (['jpg', 'jpeg'].includes(ext)) return 'image/jpeg';
  if (ext === 'gif') return 'image/gif';
  if (ext === 'webp') return 'image/webp';
  if (ext === 'svg') return 'image/svg+xml';
  if (ext === 'pdf') return 'application/pdf';
  if (['zip'].includes(ext)) return 'application/zip';
  if (['gz', 'tgz'].includes(ext)) return 'application/gzip';
  if (['tar'].includes(ext)) return 'application/x-tar';
  if (['txt', 'log', 'md', 'json', 'xml', 'csv', 'sh', 'py', 'js', 'ts', 'css', 'html', 'htm', 'yml', 'yaml', 'conf', 'ini'].includes(ext)) return 'text/plain';
  return 'application/octet-stream';
}

function when(ms: number | string | undefined): string {
  if (ms === undefined || ms === '') return '';
  const d = typeof ms === 'number' ? new Date(ms * (ms < 1e12 ? 1000 : 1)) : new Date(ms);
  return Number.isNaN(d.getTime()) ? '' : d.toLocaleString();
}

function itemRow(item: FileItem, path: string): Record<string, unknown> {
  return { ...item, path: joinPath(path, item.name), fullPath: joinPath(path, item.name) };
}

/**
 * A `files` block: a generic folder browser over a dataset that lists one directory. Core owns navigation, selection,
 * clipboard, drag and drop, sorting and filtering; every row and toolbar action is one of the widget's own actions.
 * Nothing here is file-specific beyond the item shape (`name`, `kind`, `size`, ...), so another package can browse a
 * tree of containers or buckets with the same block.
 */
export function FilesBlock({ block, ctx, ui }: { block: FilesBlockSpec; ctx: ViewContext; ui: LayoutUi }) {
  const serverId = ui.serverId ?? '';
  const widgetType = ui.widgetType ?? '';
  const fill = useWidgetFill();
  const { size } = useWidgetSize();
  const router = useRouter();
  const pathname = usePathname();
  const search = useSearchParams();
  const settings = block.settings ?? {};
  const config = useMemo(() => ctx.config ?? {}, [ctx.config]);
  const startPath = (ui.page ? pathFromSearch(search.toString()) : null) ?? block.startPath ?? '/';
  const configured = (key: string | undefined): unknown => (key ? config[key] : undefined);
  const showHiddenDefault = String(configured(settings.showHidden) ?? '') === 'true';
  const sortValue = String(configured(settings.sort) ?? '');
  const sortDefault: FileSort = sortValue === 'size' || sortValue === 'modified' || sortValue === 'type' ? sortValue : 'name';
  const lookDefault: 'grid' | 'list' = String(configured(settings.look) ?? '') === 'grid' ? 'grid' : 'list';
  const bookmarks = String(configured(settings.bookmarks) ?? '').split(',').map(x => x.trim()).filter(Boolean).slice(0, 12);

  const [state, dispatch] = useReducer(filesReducer, undefined, () => createFilesState({
    path: startPath, showHidden: showHiddenDefault, sort: sortDefault, look: lookDefault,
  }));
  const [listing, setListing] = useState<FileListing | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [roots, setRoots] = useState<Root[]>([]);
  const [recent, setRecent] = useState<string[]>([]);
  const [notice, setNotice] = useState<string | null>(null);
  const [menu, setMenu] = useState<{ x: number; y: number; item: FileItem } | null>(null);
  const [prompt, setPrompt] = useState<{ kind: 'rename' | 'copy' | 'move' | 'newFolder' | 'newFile' | 'chmod' | 'chown' | 'chgrp'; item?: FileItem; value: string; recursive?: boolean } | null>(null);
  const [uploads, setUploads] = useState<UploadTask[]>([]);
  const [dragOver, setDragOver] = useState<string | null>(null);
  const fileInput = useRef<HTMLInputElement | null>(null);
  const gridRef = useRef<HTMLDivElement | null>(null);
  const lastPath = useRef(state.path);
  const [pathDraft, setPathDraft] = useState(startPath);
  const [sheet, setSheet] = useState<{ item: FileItem; mode: 'preview' | 'details' } | null>(null);
  const [sheetText, setSheetText] = useState<string | null>(null);
  const [sheetHash, setSheetHash] = useState<string | null>(null);
  const [sheetBusy, setSheetBusy] = useState(false);
  const [archiveItems, setArchiveItems] = useState<{ name: string; size?: number; kind?: string }[] | null>(null);

  const pathParam = block.pathParam ?? 'path';
  const argMap = useMemo(() => block.args ?? {}, [block.args]);
  const argsFor = useCallback((extra: Record<string, string> = {}): Record<string, string> => {
    const out: Record<string, string> = { ...extra };
    for (const [param, key] of Object.entries(argMap)) {
      const v = config[key];
      if (v !== undefined && v !== null && String(v) !== '') out[param] = String(v);
    }
    return out;
  }, [argMap, config]);
  const items = useMemo(() => listing?.items ?? [], [listing]);
  const shown = useMemo(() => visibleItems(items, state), [items, state]);
  const order = useMemo(() => shown.map(i => i.name), [shown]);
  const selected = useMemo(() => selectedItems(items, state.selection), [items, state.selection]);
  const single = selected.length === 1 ? selected[0] : null;

  const elevated = String(config.account ?? '') === 'service';
  const actionOf = useCallback((id: string | undefined): PublicActionLike | undefined => {
    if (!id) return undefined;
    const ref = elevated ? block.elevated?.[id] : undefined;
    return ui.actions.get(ref ?? id);
  }, [ui.actions, elevated, block.elevated]);

  /** The parameters an action declares, filled from the browser's conventions (path, name, paths, to, dir). */
  const paramsFor = useCallback((action: PublicActionLike, target?: FileItem | null, extra: Record<string, unknown> = {}): Record<string, unknown> => {
    const out: Record<string, unknown> = {};
    const names = Object.keys(action.params ?? {});
    const chosen = target ? [target] : selected;
    for (const name of names) {
      if (name in extra) { if (extra[name] !== undefined) out[name] = extra[name]; continue; }
      if (name in argMap) {
        const v = config[argMap[name]];
        if (v !== undefined && v !== null && String(v) !== '') { out[name] = String(v); continue; }
      }
      if (name === 'path') out[name] = target ? joinPath(state.path, target.name) : state.path;
      else if (name === 'name') out[name] = target ? target.name : chosen[0]?.name;
      else if (name === 'paths') out[name] = (chosen.length ? chosen : target ? [target] : []).map(i => joinPath(state.path, i.name)).join('\n');
      else if (name === 'to') out[name] = state.path;
      else if (name === 'dir') out[name] = state.path;
      else if (name === 'recursive') out[name] = false;
      else if (name === 'overwrite') out[name] = false;
    }
    return out;
  }, [selected, state.path, argMap, config]);

  const loadDataset = ui.loadDataset;
  const load = useCallback(async () => {
    if (!loadDataset || !serverId || !widgetType) return;
    setLoading(true);
    try {
      const r = await loadDataset(block.dataset, { ...argsFor(), [pathParam]: state.path });
      if (!r.ok) { setError(r.error); setListing(null); return; }
      const data = r.data as FileListing | null;
      if (!data || !Array.isArray(data.items)) { setError('The listing dataset did not answer a list of items.'); setListing(null); return; }
      setError(data.error ?? null);
      setListing(data);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setLoading(false);
    }
  }, [loadDataset, serverId, widgetType, block.dataset, pathParam, state.path, argsFor]);

  const run = useCallback((action: PublicActionLike, target?: FileItem | null, extra: Record<string, unknown> = {}) => {
    const params = paramsFor(action, target, extra);
    if (elevated && !/^files\.(view|read)$/.test(action.permission)) {
      const p = String(params.path ?? params.paths ?? params.dir ?? '');
      if (!window.confirm(`This changes files through the service account. Continue with ${action.label}?`)) return;
      if (/(^|\/)(etc\/(shadow|sudoers)|\.[^/]*\/\.ssh)(\/|$)/.test(p) && !window.confirm('This touches a sensitive account or system file. Continue?')) return;
    }
    const row = target ? itemRow(target, state.path) : null;
    if (ui.onActionWithRow) ui.onActionWithRow(action, row, params);
    else ui.onAction(action, params);
    // The action runner reloads the widget or screen it was started from; a browser's dataset is its own, so look again.
    setTimeout(() => { void load(); }, 900);
  }, [paramsFor, state.path, ui, load]);

  useEffect(() => { setPathDraft(state.path); }, [state.path]);
  useEffect(() => {
    try { const raw = localStorage.getItem(`bosun.files.recent:${widgetType}`); if (raw) setRecent((JSON.parse(raw) as string[]).filter(p => typeof p === 'string').slice(0, 8)); } catch { /* storage disabled */ }
  }, [widgetType]);

  useEffect(() => { void load(); }, [load]);

  useEffect(() => {
    if (!block.roots || !loadDataset || !serverId || !widgetType) return;
    let live = true;
    void (async () => {
      const r = await loadDataset(block.roots!, argsFor());
      if (!live || !r.ok) return;
      const data = r.data as { roots?: Root[] } | Root[] | null;
      const list = Array.isArray(data) ? data : data?.roots;
      if (Array.isArray(list)) setRoots(list.filter(x => x && typeof x.path === 'string').slice(0, 20));
    })();
    return () => { live = false; };
  }, [block.roots, loadDataset, serverId, widgetType, argsFor]);

  // A page screen keeps the folder in the URL, so a reload or a shared link opens the same folder.
  useEffect(() => {
    if (!ui.page || lastPath.current === state.path) return;
    lastPath.current = state.path;
    const qs = setPathInSearch(search.toString(), state.path, true);
    router.replace(`${pathname}${qs}`, { scroll: false });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [state.path, ui.page]);

  const streamUrl = (action: PublicActionLike, item?: FileItem | null): string => {
    const params = paramsFor(action, item ?? null);
    const qs = new URLSearchParams();
    for (const [k, v] of Object.entries(params)) if (v !== undefined && v !== null) qs.set(k, String(v));
    return `/api/servers/${encodeURIComponent(serverId)}/widget-streams/${encodeURIComponent(widgetType)}/${encodeURIComponent(action.id)}?${qs.toString()}`;
  };
  const previewAction = actionOf(block.previewStream);
  const previewUrl = sheet && sheet.mode === 'preview' && previewAction ? streamUrl(previewAction, sheet.item) : null;
  const ext = sheet ? (sheet.item.name.split('.').pop() ?? '').toLowerCase() : '';
  const isImage = ['png', 'jpg', 'jpeg', 'gif', 'webp', 'svg'].includes(ext);
  const isPdf = ext === 'pdf';
  const isArchive = ['zip', 'tar', 'gz', 'tgz', 'xz', 'txz'].includes(ext);
  useEffect(() => {
    if (!sheet || sheet.mode !== 'preview' || !isArchive || !block.archiveList || !loadDataset) { setArchiveItems(null); return; }
    let live = true;
    void loadDataset(block.archiveList, { ...argsFor(), path: joinPath(state.path, sheet.item.name) }).then(r => {
      if (!live) return;
      const data = r.ok ? (r.data as { items?: { name: string; size?: number; kind?: string }[] }) : null;
      setArchiveItems(data?.items ?? null);
    });
    return () => { live = false; };
  }, [sheet, isArchive, block.archiveList, loadDataset, argsFor, state.path]);
  useEffect(() => {
    if (!sheet || sheet.mode !== 'preview' || !previewUrl || isImage || isPdf) { setSheetText(null); return; }
    const ctrl = new AbortController();
    setSheetBusy(true);
    void fetch(previewUrl, { signal: ctrl.signal })
      .then(r => r.arrayBuffer())
      .then(buf => {
        const bytes = new Uint8Array(buf.slice(0, 256 * 1024));
        if (isArchive) {
          setSheetText(`Archive (${sheet.item.name}). Use Extract or Archive listing.`);
        } else if (bytes.includes(0)) {
          const hex = Array.from(bytes.slice(0, 4096)).map(b => b.toString(16).padStart(2, '0')).join(' ');
          setSheetText(`Binary — first 4 KB (hex):\n${hex}`);
        } else {
          setSheetText(new TextDecoder().decode(bytes));
        }
      })
      .catch(err => { if ((err as Error).name !== 'AbortError') setSheetText(String(err)); })
      .finally(() => setSheetBusy(false));
    return () => ctrl.abort();
  }, [sheet, previewUrl, isImage, isPdf, isArchive]);
  useEffect(() => {
    if (!menu) return;
    const close = () => setMenu(null);
    window.addEventListener('click', close);
    window.addEventListener('scroll', close, true);
    return () => { window.removeEventListener('click', close); window.removeEventListener('scroll', close, true); };
  }, [menu]);

  const navigate = (path: string) => {
    dispatch({ type: 'navigate', path });
    const key = `bosun.files.recent:${widgetType}`;
    setRecent(prev => {
      const next = [path, ...prev.filter(p => p !== path)].slice(0, 8);
      try { localStorage.setItem(key, JSON.stringify(next)); } catch { /* storage disabled */ }
      return next;
    });
  };
  const openItem = (item: FileItem) => {
    if (item.kind === 'dir') { navigate(joinPath(state.path, item.name)); return; }
    if (block.previewStream) { setSheet({ item, mode: 'preview' }); setSheetText(null); setSheetHash(null); return; }
    const open = actionOf(block.open);
    if (open) run(open, item);
    else {
      const preview = actionOf(block.preview);
      if (preview) run(preview, item);
    }
  };

  const download = (item?: FileItem | null) => {
    const action = actionOf(block.download);
    if (!action || !serverId || !widgetType) { setNotice('No download action is configured.'); return; }
    const target = item ?? (single ?? null);
    const url = streamUrl(action, target);
    const a = document.createElement('a');
    a.href = url;
    a.rel = 'noopener';
    document.body.appendChild(a);
    a.click();
    a.remove();
  };

  const uploadUrl = (action: PublicActionLike, file: File, overwrite: boolean, conflict = ''): string => {
    const qs = new URLSearchParams();
    for (const name of Object.keys(action.params ?? {})) {
      if (name === 'path') qs.set(name, joinPath(state.path, file.name));
      else if (name === 'dir') qs.set(name, state.path);
      else if (name === 'name') qs.set(name, file.name);
      else if (name === 'overwrite') qs.set(name, overwrite ? 'true' : 'false');
      else if (name === 'conflict' && conflict) qs.set(name, conflict);
    }
    return `/api/servers/${encodeURIComponent(serverId)}/widget-streams/${encodeURIComponent(widgetType)}/${encodeURIComponent(action.id)}?${qs.toString()}`;
  };

  const putFile = (task: UploadTask, overwrite: boolean, conflict = '') => {
    const action = actionOf(block.upload);
    if (!action || !task.file) return;
    if (elevated && !window.confirm(`Upload ${task.name} through the service account?`)) return;
    const xhr = new XMLHttpRequest();
    xhr.open('PUT', uploadUrl(action, task.file, overwrite, conflict));
    xhr.setRequestHeader('Content-Type', 'application/octet-stream');
    xhr.upload.onprogress = e => {
      if (e.lengthComputable) setUploads(prev => prev.map(t => t.id === task.id ? { ...t, loaded: e.loaded, status: 'uploading' } : t));
    };
    xhr.onload = () => {
      if (xhr.status >= 200 && xhr.status < 300) {
        setUploads(prev => prev.map(t => t.id === task.id ? { ...t, status: 'done', loaded: task.size, xhr: undefined } : t));
        void load();
      } else {
        let message = `HTTP ${xhr.status}`;
        try { const j = JSON.parse(xhr.responseText) as { error?: { message?: string } }; message = j.error?.message || message; } catch { /* not JSON */ }
        const conflict = xhr.status === 409 || /exists/i.test(message);
        setUploads(prev => prev.map(t => t.id === task.id ? { ...t, status: 'error', error: message, conflict, xhr: undefined } : t));
      }
    };
    xhr.onerror = () => setUploads(prev => prev.map(t => t.id === task.id ? { ...t, status: 'error', error: 'The upload failed', xhr: undefined } : t));
    xhr.onabort = () => setUploads(prev => prev.map(t => t.id === task.id ? { ...t, status: 'cancelled', xhr: undefined } : t));
    setUploads(prev => prev.map(t => t.id === task.id ? { ...t, status: 'uploading', xhr } : t));
    xhr.send(task.file);
  };

  const addFiles = (files: FileList | File[]) => {
    if (!block.upload) { setNotice('No upload action is configured.'); return; }
    const action = actionOf(block.upload);
    if (!action) { setNotice('No upload action is configured.'); return; }
    const next: UploadTask[] = Array.from(files).map((file, i) => ({
      id: `${Date.now()}-${i}-${file.name}`, name: file.name, size: file.size, loaded: 0, status: 'queued', file,
    }));
    setUploads(prev => [...prev, ...next]);
    for (const task of next) putFile(task, false);
  };

  const pasteClipboard = () => {
    const clip = state.clipboard;
    if (!clip || !clip.names.length) return;
    const action = actionOf(clip.mode === 'cut' ? block.move : block.copy);
    if (!action) { setNotice(clip.mode === 'cut' ? 'No move action is configured.' : 'No copy action is configured.'); return; }
    const params = paramsFor(action, null, {
      paths: clip.names.map(n => joinPath(clip.source, n)).join('\n'),
      to: state.path, dir: state.path, overwrite: false, path: undefined,
    });
    if (ui.onActionWithRow) ui.onActionWithRow(action, null, params); else ui.onAction(action, params);
    if (clip.mode === 'cut') dispatch({ type: 'clearClipboard' });
    setTimeout(() => { void load(); }, 900);
  };

  const onKeyDown = (e: React.KeyboardEvent) => {
    const meta = e.ctrlKey || e.metaKey;
    if (meta && e.key.toLowerCase() === 'a') { e.preventDefault(); dispatch({ type: 'selectAll', order }); return; }
    if (meta && e.key.toLowerCase() === 'c') { if (state.selection.length) { e.preventDefault(); dispatch({ type: 'setClipboard', names: state.selection, source: state.path, mode: 'copy' }); } return; }
    if (meta && e.key.toLowerCase() === 'x') { if (state.selection.length) { e.preventDefault(); dispatch({ type: 'setClipboard', names: state.selection, source: state.path, mode: 'cut' }); } return; }
    if (meta && e.key.toLowerCase() === 'v') { e.preventDefault(); pasteClipboard(); return; }
    if (e.key === 'Backspace') { e.preventDefault(); dispatch({ type: 'up' }); return; }
    if (e.key === 'Enter' && single) { e.preventDefault(); openItem(single); return; }
    if (e.key === 'F2' && single && block.rename) { e.preventDefault(); setPrompt({ kind: 'rename', item: single, value: single.name }); return; }
    if (e.key === 'Delete' && state.selection.length && block.delete) { e.preventDefault(); promptDelete(); return; }
    if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
      if (!order.length) return;
      e.preventDefault();
      const at = single ? order.indexOf(single.name) : -1;
      const next = e.key === 'ArrowDown' ? Math.min(order.length - 1, at + 1) : Math.max(0, at - 1);
      const item = shown[next];
      if (item) { dispatch({ type: 'click', name: item.name, order }); focusRow(item.name); }
    }
  };

  const focusRow = (name: string) => {
    requestAnimationFrame(() => {
      const el = gridRef.current?.querySelector<HTMLElement>(`[data-name="${CSS.escape(name)}"]`);
      el?.focus();
    });
  };

  const promptDelete = () => {
    const action = actionOf(block.delete);
    if (!action) return;
    const targets = selected.length ? selected : single ? [single] : [];
    if (!targets.length) return;
    const params = paramsFor(action, null, {
      paths: targets.length === 1 ? undefined : targets.map(i => joinPath(state.path, i.name)).join('\n'),
      path: targets.length === 1 ? joinPath(state.path, targets[0].name) : undefined,
      name: targets.length === 1 ? targets[0].name : undefined,
      recursive: false,
    });
    if (ui.onActionWithRow) ui.onActionWithRow(action, targets.length === 1 ? itemRow(targets[0], state.path) : null, params);
    else ui.onAction(action, params);
    setTimeout(() => { void load(); }, 900);
  };

  const submitPrompt = () => {
    if (!prompt) return;
    const value = prompt.value.trim();
    if (!value) return;
    const action = prompt.kind === 'chmod' ? actionOf('chmod') : prompt.kind === 'chown' ? actionOf('chown') : prompt.kind === 'chgrp' ? actionOf('chgrp') : actionOf(prompt.kind === 'rename' ? block.rename : prompt.kind === 'copy' ? block.copy : prompt.kind === 'move' ? block.move : prompt.kind === 'newFolder' ? block.newFolder : block.newFile);
    if (!action) { setPrompt(null); return; }
    const extra: Record<string, unknown> = {};
    if (prompt.kind === 'rename') extra.to = value;
    else if (prompt.kind === 'copy' || prompt.kind === 'move') extra.to = normalizePath(value);
    else if (prompt.kind === 'chmod') { extra.mode = value; extra.recursive = prompt.recursive === true; extra.path = joinPath(state.path, prompt.item?.name ?? ''); }
    else if (prompt.kind === 'chown') { const [owner, group] = value.split(':'); extra.owner = owner; extra.group = group ?? ''; extra.recursive = prompt.recursive === true; extra.path = joinPath(state.path, prompt.item?.name ?? ''); }
    else if (prompt.kind === 'chgrp') { extra.group = value; extra.recursive = prompt.recursive === true; extra.path = joinPath(state.path, prompt.item?.name ?? ''); }
    else extra.name = value;
    if (prompt.kind === 'newFolder' || prompt.kind === 'newFile') extra.dir = state.path;
    if (prompt.kind === 'copy' || prompt.kind === 'move') extra.paths = undefined;
    run(action, prompt.item ?? null, extra);
    setPrompt(null);
  };

  const onDropRows = (target: FileItem | null) => {
    const problem = dropProblem(state, target);
    if (problem) { setNotice(problem); setDragOver(null); return; }
    const action = actionOf(block.move);
    if (!action) { setNotice('No move action is configured.'); return; }
    const dest = dropDirectory(state, target);
    const names = state.selection.length ? state.selection : [];
    if (!names.length) return;
    const params = paramsFor(action, null, {
      paths: names.length === 1 ? undefined : names.map(n => joinPath(state.path, n)).join('\n'), to: dest, dir: dest, overwrite: false,
      path: names.length === 1 ? joinPath(state.path, names[0]) : undefined,
    });
    if (ui.onActionWithRow) ui.onActionWithRow(action, target ? itemRow(target, state.path) : null, params); else ui.onAction(action, params);
    setDragOver(null);
    setTimeout(() => { void load(); }, 900);
  };

  const rowMenu = (item: FileItem) => {
    const entries: { label: string; icon: React.ReactNode; run: () => void }[] = [];
    const add = (id: string | undefined, label: string, icon: React.ReactNode, fn: (a: PublicActionLike) => void) => {
      const a = actionOf(id);
      if (a) entries.push({ label, icon, run: () => fn(a) });
    };
    if (item.kind === 'dir') entries.push({ label: 'Open', icon: <Folder className="size-3.5" aria-hidden />, run: () => openItem(item) });
    add(block.open, 'Open', <Eye className="size-3.5" aria-hidden />, a => run(a, item));
    if (block.previewStream) entries.push({ label: 'Preview', icon: <Eye className="size-3.5" aria-hidden />, run: () => { setSheet({ item, mode: 'preview' }); setSheetText(null); setSheetHash(null); } });
    add(block.preview, 'Preview', <Eye className="size-3.5" aria-hidden />, a => run(a, item));
    entries.push({ label: 'Details', icon: <Info className="size-3.5" aria-hidden />, run: () => { setSheet({ item, mode: 'details' }); setSheetText(null); setSheetHash(null); } });
    add(block.edit, 'Edit', <Pencil className="size-3.5" aria-hidden />, a => run(a, item));
    add(block.download, 'Download', <Download className="size-3.5" aria-hidden />, () => download(item));
    add(block.rename, 'Rename', <Pencil className="size-3.5" aria-hidden />, () => setPrompt({ kind: 'rename', item, value: item.name }));
    add(block.copy, 'Copy to…', <Copy className="size-3.5" aria-hidden />, () => setPrompt({ kind: 'copy', item, value: state.path }));
    add(block.move, 'Move to…', <ArrowRight className="size-3.5" aria-hidden />, () => setPrompt({ kind: 'move', item, value: state.path }));
    for (const id of block.actions ?? []) {
      const a = actionOf(id);
      if (!a) continue;
      if (id === 'chmod') entries.push({ label: a.label, icon: <MoreVertical className="size-3.5" aria-hidden />, run: () => setPrompt({ kind: 'chmod', item, value: item.mode ?? '644', recursive: false }) });
      else if (id === 'chown') entries.push({ label: a.label, icon: <MoreVertical className="size-3.5" aria-hidden />, run: () => setPrompt({ kind: 'chown', item, value: `${item.owner ?? ''}:${item.group ?? ''}`, recursive: false }) });
      else if (id === 'chgrp') entries.push({ label: a.label, icon: <MoreVertical className="size-3.5" aria-hidden />, run: () => setPrompt({ kind: 'chgrp', item, value: item.group ?? '', recursive: false }) });
      else entries.push({ label: a.label, icon: <MoreVertical className="size-3.5" aria-hidden />, run: () => run(a, item) });
    }
    add(block.delete, 'Delete', <Trash2 className="size-3.5 text-destructive" aria-hidden />, a => {
      const params = paramsFor(a, item, { paths: undefined, path: joinPath(state.path, item.name), name: item.name, recursive: false });
      if (ui.onActionWithRow) ui.onActionWithRow(a, itemRow(item, state.path), params); else ui.onAction(a, params);
      setTimeout(() => { void load(); }, 900);
    });
    return entries;
  };

  if (!ui.loadDataset || !serverId || !widgetType) {
    return <div className="p-2 text-xs text-muted-foreground">This browser needs a widget on a server.</div>;
  }

  const compact = size === 'sm';
  const showSidebar = !compact && !!roots.length && (fill ? true : size !== 'xs');
  const crumbs = breadcrumbs(state.path);
  const anyUpload = uploads.some(u => u.status === 'uploading' || u.status === 'queued');

  return (
    <div className="flex min-h-0 flex-1 flex-col gap-2" onKeyDown={onKeyDown} tabIndex={-1}>
      {/* Toolbar: navigation, path, sort/filter, hidden, look and the actions this person may use. */}
      <div className="flex shrink-0 flex-wrap items-center gap-1">
        <button type="button" className={iconButtonClass} title="Back" aria-label="Back" disabled={state.index <= 0} onClick={() => dispatch({ type: 'back' })}><ArrowLeft className="size-3.5" aria-hidden /></button>
        <button type="button" className={iconButtonClass} title="Forward" aria-label="Forward" disabled={state.index >= state.history.length - 1} onClick={() => dispatch({ type: 'forward' })}><ArrowRight className="size-3.5" aria-hidden /></button>
        <button type="button" className={iconButtonClass} title="Up one folder" aria-label="Up one folder" disabled={state.path === '/'} onClick={() => dispatch({ type: 'up' })}><ArrowUp className="size-3.5" aria-hidden /></button>
        <button type="button" className={iconButtonClass} title="Reload" aria-label="Reload" onClick={() => void load()} disabled={loading}><RefreshCw className={`size-3.5 ${loading ? 'animate-spin motion-reduce:animate-none' : ''}`} aria-hidden /></button>
        <div className="mx-1 flex min-w-0 flex-1 items-center gap-1 overflow-x-auto text-xs">
          {crumbs.map((c, i) => (
            <span key={c.path} className="flex shrink-0 items-center gap-1">
              {i > 0 && <span className="text-muted-foreground">/</span>}
              <button type="button" className="max-w-[12rem] truncate rounded px-1 py-0.5 hover:bg-muted" onClick={() => navigate(c.path)} title={c.path}>{c.name}</button>
            </span>
          ))}
          <input
            className={`${inputClass} w-40 shrink-0`}
            aria-label="Path"
            value={pathDraft}
            onChange={e => setPathDraft(e.target.value)}
            onKeyDown={e => { if (e.key === 'Enter') { e.preventDefault(); navigate(normalizePath(pathDraft)); } }}
          />
        </div>
        <button type="button" className={toolbarButtonClass('small', 'outline')} title="Copy the selection" disabled={!state.selection.length} onClick={() => dispatch({ type: 'setClipboard', names: state.selection, source: state.path, mode: 'copy' })}><Clipboard className="size-3.5" aria-hidden /> Copy</button>
        {block.upload && <button type="button" className={toolbarButtonClass('small', 'outline')} onClick={() => fileInput.current?.click()}><Upload className="size-3.5" aria-hidden /> Upload</button>}
        {block.newFolder && <button type="button" className={toolbarButtonClass('small', 'outline')} onClick={() => setPrompt({ kind: 'newFolder', value: 'New folder' })}><FolderPlus className="size-3.5" aria-hidden /> Folder</button>}
        {block.newFile && <button type="button" className={toolbarButtonClass('small', 'outline')} onClick={() => setPrompt({ kind: 'newFile', value: 'New file' })}><FilePlus className="size-3.5" aria-hidden /> File</button>}
        <button type="button" className={iconButtonClass} title="Select all" aria-label="Select all" onClick={() => dispatch({ type: 'selectAll', order })}><Check className="size-3.5" aria-hidden /></button>
        <button type="button" className={iconButtonClass} title={state.look === 'list' ? 'Grid' : 'List'} aria-label={state.look === 'list' ? 'Grid' : 'List'} onClick={() => dispatch({ type: 'look', look: state.look === 'list' ? 'grid' : 'list' })}>{state.look === 'list' ? <Grid2X2 className="size-3.5" aria-hidden /> : <List className="size-3.5" aria-hidden />}</button>
      </div>
      <div className="flex shrink-0 flex-wrap items-center gap-1 sm:flex-nowrap">
        <label className="flex shrink-0 items-center gap-1 text-xs"><input type="checkbox" checked={state.showHidden} onChange={() => dispatch({ type: 'toggleHidden' })} /> Hidden</label>
        <select className={`${inputClass} w-auto shrink-0`} value={state.sort} aria-label="Sort by" onChange={e => dispatch({ type: 'sort', sort: e.target.value as 'name' | 'size' | 'modified' | 'type' })}>
          <option value="name">Name</option><option value="size">Size</option><option value="modified">Modified</option><option value="type">Type</option>
        </select>
        <label className="flex shrink-0 items-center gap-1 text-xs"><input type="checkbox" checked={state.direction === 'desc'} onChange={() => dispatch({ type: 'sort', sort: state.sort })} /> Desc</label>
        <input className={`${inputClass} w-32 shrink-0 sm:w-44`} placeholder="Filter…" value={state.filter} onChange={e => dispatch({ type: 'filter', value: e.target.value })} aria-label="Filter by name" />
      </div>
      {elevated && <div role="status" className="shrink-0 rounded border border-amber-400 bg-amber-50 px-2 py-1 text-xs font-medium text-amber-900 dark:border-amber-700 dark:bg-amber-950/40 dark:text-amber-200">Elevated: actions run through the service account and ask for confirmation.</div>}
      {state.clipboard && (
        <div className="flex shrink-0 items-center gap-2 rounded border border-primary/30 bg-primary/10 px-2 py-1 text-xs text-primary">
          <Scissors className="size-3" aria-hidden /> {state.clipboard.mode === 'cut' ? 'Cut' : 'Copied'} {state.clipboard.names.length} item(s) from {state.clipboard.source}
          <button type="button" className="ml-auto rounded p-0.5 hover:bg-primary/20" aria-label="Clear clipboard" onClick={() => dispatch({ type: 'clearClipboard' })}><X className="size-3" aria-hidden /></button>
        </div>
      )}
      {notice && <div role="status" className="shrink-0 rounded border border-amber-300 bg-amber-50 px-2 py-1 text-xs text-amber-900 dark:border-amber-800 dark:bg-amber-950/40 dark:text-amber-200">{notice}<button type="button" className="ml-2 underline" onClick={() => setNotice(null)}>dismiss</button></div>}
      {error && <div role="alert" className="shrink-0 rounded border border-destructive/30 bg-destructive/10 px-2 py-1 text-xs text-destructive">{error}</div>}

      <div className="flex min-h-0 flex-1 gap-2">
        {showSidebar && (
          <aside className="hidden w-40 shrink-0 flex-col gap-1 overflow-y-auto border-r border-border pr-2 text-xs md:flex">
            <div className="px-1 font-medium text-muted-foreground">Places</div>
            {bookmarks.map(path => (
              <button key={path} type="button" className={`flex items-center gap-1 rounded px-1 py-0.5 text-left hover:bg-muted ${normalizePath(path) === state.path ? 'bg-muted font-medium' : ''}`} onClick={() => navigate(path)} title={path}>
                <Folder className="size-3.5 shrink-0" aria-hidden /><span className="truncate">{path}</span>
              </button>
            ))}
            {recent.length > 0 && <div className="mt-2 px-1 font-medium text-muted-foreground">Recent</div>}
            {recent.map(path => (
              <button key={`recent-${path}`} type="button" className={`flex items-center gap-1 rounded px-1 py-0.5 text-left hover:bg-muted ${normalizePath(path) === state.path ? 'bg-muted font-medium' : ''}`} onClick={() => navigate(path)} title={path}>
                <Folder className="size-3.5 shrink-0" aria-hidden /><span className="truncate">{path}</span>
              </button>
            ))}
            {roots.map(r => (
              <button key={r.path} type="button" className={`flex items-center gap-1 rounded px-1 py-0.5 text-left hover:bg-muted ${normalizePath(r.path) === state.path ? 'bg-muted font-medium' : ''}`}
                onClick={() => navigate(r.path)} title={r.path}>
                <Folder className="size-3.5 shrink-0" aria-hidden /><span className="truncate">{r.name}</span>
              </button>
            ))}
          </aside>
        )}
        <div
          ref={gridRef}
          role={state.look === 'grid' ? 'grid' : 'treegrid'}
          aria-label={block.label ?? 'Files'}
          aria-multiselectable
          className={`min-h-0 flex-1 overflow-auto rounded border border-border ${state.look === 'grid' ? 'grid grid-cols-2 gap-2 p-2 sm:grid-cols-3 md:grid-cols-4' : ''}`}
          onDragOver={e => { if (e.dataTransfer.types.includes('Files')) { e.preventDefault(); setDragOver('pane'); } }}
          onDragLeave={() => setDragOver(null)}
          onDrop={e => { if (e.dataTransfer.files?.length) { e.preventDefault(); setDragOver(null); addFiles(e.dataTransfer.files); } }}
        >
          {loading && !listing && <div className="flex items-center gap-2 p-3 text-xs text-muted-foreground"><Loader2 className="size-3.5 animate-spin motion-reduce:animate-none" aria-hidden /> Loading…</div>}
          {!loading && !shown.length && !error && <div className="p-3 text-xs text-muted-foreground">This folder is empty.</div>}
          {shown.map(item => {
            const Icon = KIND_ICON[item.kind] ?? File;
            const isSel = state.selection.includes(item.name);
            const badges = (
              <>
                {item.mount && <span className="rounded bg-muted px-1 text-[10px] text-muted-foreground">mount</span>}
                {item.kind === 'link' && item.broken && <span className="rounded bg-destructive/10 px-1 text-[10px] text-destructive">broken</span>}
                {item.invalid && <span className="rounded bg-destructive/10 px-1 text-[10px] text-destructive" title="This name is not valid UTF-8. The exact bytes are in name_b64; rename it on the host before using it here.">invalid UTF-8</span>}
                {item.kind !== 'dir' && item.kind !== 'file' && <span className="rounded bg-muted px-1 text-[10px] text-muted-foreground">{KIND_LABEL[item.kind] ?? item.kind}</span>}
              </>
            );
            return (
              <div
                key={item.name}
                data-name={item.name}
                role="row"
                aria-selected={isSel}
                tabIndex={isSel || (!state.selection.length && item === shown[0]) ? 0 : -1}
                draggable
                onDragStart={e => {
                  if (!state.selection.includes(item.name)) dispatch({ type: 'click', name: item.name, order });
                  e.dataTransfer.setData('application/x-bosun-files', item.name);
                  e.dataTransfer.effectAllowed = 'move';
                }}
                onDragOver={e => { if (item.kind === 'dir') { e.preventDefault(); setDragOver(item.name); } }}
                onDragLeave={() => setDragOver(null)}
                onDrop={e => { if (item.kind === 'dir') { e.preventDefault(); e.stopPropagation(); onDropRows(item); } }}
                onContextMenu={e => { e.preventDefault(); dispatch({ type: 'click', name: item.name, order }); setMenu({ x: e.clientX, y: e.clientY, item }); }}
                onClick={e => dispatch({ type: 'click', name: item.name, order, shift: e.shiftKey, meta: e.ctrlKey || e.metaKey })}
                onDoubleClick={() => openItem(item)}
                className={
                  state.look === 'grid'
                    ? `flex cursor-default select-none flex-col items-center gap-1 rounded p-2 text-center outline-none focus-visible:ring-2 focus-visible:ring-primary ${isSel ? 'bg-primary/10 ring-1 ring-primary/40' : 'hover:bg-muted'} ${dragOver === item.name ? 'ring-2 ring-primary' : ''}`
                    : `flex cursor-default select-none items-center gap-2 rounded px-2 py-1 text-xs outline-none focus-visible:ring-2 focus-visible:ring-primary ${isSel ? 'bg-primary/10 ring-1 ring-primary/40' : 'hover:bg-muted'} ${dragOver === item.name ? 'ring-2 ring-primary' : ''}`
                }
              >
                <Icon className={`size-4 shrink-0 ${item.kind === 'dir' ? 'text-primary' : 'text-muted-foreground'}`} aria-hidden />
                <span className="min-w-0 flex-1 truncate" title={item.target ? `${item.name} → ${item.target}` : item.name}>{item.name}</span>
                {state.look === 'list' ? (
                  <>
                    <span className="hidden w-20 shrink-0 items-center gap-1 overflow-hidden sm:flex">{badges}</span>
                    <span className="w-20 shrink-0 text-right tabular-nums text-muted-foreground">{item.kind === 'dir' ? '' : bytes(item.size)}</span>
                    <span className="hidden w-36 shrink-0 truncate text-muted-foreground sm:block">{when(item.modified)}</span>
                    <span className="hidden w-24 shrink-0 truncate text-muted-foreground md:block">{item.mode ?? ''}</span>
                  </>
                ) : badges}
              </div>
            );
          })}
          {listing?.truncated && <div className="col-span-full p-2 text-xs text-amber-700 dark:text-amber-300">This folder has more entries than one listing shows; narrow it with the filter.</div>}
        </div>
      </div>

      {/* Footer: selection count and free space. */}
      <div className="flex shrink-0 flex-wrap items-center gap-2 text-[11px] text-muted-foreground">
        <span>{state.selection.length ? `${state.selection.length} selected` : `${shown.length} item${shown.length === 1 ? '' : 's'}`}</span>
        {listing?.free !== undefined && listing.total !== undefined && <span>· {bytes(listing.free)} free of {bytes(listing.total)}</span>}
        {single && <span className="truncate">· {single.kind === 'dir' ? 'folder' : bytes(single.size)}{single.owner ? ` · ${single.owner}` : ''}</span>}
        {anyUpload && <span className="flex items-center gap-1"><Loader2 className="size-3 animate-spin motion-reduce:animate-none" aria-hidden /> uploading</span>}
      </div>

      {uploads.length > 0 && (
        <div className="shrink-0 space-y-1 rounded border border-border p-2 text-xs">
          {uploads.slice(-6).map(t => (
            <div key={t.id} className="flex items-center gap-2">
              <span className="min-w-0 flex-1 truncate">{t.name}</span>
              {t.status === 'error' && <span className="truncate text-destructive" title={t.error}>{t.error}</span>}
              {t.conflict && <><button type="button" className={buttonClass} onClick={() => putFile({ ...t, conflict: false }, true)}>Overwrite</button><button type="button" className={buttonClass} onClick={() => putFile({ ...t, conflict: false }, false, 'skip')}>Skip</button><button type="button" className={buttonClass} onClick={() => putFile({ ...t, conflict: false }, false, 'keepboth')}>Keep both</button></>}
              {t.status === 'uploading' && <span className="w-16 text-right">{t.size ? Math.round((t.loaded / t.size) * 100) : 0}%</span>}
              {t.status === 'done' && <Check className="size-3 text-success" aria-hidden />}
              {(t.status === 'uploading' || t.status === 'queued') && <button type="button" className={iconButtonClass} aria-label={`Cancel ${t.name}`} onClick={() => { t.xhr?.abort(); }}><X className="size-3" aria-hidden /></button>}
              {(t.status === 'error' || t.status === 'cancelled' || t.status === 'done') && <button type="button" className={iconButtonClass} aria-label={`Dismiss ${t.name}`} onClick={() => setUploads(prev => prev.filter(x => x.id !== t.id))}><X className="size-3" aria-hidden /></button>}
            </div>
          ))}
        </div>
      )}

      <input ref={fileInput} type="file" multiple className="hidden" onChange={e => { if (e.target.files?.length) addFiles(e.target.files); e.target.value = ''; }} />

      {sheet && (
        <div className="fixed inset-0 z-40 flex justify-end bg-black/20" onClick={() => setSheet(null)}>
          <aside className="flex h-full w-full max-w-xl flex-col gap-2 overflow-y-auto border-l border-border bg-card p-4 shadow-xl" onClick={e => e.stopPropagation()}>
            <div className="flex items-center gap-2">
              <h3 className="min-w-0 flex-1 truncate text-sm font-semibold">{sheet.item.name}</h3>
              <button type="button" className={iconButtonClass} aria-label="Close preview" onClick={() => setSheet(null)}><X className="size-4" aria-hidden /></button>
            </div>
            <div className="flex flex-wrap gap-1 text-xs">
              <button type="button" className={buttonClass} onClick={() => setSheet({ ...sheet, mode: 'preview' })}>Preview</button>
              <button type="button" className={buttonClass} onClick={() => setSheet({ ...sheet, mode: 'details' })}>Details</button>
              <button type="button" className={buttonClass} onClick={() => void navigator.clipboard?.writeText(joinPath(state.path, sheet.item.name))}>Copy path</button>
              {block.terminal && <button type="button" className={buttonClass} onClick={() => { const a = actionOf(block.terminal); if (a) run(a, sheet.item); }}>Open terminal here</button>}
            </div>
            {sheet.mode === 'preview' ? (
              <div className="min-h-0 flex-1 overflow-auto rounded border border-border p-2">
                {!previewAction && <p className="text-xs text-muted-foreground">No preview action is configured.</p>}
                {previewAction && isImage && previewUrl && <img src={previewUrl} alt={sheet.item.name} className="max-h-[70vh] max-w-full object-contain" />}
                {previewAction && isPdf && previewUrl && <iframe src={previewUrl} title={sheet.item.name} className="h-[70vh] w-full" sandbox="" />}
                {previewAction && isArchive && archiveItems && <ul className="space-y-0.5 text-xs">{archiveItems.map(x => <li key={x.name} className="flex gap-2"><span className="min-w-0 flex-1 truncate">{x.name}</span><span className="text-muted-foreground">{bytes(x.size)}</span></li>)}</ul>}
                {previewAction && !isImage && !isPdf && !isArchive && (sheetBusy ? <p className="text-xs text-muted-foreground">Loading…</p> : <pre className="whitespace-pre-wrap break-words text-xs">{sheetText ?? ''}</pre>)}
              </div>
            ) : (
              <dl className="grid grid-cols-[8rem_1fr] gap-1 text-xs">
                <dt className="text-muted-foreground">Path</dt><dd className="break-all">{joinPath(state.path, sheet.item.name)}</dd>
                <dt className="text-muted-foreground">Kind</dt><dd>{sheet.item.kind}</dd>
                <dt className="text-muted-foreground">Size</dt><dd>{bytes(sheet.item.size)}</dd>
                <dt className="text-muted-foreground">Changed</dt><dd>{when(sheet.item.modified)}</dd>
                <dt className="text-muted-foreground">Mode</dt><dd>{sheet.item.mode ?? ''}</dd>
                <dt className="text-muted-foreground">Owner</dt><dd>{sheet.item.owner ?? ''}{sheet.item.group ? `:${sheet.item.group}` : ''}</dd>
                {sheet.item.target && <><dt className="text-muted-foreground">Link target</dt><dd className="break-all">{sheet.item.target}</dd></>}
                <dt className="text-muted-foreground">MIME</dt><dd>{mimeGuess(sheet.item.name)}</dd>
                <dt className="text-muted-foreground">SHA-256</dt><dd className="break-all">{sheetHash ?? <button type="button" className="underline" onClick={() => { setSheetBusy(true); void ui.loadDataset?.('read', { ...argsFor(), path: joinPath(state.path, sheet.item.name), maxKb: String(configured('maxEditKb') ?? 256) }).then(r => { if (r.ok) setSheetHash(String((r.data as { sha256?: string })?.sha256 ?? '')); }).finally(() => setSheetBusy(false)); }}>Compute</button>}</dd>
              </dl>
            )}
          </aside>
        </div>
      )}

      {menu && (
        <div role="menu" className="fixed z-50 min-w-[10rem] rounded-md border border-border bg-card p-1 text-xs shadow-lg" style={{ left: menu.x, top: menu.y }} onClick={e => e.stopPropagation()}>
          {rowMenu(menu.item).map((entry, i) => (
            <button key={i} type="button" role="menuitem" className="flex w-full items-center gap-2 rounded px-2 py-1 text-left hover:bg-muted" onClick={() => { entry.run(); setMenu(null); }}>
              {entry.icon}{entry.label}
            </button>
          ))}
        </div>
      )}

      {prompt && (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/30 p-4" onClick={() => setPrompt(null)}>
          <div className="w-full max-w-sm rounded-lg border border-border bg-card p-4 shadow-xl" onClick={e => e.stopPropagation()}>
            <h3 className="text-sm font-semibold">
              {prompt.kind === 'rename' ? 'Rename' : prompt.kind === 'copy' ? 'Copy to' : prompt.kind === 'move' ? 'Move to' : prompt.kind === 'newFolder' ? 'New folder' : prompt.kind === 'chmod' ? 'Permissions' : prompt.kind === 'chown' ? 'Owner and group' : prompt.kind === 'chgrp' ? 'Group' : 'New file'}
            </h3>
            <p className="mt-1 text-xs text-muted-foreground">
              {prompt.kind === 'rename' ? `A new name for ${prompt.item?.name ?? ''}.` : prompt.kind === 'copy' || prompt.kind === 'move' ? 'The destination folder.' : prompt.kind === 'chmod' ? 'Octal mode (for example 644 or 0755).' : prompt.kind === 'chown' ? 'owner:group' : prompt.kind === 'chgrp' ? 'group name' : `In ${state.path}.`}
            </p>
            <input autoFocus className={`${inputClass} mt-2 w-full`} value={prompt.value} onChange={e => setPrompt({ ...prompt, value: e.target.value })}
              onKeyDown={e => { if (e.key === 'Enter') { e.preventDefault(); submitPrompt(); } if (e.key === 'Escape') setPrompt(null); }} />
            {(prompt.kind === 'chmod' || prompt.kind === 'chown' || prompt.kind === 'chgrp') && <label className="mt-2 flex items-center gap-2 text-xs"><input type="checkbox" checked={prompt.recursive === true} onChange={e => setPrompt({ ...prompt, recursive: e.target.checked })} /> Apply to everything inside (recursive)</label>}
            <div className="mt-3 flex justify-end gap-2">
              <button type="button" className={buttonClass} onClick={() => setPrompt(null)}>Cancel</button>
              <button type="button" className={buttonClass} onClick={submitPrompt}>OK</button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
