'use client';

import { useCallback, useEffect, useId, useLayoutEffect, useMemo, useReducer, useRef, useState, type KeyboardEvent as ReactKeyboardEvent } from 'react';
import { usePathname, useRouter, useSearchParams } from 'next/navigation';
import {
  Archive, ArrowLeft, ArrowRight, ArrowUp, Check, Clipboard, Copy, Disc3, Download, Eye, File, FilePlus, Folder, HardDrive,
  Info, FolderPlus, Grid2X2, Link2, List, Loader2, MemoryStick, MoreVertical, Network, Pencil, RefreshCw, Scissors, Search,
  Settings, Trash2, Unplug, Upload, Usb, X,
} from 'lucide-react';
import type { Block } from '@/lib/widgets/runtime/spec-v2';
import { actionUnavailable, type ViewContext } from '@/lib/widgets/runtime/layout';
import type { PublicActionLike } from '@/lib/widgets/runtime/layout';
import {
  archiveFormatAvailable, archiveFormatForName, archiveFormatOptions, attributeBadges, attributesText, availableFileActions, baseName, breadcrumbs, conflictingNames, createFilesState, defaultArchiveFormat, deleteConfirmation, driveKindLabel, dropDirectory, dropProblem, DRIVES_PATH, filesActionParams, filesReducer, formatBytes as bytes, gridIndex, isArchiveName, isDrivesPath, isFolderRoot, isTypingTarget, jobResultSummary, jobSuccessMessage, joinPath, linkBadge, listingSpace, nameProblem, normalizePath, oversizeNotice, oversizeRowMessage, parentPath, parentPathInRoots, pathFromSearch, pathProblem, pdfFrameLooksBlank, pdfPreviewStart, resolveLinkTarget, rootUsage, sensitivePath, WINDOWS_STYLE, shouldCloseOnKey, shouldReclaimFocus, splitUploadsBySize, uploadFailureMessage, type FileActionChoice, type FileRoot, type GridMoveKey, type PathStyle, type PdfPreviewMode,
  searchFilterArgs, selectedItems, setPathInSearch, visibleItems, unraidPathKind, type AclResult, type ArchiveFormat, type FilesCapabilities, type FileItem, type FileListing, type FileReadResult, type FileSort,
} from '@/lib/widgets/runtime/files';
import { humanJobMessage, stripErrorMarkers } from '@/lib/widgets/runtime/job-message';
import { serviceAccountHint, withServiceAccountHint } from '@/lib/widgets/runtime/service-hint';
import { claimActiveFilesBlock, isActiveFilesBlock, releaseFilesBlock } from '@/lib/widgets/runtime/files-active-block';
import { nextFocusIndex } from '@/lib/widgets/runtime/focus-cycle';
import { BOOT_BANNER } from '@/lib/widgets/runtime/boot-access';
import { useWidgetSize } from '@/components/dashboard/widget-size';
import { FilesContextMenu } from './FilesContextMenu';
import { PdfPreviewFallback, PdfPreviewHint } from './PdfPreviewHint';
import { FilesPortal } from './FilesPortal';
import { FilesToolbarMenu } from './FilesToolbarMenu';
import { FilesTransferDialog } from './FilesTransferDialog';
import { FilesTransferPanel, useTransferJobs } from './FilesTransferPanel';
import { FilesAclDialog } from './FilesAclDialog';
import { apiAction } from '@/components/widgets/shared/ConfirmActionDialog';
import { useAuth } from '@/hooks/useAuth';
import { FILES_PERMISSIONS, FILES_WIDGET_TYPE } from '@/lib/transfer/files-package';
import {
  transferDestinations, transferSelectionProblem,
  type TransferDestination, type WidgetInstanceLike,
} from '@/lib/widgets/runtime/transfer-view';
import { fetchWithAuth } from '@/lib/api/fetchWithAuth';
import { readJson } from '@/lib/api/readJson';
import { useWidgetFill } from './fill';
import type { LayoutUi } from './LayoutView';
import { buttonClass, iconButtonClass, inputClass, toolbarButtonClass } from './styles';

type FilesBlockSpec = Extract<Block, { type: 'files' }>;

interface UploadTask { id: string; name: string; size: number; loaded: number; status: 'queued' | 'uploading' | 'done' | 'error' | 'cancelled'; error?: string; conflict?: boolean; file?: File; xhr?: XMLHttpRequest }

const KIND_ICON = { dir: Folder, file: File, link: File, other: File } as const;
const KIND_LABEL: Record<string, string> = { dir: 'folder', file: 'file', link: 'link', other: 'other' };
const DRIVE_ICON = { fixed: HardDrive, removable: Usb, network: Network, cdrom: Disc3, ram: MemoryStick, unknown: HardDrive } as const;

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

function itemRow(item: FileItem, path: string, style: PathStyle): Record<string, unknown> {
  const full = joinPath(path, item.name, style);
  return { ...item, path: full, fullPath: full };
}

/** The target a usable directory link opens, or null for a link to a file (which opens like a file). */
function linkedFolder(item: FileItem, dir: string, style: PathStyle): string | null {
  if (style !== WINDOWS_STYLE || !item.link || !item.target) return null;
  if (item.link !== 'junction' && item.link !== 'mount') return null;
  return resolveLinkTarget(dir, item.target, style);
}

function focusableIn(dialog: HTMLElement): HTMLElement[] {
  return Array.from(dialog.querySelectorAll<HTMLElement>(
    'a[href], button, input, select, textarea, [tabindex]:not([tabindex="-1"])',
  )).filter(el => !el.hasAttribute('disabled') && el.getClientRects().length > 0);
}

/**
 * A `files` block: a generic folder browser over a dataset that lists one directory. Core owns navigation, selection,
 * clipboard, drag and drop, sorting and filtering; every row and toolbar action is one of the widget's own actions.
 * Nothing here is file-specific beyond the item shape (`name`, `kind`, `size`, ...), so another package can browse a
 * tree of containers or buckets with the same block.
 */
export function FilesBlock({ block, ctx, ui }: { block: FilesBlockSpec; ctx: ViewContext; ui: LayoutUi }) {
  const blockId = useId();
  const promptTitleId = `${blockId}-prompt-title`;
  const serverId = ui.serverId ?? '';
  const widgetType = ui.widgetType ?? '';
  const fill = useWidgetFill();
  const { user } = useAuth();
  const { size } = useWidgetSize();
  const router = useRouter();
  const pathname = usePathname();
  const search = useSearchParams();
  const settings = block.settings ?? {};
  const config = useMemo(() => ctx.config ?? {}, [ctx.config]);
  // The view context already knows the host's transport family (level 33). Until the capabilities dataset answers,
  // that is what the first render uses; `capabilities.pathStyle` is the switch once it arrives.
  const platformStyle: PathStyle = ctx.platform?.family === 'powershell' ? 'windows' : 'posix';
  const startPathFor = (style: PathStyle): string =>
    (ui.page ? pathFromSearch(search.toString(), style) : null) ?? block.startPath ?? (style === WINDOWS_STYLE ? DRIVES_PATH : '/');
  const startPath = startPathFor(platformStyle);
  const configured = (key: string | undefined): unknown => (key ? config[key] : undefined);
  const showHiddenDefault = String(configured(settings.showHidden) ?? '') === 'true';
  const sortValue = String(configured(settings.sort) ?? '');
  const sortDefault: FileSort = sortValue === 'size' || sortValue === 'modified' || sortValue === 'type' ? sortValue : 'name';
  const lookDefault: 'grid' | 'list' = String(configured(settings.look) ?? '') === 'grid' ? 'grid' : 'list';
  const bookmarks = String(configured(settings.bookmarks) ?? '').split(',').map(x => x.trim()).filter(Boolean).slice(0, 12);

  const [state, dispatch] = useReducer(filesReducer, undefined, () => createFilesState({
    path: startPath, style: platformStyle, showHidden: showHiddenDefault, sort: sortDefault, look: lookDefault,
  }));
  const [listing, setListing] = useState<FileListing | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [roots, setRoots] = useState<FileRoot[]>([]);
  // A configured capabilities dataset is the authority on the path style, so wait for it before the first listing.
  const [capabilitiesLoaded, setCapabilitiesLoaded] = useState(!block.capabilities);
  const [recent, setRecent] = useState<string[]>([]);
  const [notice, setNoticeState] = useState<string | null>(null);
  const [noticeDetail, setNoticeDetail] = useState<string | null>(null);
  const [noticeAuto, setNoticeAuto] = useState(true);
  const [menu, setMenu] = useState<{ x: number; y: number; item?: FileItem } | null>(null);
  const [prompt, setPrompt] = useState<{
    kind: 'rename' | 'copy' | 'move' | 'newFolder' | 'newFile' | 'chmod' | 'chown' | 'chgrp' | 'archive';
    item?: FileItem;
    items?: FileItem[];
    action?: PublicActionLike;
    value: string;
    format?: ArchiveFormat;
    recursive?: boolean;
  } | null>(null);
  const [uploads, setUploads] = useState<UploadTask[]>([]);
  const [transferApi, setTransferApi] = useState<'unknown' | 'on' | 'off'>('unknown');
  const [transferTargets, setTransferTargets] = useState<TransferDestination[]>([]);
  const [transferRequest, setTransferRequest] = useState<{ mode: 'copy' | 'move'; items: FileItem[] } | null>(null);
  const [dragOver, setDragOver] = useState<string | null>(null);
  const fileInput = useRef<HTMLInputElement | null>(null);
  const gridRef = useRef<HTMLDivElement | null>(null);
  const rootRef = useRef<HTMLDivElement | null>(null);
  const pdfFrameRef = useRef<HTMLIFrameElement | null>(null);
  const previewCloseRef = useRef<HTMLButtonElement | null>(null);
  const pdfFrameKeyCleanup = useRef<(() => void) | null>(null);
  const pdfFrameInteracted = useRef(false);
  const pdfCheckTimers = useRef<ReturnType<typeof setTimeout>[]>([]);
  const pdfOpenedAt = useRef(0);
  const returnFocus = useRef<HTMLElement | null>(null);
  const promptRef = useRef<HTMLDivElement | null>(null);
  const lastPath = useRef(state.path);
  const promptWasOpen = useRef(false);

  useEffect(() => {
    const onFocusIn = (event: FocusEvent) => {
      const target = event.target as HTMLElement | null;
      if (!target || !rootRef.current?.contains(target) || target.closest('[role="dialog"]')) return;
      returnFocus.current = target;
    };
    document.addEventListener('focusin', onFocusIn, true);
    return () => document.removeEventListener('focusin', onFocusIn, true);
  }, []);

  useEffect(() => {
    if (state.selection.length) claimActiveFilesBlock(blockId);
    else releaseFilesBlock(blockId);
  }, [blockId, state.selection.length]);

  useEffect(() => () => releaseFilesBlock(blockId), [blockId]);

  useEffect(() => {
    if (prompt) { promptWasOpen.current = true; return; }
    if (!promptWasOpen.current) return;
    promptWasOpen.current = false;
    const target = returnFocus.current;
    if (target?.isConnected) requestAnimationFrame(() => target.focus());
    else gridRef.current?.focus();
  }, [prompt]);

  useEffect(() => {
    if (!prompt) return;
    const onFocusIn = (event: FocusEvent) => {
      const dialog = promptRef.current;
      const target = event.target as Node | null;
      if (!dialog || (target && dialog.contains(target))) return;
      (focusableIn(dialog)[0] ?? dialog).focus();
    };
    document.addEventListener('focusin', onFocusIn, true);
    return () => document.removeEventListener('focusin', onFocusIn, true);
  }, [prompt]);

  const [pathDraft, setPathDraft] = useState(startPath);
  const [sheet, setSheet] = useState<{ item: FileItem; mode: 'preview' | 'details' } | null>(null);
  const [sheetText, setSheetText] = useState<string | null>(null);
  const [sheetHash, setSheetHash] = useState<string | null>(null);
  const [sheetBusy, setSheetBusy] = useState(false);
  const [archiveItems, setArchiveItems] = useState<{ name: string; size?: number; kind?: string }[] | null>(null);
  const [acl, setAcl] = useState<AclResult | null>(null);
  const [aclError, setAclError] = useState<string | null>(null);
  const [aclBusy, setAclBusy] = useState(false);
  const [aclDialog, setAclDialog] = useState<{ item: FileItem } | null>(null);
  const [searchOpen, setSearchOpen] = useState(false);
  const [searchQuery, setSearchQuery] = useState('');
  const [searchKind, setSearchKind] = useState<'any' | 'file' | 'dir' | 'link'>('any');
  const [searchMinKb, setSearchMinKb] = useState('');
  const [searchMaxKb, setSearchMaxKb] = useState('');
  const [searchDays, setSearchDays] = useState('');
  const [searchResults, setSearchResults] = useState<FileItem[] | null>(null);
  const [searchBusy, setSearchBusy] = useState(false);
  const [searchError, setSearchError] = useState<string | null>(null);
  const [sizeSheet, setSizeSheet] = useState<{ path: string; items: FileItem[] } | null>(null);
  const [pdfError, setPdfError] = useState(false);
  const [pdfMode, setPdfMode] = useState<PdfPreviewMode>('fallback');
  const [pdfBlobUrl, setPdfBlobUrl] = useState<string | null>(null);
  const [pdfLoaded, setPdfLoaded] = useState(false);
  const [previewError, setPreviewError] = useState<string | null>(null);
  const [pasteConflict, setPasteConflict] = useState<{ action: PublicActionLike; clip: { names: string[]; source: string; mode: 'copy' | 'cut' }; dest: string; conflicts: string[] } | null>(null);
  const [toolbarMenu, setToolbarMenu] = useState<{ x: number; y: number } | null>(null);
  const [pendingSelect, setPendingSelect] = useState<{ path: string; name: string } | null>(null);
  const [jobWatch, setJobWatch] = useState<{ actionId: string; label: string; startedAt: number; previousId: string | null; success: string } | null>(null);
  const [capabilities, setCapabilities] = useState<FilesCapabilities | null>(null);
  // The capabilities dataset decides the path style when it is configured; a missing `pathStyle` means POSIX.
  const pathStyle: PathStyle = capabilities ? (capabilities.pathStyle === WINDOWS_STYLE ? 'windows' : 'posix') : platformStyle;
  const windows = pathStyle === WINDOWS_STYLE;
  // Action availability is tested against the platform, even when only the capabilities dataset names it.
  const viewCtx = useMemo<ViewContext>(() => (windows
    ? { ...ctx, platform: ctx.platform ?? { id: capabilities?.platform ?? 'windows', family: 'powershell' } }
    : ctx), [ctx, windows, capabilities?.platform]);
  const drivesView = windows && isDrivesPath(state.path);

  const setNotice = useCallback((text: string | null, detail: string | null = null, auto = true) => {
    setNoticeState(text);
    setNoticeDetail(text ? detail : null);
    setNoticeAuto(auto);
  }, []);
  useEffect(() => {
    if (!notice || !noticeAuto) return;
    const timer = setTimeout(() => { setNoticeState(null); setNoticeDetail(null); }, 6000);
    return () => clearTimeout(timer);
  }, [notice, noticeAuto]);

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
  const shown = useMemo(() => visibleItems(items, state, pathStyle), [items, state, pathStyle]);
  const order = useMemo(() => shown.map(i => i.name), [shown]);
  const selected = useMemo(() => selectedItems(items, state.selection), [items, state.selection]);
  const single = selected.length === 1 ? selected[0] : null;
  // Unraid's /mnt layout is a POSIX host's; a Windows host never sees those notices or the flash-drive place.
  const unraidKind = useMemo(
    () => (!windows && capabilities?.unraid ? unraidPathKind(state.path) : 'other'),
    [capabilities?.unraid, state.path, windows],
  );

  const serviceAccount = String(config.account ?? '') === 'service';
  // A service variant is usable only when the caller may run one; its own permission is the elevated grant.
  const serviceMappings = Object.keys(block.elevated ?? {});
  const serviceVariantsAllowed = serviceMappings.some(id => {
    const action = ui.actions.get(block.elevated![id]);
    return !!action && ui.allowed(action);
  });
  const serviceAllowed = serviceAccount && (serviceMappings.length === 0 || serviceVariantsAllowed);
  const elevated = serviceAccount && serviceAllowed;
  const serviceHint = useCallback(
    (message: string) => serviceAccountHint(config.account, serviceVariantsAllowed, message),
    [config.account, serviceVariantsAllowed],
  );
  // The flash drive is offered only when the widget setting is on and the caller holds the boot permission; the
  // server checks it again, and the boot datasets also need the ordinary listing/reading permission.
  const boot = block.boot;
  const bootMode = useMemo(() => {
    if (!boot || !capabilities?.unraid || windows) return false;
    if (String(configured(boot.setting ?? 'bootAccess') ?? '') !== 'true') return false;
    const preview = boot.preview ? ui.actions.get(boot.preview) : undefined;
    return !!preview && ui.allowed(preview);
  }, [boot, capabilities?.unraid, config, ui, windows]);
  const bootPath = bootMode && (state.path === '/boot' || state.path.startsWith('/boot/'));
  // Cross-server transfers need the source read permission, the destination's write permission and, for a move, the
  // source delete permission. The API checks all three again; this only decides whether to offer the entries.
  const mayOnServer = useCallback((permission: string, id: string): boolean => {
    if (!user) return false;
    if (user.role === 'admin') return true;
    const where = user.permissions?.[permission];
    if (!where) return false;
    return where === '*' || where.includes(id);
  }, [user]);
  const transferCandidate = !!serverId && !bootPath && !drivesView && mayOnServer(FILES_PERMISSIONS.read, serverId);
  useEffect(() => {
    if (!transferCandidate) {
      setTransferApi('off');
      setTransferTargets([]);
      return;
    }
    let live = true;
    void (async () => {
      try {
        // The list route answers whether the transfer API is deployed at all; a missing route hides the entries.
        const res = await fetchWithAuth('/api/transfers?limit=1');
        if (live) setTransferApi(res.ok ? 'on' : 'off');
      } catch {
        if (live) setTransferApi('off');
      }
    })();
    return () => { live = false; };
  }, [transferCandidate]);
  useEffect(() => {
    if (transferApi !== 'on' || !serverId) return;
    let live = true;
    void (async () => {
      try {
        const res = await fetchWithAuth(`/api/widgets/instances?type=${encodeURIComponent(widgetType || FILES_WIDGET_TYPE)}`);
        const json = await readJson<{ data?: { instances?: WidgetInstanceLike[] } }>(res);
        if (!live || !res.ok || !json.data) return;
        setTransferTargets(transferDestinations(json.data.instances ?? [], {
          sourceServerId: serverId,
          canWrite: id => mayOnServer(FILES_PERMISSIONS.write, id),
        }));
      } catch { /* no destination means the entries stay hidden */ }
    })();
    return () => { live = false; };
  }, [transferApi, serverId, widgetType, mayOnServer]);
  const transferCopyAvailable = transferApi === 'on' && transferTargets.length > 0;
  const transferMoveAvailable = transferApi === 'on' && transferTargets.length > 0 && mayOnServer(FILES_PERMISSIONS.delete, serverId);
  const transferSelectionNote = useMemo(() => transferSelectionProblem(selected), [selected]);
  const transferServerName = useCallback((id: string): string => {
    if (id === serverId) return typeof ctx.server?.name === 'string' && ctx.server.name ? ctx.server.name : 'this server';
    return transferTargets.find(target => target.serverId === id)?.name ?? `Server ${id.slice(0, 8)}`;
  }, [serverId, ctx.server, transferTargets]);
  const openServerTransfer = (mode: 'copy' | 'move', targets: FileItem[]) => {
    const problem = transferSelectionProblem(targets);
    if (problem) { setNotice(problem); return; }
    setTransferRequest({ mode, items: targets });
  };
  const actionOf = useCallback((id: string | undefined): PublicActionLike | undefined => {
    if (!id) return undefined;
    if (bootPath && boot) {
      if (id === block.open || id === block.preview) return boot.preview ? ui.actions.get(boot.preview) : undefined;
      if (id === block.download) return boot.download ? ui.actions.get(boot.download) : undefined;
    }
    const ref = elevated ? block.elevated?.[id] : undefined;
    return (ref ? ui.actions.get(ref) : undefined) ?? ui.actions.get(id);
  }, [ui.actions, elevated, block.elevated, boot, bootPath, block.open, block.preview, block.download]);
  const archiveAction = (block.actions ?? []).map(id => actionOf(id)).find(a => a && /archive.*create/i.test(a.id)) ?? actionOf('archive_create');

  /** The parameters an action declares, filled from the browser's conventions (path, name, paths, to, dir). */
  const paramsFor = useCallback((action: PublicActionLike, target?: FileItem | null, extra: Record<string, unknown> = {}): Record<string, unknown> =>
    filesActionParams(action, { path: state.path, selected, target, extra, argMap, config, style: state.style }),
  [selected, state.path, state.style, argMap, config]);

  const loadDataset = ui.loadDataset;
  const loadSeq = useRef(0);
  const fetchListing = useCallback(async (path: string, fresh = false): Promise<FileListing | null> => {
    if (!loadDataset || !serverId || !widgetType) return null;
    const dataset = bootPath && boot?.list ? boot.list : block.dataset;
    try {
      const r = await loadDataset(dataset, { ...argsFor(), [pathParam]: path }, fresh ? { fresh: true } : undefined);
      if (!r.ok) return null;
      const data = r.data as FileListing | null;
      return data && Array.isArray(data.items) ? data : null;
    } catch { return null; }
  }, [loadDataset, serverId, widgetType, block.dataset, bootPath, boot, pathParam, argsFor]);

  const load = useCallback(async (fresh = false) => {
    if (!loadDataset || !serverId || !widgetType) return null;
    // The drives level is not a folder: the roots dataset draws it, and there is nothing to list.
    if (state.style === WINDOWS_STYLE && isDrivesPath(state.path)) {
      setListing(null);
      setError(null);
      setLoading(false);
      return null;
    }
    const seq = ++loadSeq.current;
    setLoading(true);
    const data = await fetchListing(state.path, fresh);
    if (seq !== loadSeq.current) return null;
    if (!data) {
      setError('The listing dataset did not answer a list of items.');
      setListing(previous => previous?.path === state.path ? previous : null);
      setLoading(false);
      return null;
    }
    setError(data.error ?? null);
    setListing(data);
    // An action may have deleted or moved selected rows while the new listing was loading; do not leave a stale count.
    dispatch({ type: 'reconcileSelection', names: data.items.map(item => item.name) });
    setLoading(false);
    return data;
  }, [loadDataset, serverId, widgetType, fetchListing, state.path, state.style]);

  // An action or job has changed the folder: do not let a cached dataset answer this one look.
  const refreshListing = useCallback(() => { void load(true); }, [load]);

  // A transfer outlives this page: the panel polls the small status document, and a finished job refreshes the listing
  // it changed. The hook is called even when transfers are off so the hook order never changes.
  const transfers = useTransferJobs({
    serverId,
    enabled: transferApi === 'on' && !!serverId,
    onFinished: () => { void load(true); },
  });

  const run = useCallback((action: PublicActionLike, target?: FileItem | null, extra: Record<string, unknown> = {}) => {
    if (target && !items.some(i => i.name === target.name)) { setNotice('That item is no longer in this folder.'); return; }
    // A bulk action with a `paths` list must not also send the current folder as `path`; the script would act on it.
    const actionExtra = !target && selected.length > 1 && action.params?.paths && !('path' in extra)
      ? { ...extra, path: undefined }
      : extra;
    const params = paramsFor(action, target, actionExtra);
    const isDelete = !!block.delete && (action.id === block.delete || action.id === block.elevated?.[block.delete]);
    if (elevated && !isDelete && !/^files\.(view|read)$/.test(action.permission)) {
      const p = String(params.path ?? params.paths ?? params.dir ?? '');
      if (!window.confirm(`This changes files through the service account. Continue with ${action.label}?`)) return;
      if (sensitivePath(p, state.style) && !window.confirm('This touches a sensitive account or system file. Continue?')) return;
    }
    const row = target ? itemRow(target, state.path, state.style) : null;
    // Delete's own `confirm` in the manifest uses these fields: count, names, known size and the folder/service warning.
    const context = isDelete ? { ...(row ?? {}), ...(() => { const c = deleteConfirmation(target ? [target] : selected, { elevated }); return { deleteTitle: c.title, deleteText: c.text }; })() } : row;
    if (action.job) setJobWatch({
      actionId: action.id, label: action.label, startedAt: Date.now(),
      previousId: ui.job?.id ?? null,
      success: jobSuccessMessage(action, params, state.path),
    });
    if (ui.onActionWithRow) ui.onActionWithRow(action, context, params);
    else ui.onAction(action, params);
    // The action runner reloads the widget or screen it was started from; a browser's dataset is its own, so look again.
    refreshListing();
  }, [items, paramsFor, state.path, state.style, ui, refreshListing, block.delete, block.elevated, elevated, selected]);

  useEffect(() => { setPathDraft(state.path); }, [state.path]);
  useEffect(() => {
    try { const raw = localStorage.getItem(`bosun.files.recent:${widgetType}`); if (raw) setRecent((JSON.parse(raw) as string[]).filter(p => typeof p === 'string').slice(0, 8)); } catch { /* storage disabled */ }
  }, [widgetType]);

  // The capabilities dataset can change the path style after the first render: restart at that style's start path.
  const autoStarted = useRef(false);
  useEffect(() => {
    if (state.style === pathStyle) return;
    autoStarted.current = false;
    dispatch({ type: 'setStyle', style: pathStyle, path: startPathFor(pathStyle) });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [pathStyle, state.style]);

  // Windows starts at the first drive once the roots dataset names one; the drives level stays reachable with Up.
  useEffect(() => {
    if (!windows || !isDrivesPath(state.path) || autoStarted.current || !roots.length) return;
    autoStarted.current = true;
    dispatch({ type: 'navigate', path: roots[0].path });
  }, [windows, state.path, roots]);

  useEffect(() => {
    if (!capabilitiesLoaded) return;
    void load();
  }, [load, capabilitiesLoaded]);

  // The action runner clears `busy` when the request finishes (including after a confirmation), so reload exactly then.
  const previousBusy = useRef<string | null>(null);
  useEffect(() => {
    if (previousBusy.current && !ui.busy) void load(true);
    previousBusy.current = ui.busy;
  }, [ui.busy, load]);

  const focusGrid = useCallback(() => {
    requestAnimationFrame(() => gridRef.current?.focus());
  }, []);

  // A new folder must never act on the old folder's selection or preview.
  const previousPath = useRef(state.path);
  useEffect(() => {
    if (previousPath.current === state.path) return;
    previousPath.current = state.path;
    dispatch({ type: 'clearSelection' });
    setSheet(null);
    focusGrid();
  }, [state.path, focusGrid]);

  // The grid itself owns the shortcuts, so an empty folder can still receive Ctrl+V, Ctrl+A and Escape.
  useEffect(() => { focusGrid(); }, [focusGrid]);

  // A search result opens its folder and then selects the result in that folder's listing.
  useEffect(() => {
    if (!pendingSelect || pendingSelect.path !== state.path || listing?.path !== state.path) return;
    if (order.includes(pendingSelect.name)) {
      dispatch({ type: 'click', name: pendingSelect.name, order });
      setPendingSelect(null);
      requestAnimationFrame(() => {
        const el = gridRef.current?.querySelector<HTMLElement>(`[data-name="${CSS.escape(pendingSelect.name)}"]`);
        el?.focus();
      });
    } else if (listing?.path === state.path && !loading) {
      setPendingSelect(null);
    }
  }, [pendingSelect, state.path, order, listing, loading]);

  const jobDetail = useCallback(async (id: string): Promise<{ message: string; log: string }> => {
    try {
      const res = await fetchWithAuth(`/api/widget-jobs/${encodeURIComponent(id)}`);
      const json = await readJson<{ data?: { task?: { message?: string | null }; log?: string } }>(res);
      return { message: json.data?.task?.message ?? '', log: json.data?.log ?? '' };
    } catch { return { message: '', log: '' }; }
  }, []);

  // The action runner's own notice is outside a screen's body; the browser shows the end of a job it started here.
  // Match the job id, not a client/server clock: a small clock skew must not make a new job look older than the action.
  useEffect(() => {
    const job = ui.job;
    if (!jobWatch || !job) return;
    if (job.actionId !== jobWatch.actionId) return;
    if (jobWatch.previousId && job.id === jobWatch.previousId) return;
    if (job.status === 'running') return;
    setJobWatch(null);
    if (job.status === 'success') {
      // A copy or move reports the links it could not copy and the items that failed; show them with the success.
      void jobDetail(job.id).then(detail => {
        const summary = jobResultSummary([detail.message, detail.log].filter(Boolean).join('\n'));
        setNotice(summary ? `${jobWatch.success} — ${summary}` : jobWatch.success);
      });
    } else {
      void jobDetail(job.id).then(detail => {
        const full = stripErrorMarkers([job.message, detail.message, detail.log].filter(Boolean).join('\n'));
        const text = humanJobMessage([job.message, detail.message, detail.log].filter(Boolean).join('\n'), 'The action failed');
        setNotice(`${jobWatch.label} ${job.status === 'cancelled' ? 'was cancelled' : 'failed'}: ${text}`, full, false);
      });
    }
    void load(true);
  }, [ui.job, jobWatch, load, jobDetail, setNotice]);

  useEffect(() => {
    if (!block.capabilities || !loadDataset) return;
    let live = true;
    void loadDataset(block.capabilities, {}).then(r => {
      if (!live) return;
      const data = r.ok ? r.data as Partial<FilesCapabilities> | null : null;
      setCapabilities(data ? {
        zip: data.zip, tar: data.tar, gzip: data.gzip, unzip: data.unzip,
        ...(data.unraid === true ? { unraid: true, unraid_array: data.unraid_array } : {}),
        ...(data.platform ? { platform: data.platform } : {}),
        ...(data.pathStyle === WINDOWS_STYLE || data.pathStyle === 'posix' ? { pathStyle: data.pathStyle } : {}),
        ...(data.family === 'posix' || data.family === 'powershell' ? { family: data.family } : {}),
        ...(typeof data.acl === 'boolean' ? { acl: data.acl } : {}),
        ...(typeof data.linkCreate === 'boolean' ? { linkCreate: data.linkCreate } : {}),
        ...(typeof data.chmod === 'boolean' ? { chmod: data.chmod } : {}),
        ...(typeof data.chown === 'boolean' ? { chown: data.chown } : {}),
        ...(typeof data.terminal === 'boolean' ? { terminal: data.terminal } : {}),
      } : null);
      setCapabilitiesLoaded(true);
    }).catch(() => { if (live) setCapabilitiesLoaded(true); });
    return () => { live = false; };
  }, [block.capabilities, loadDataset]);

  useEffect(() => {
    setPrompt(current => current?.kind === 'archive' && current.format && !archiveFormatAvailable(capabilities, current.format)
      ? { ...current, format: defaultArchiveFormat(capabilities) }
      : current);
  }, [capabilities]);

  useEffect(() => {
    if (!block.roots || !loadDataset || !serverId || !widgetType) return;
    let live = true;
    void (async () => {
      const r = await loadDataset(block.roots!, argsFor());
      if (!live || !r.ok) return;
      const data = r.data as { roots?: FileRoot[] } | FileRoot[] | null;
      const list = Array.isArray(data) ? data : data?.roots;
      if (Array.isArray(list)) setRoots(list.filter(x => x && typeof x.path === 'string').slice(0, 20));
    })();
    return () => { live = false; };
  }, [block.roots, loadDataset, serverId, widgetType, argsFor]);

  // A page screen keeps the folder in the URL, so a reload or a shared link opens the same folder.
  useEffect(() => {
    if (!ui.page || lastPath.current === state.path) return;
    lastPath.current = state.path;
    const qs = setPathInSearch(search.toString(), state.path, true, state.style);
    router.replace(`${pathname}${qs}`, { scroll: false });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [state.path, ui.page]);

  const streamUrlFor = (action: PublicActionLike, params: Record<string, unknown>): string => {
    const qs = new URLSearchParams();
    for (const [k, v] of Object.entries(params)) if (v !== undefined && v !== null) qs.set(k, String(v));
    // Level 36: the widget instance the download was asked from, for the audit entry (never a script argument).
    if (ui.widgetId) qs.set('widget_id', ui.widgetId);
    return `/api/servers/${encodeURIComponent(serverId)}/widget-streams/${encodeURIComponent(widgetType)}/${encodeURIComponent(action.id)}?${qs.toString()}`;
  };
  const streamUrl = (action: PublicActionLike, item?: FileItem | null): string => {
    return streamUrlFor(action, paramsFor(action, item ?? null));
  };
  const previewAction = bootPath ? undefined : actionOf(block.previewStream);
  const previewUrl = sheet && sheet.mode === 'preview' && previewAction ? streamUrl(previewAction, sheet.item) : null;
  const checkPdfFrame = useCallback(() => {
    let doc: Document | null = null;
    try { doc = pdfFrameRef.current?.contentDocument ?? null; } catch { return; }
    if (!doc) return;
    let blank = false;
    try {
      blank = pdfFrameLooksBlank({
        contentType: doc.contentType,
        bodyChildCount: doc.body?.children.length ?? 0,
        hasEmbed: !!doc.querySelector('embed, object, canvas'),
      });
    } catch { return; }
    // An early load event can catch the shell before the viewer inserts its embed. Only decide after the checks below.
    if (blank && pdfOpenedAt.current > 0 && Date.now() - pdfOpenedAt.current >= 1_000) { setPdfError(true); setPdfMode('fallback'); return; }
    if (!blank) setPdfLoaded(true);
  }, []);
  const attachPdfFrameKey = useCallback(() => {
    pdfFrameKeyCleanup.current?.();
    pdfFrameKeyCleanup.current = null;
    let doc: Document | null = null;
    try { doc = pdfFrameRef.current?.contentDocument ?? null; } catch { return; }
    if (!doc) return;
    const onKey = (event: KeyboardEvent) => {
      if (!shouldCloseOnKey(event.key)) return;
      event.preventDefault();
      setSheet(null);
    };
    const onPointer = () => { pdfFrameInteracted.current = true; };
    doc.addEventListener('keydown', onKey);
    doc.addEventListener('pointerdown', onPointer, true);
    pdfFrameKeyCleanup.current = () => {
      doc.removeEventListener('keydown', onKey);
      doc.removeEventListener('pointerdown', onPointer, true);
    };
  }, []);
  const onPdfFrameLoad = () => {
    checkPdfFrame();
    attachPdfFrameKey();
    const frame = pdfFrameRef.current;
    if (frame && document.activeElement === frame) previewCloseRef.current?.focus();
  };
  const ext = sheet ? (sheet.item.name.split('.').pop() ?? '').toLowerCase() : '';
  const isImage = ['png', 'jpg', 'jpeg', 'gif', 'webp', 'svg'].includes(ext);
  const isPdf = ext === 'pdf';
  const isArchive = isArchiveName(sheet?.item.name ?? '') && (!windows || archiveFormatForName(sheet?.item.name ?? '') !== null);
  useLayoutEffect(() => {
    const nav = typeof navigator === 'undefined' ? null : navigator as Navigator & { pdfViewerEnabled?: boolean };
    const start = pdfPreviewStart(nav);
    for (const timer of pdfCheckTimers.current) clearTimeout(timer);
    pdfCheckTimers.current = [];
    pdfOpenedAt.current = 0;
    pdfFrameInteracted.current = false;
    setPdfError(start.error);
    setPdfLoaded(start.loaded);
    setPdfBlobUrl(null);
    setPreviewError(null);
    setPdfMode(sheet && sheet.mode === 'preview' && isPdf ? start.mode : 'fallback');
  }, [sheet, sheet?.item.name, sheet?.mode, isPdf]);
  useEffect(() => {
    attachPdfFrameKey();
    return () => {
      pdfFrameKeyCleanup.current?.();
      pdfFrameKeyCleanup.current = null;
    };
  }, [pdfBlobUrl, attachPdfFrameKey]);
  useEffect(() => {
    if (!pdfBlobUrl) return;
    pdfOpenedAt.current = Date.now();
    setPdfLoaded(false);
    const timers = [setTimeout(checkPdfFrame, 1_200), setTimeout(checkPdfFrame, 2_500)];
    pdfCheckTimers.current = timers;
    return () => {
      for (const timer of timers) clearTimeout(timer);
      if (pdfCheckTimers.current === timers) pdfCheckTimers.current = [];
    };
  }, [pdfBlobUrl, checkPdfFrame]);
  useEffect(() => {
    if (!pdfBlobUrl) return;
    pdfFrameInteracted.current = false;
    const started = Date.now();
    const windowMs = 2_000;
    const tick = () => {
      const frame = pdfFrameRef.current;
      if (!frame) return;
      if (shouldReclaimFocus({
        activeIsFrame: document.activeElement === frame,
        msSinceOpen: Date.now() - started,
        windowMs,
        userInteracted: pdfFrameInteracted.current,
      })) previewCloseRef.current?.focus();
    };
    const timer = setInterval(tick, 100);
    const stop = setTimeout(() => clearInterval(timer), windowMs + 100);
    return () => { clearInterval(timer); clearTimeout(stop); };
  }, [pdfBlobUrl]);
  useEffect(() => {
    if (!sheet || sheet.mode !== 'preview' || !isArchive || !block.archiveList || !loadDataset) { setArchiveItems(null); return; }
    let live = true;
    void loadDataset(block.archiveList, { ...argsFor(), path: joinPath(state.path, sheet.item.name, state.style) }).then(r => {
      if (!live) return;
      const data = r.ok ? (r.data as { items?: { name: string; size?: number; kind?: string }[] }) : null;
      setArchiveItems(data?.items ?? null);
    });
    return () => { live = false; };
  }, [sheet, isArchive, block.archiveList, loadDataset, argsFor, state.path, state.style]);
  useEffect(() => {
    const dataset = elevated ? (block.aclService ?? block.acl) : block.acl;
    if (!sheet || sheet.mode !== 'details' || !windows || !dataset || !capabilities?.acl || !loadDataset) {
      setAcl(null); setAclError(null); setAclBusy(false);
      return;
    }
    let live = true;
    setAclBusy(true); setAclError(null); setAcl(null);
    void loadDataset(dataset, { ...argsFor(), path: joinPath(state.path, sheet.item.name, state.style) }).then(r => {
      if (!live) return;
      if (!r.ok) { setAclError(r.error || 'The permissions could not be read.'); return; }
      const data = r.data as AclResult | null;
      if (data && !data.error) setAcl(data);
      else setAclError(data?.error ?? 'The permissions could not be read.');
    }).catch(err => {
      if (live) setAclError(err instanceof Error ? err.message : 'The permissions could not be read.');
    }).finally(() => { if (live) setAclBusy(false); });
    return () => { live = false; };
  }, [sheet, windows, block.acl, block.aclService, capabilities?.acl, loadDataset, elevated, argsFor, state.path, state.style]);

  const aclDataset = elevated ? (block.aclService ?? block.acl) : block.acl;
  const loadAclFor = useCallback((item: FileItem): Promise<{ ok: true; data: unknown } | { ok: false; error: string }> => {
    if (!aclDataset || !ui.loadDataset) return Promise.resolve({ ok: false as const, error: 'No permissions dataset is configured.' });
    return ui.loadDataset(aclDataset, { ...argsFor(), path: joinPath(state.path, item.name, state.style) });
  }, [aclDataset, ui, argsFor, state.path, state.style]);
  const runAclAction = useCallback(async (action: PublicActionLike, params: Record<string, unknown>): Promise<Record<string, unknown>> => {
    const data = await apiAction(fetchWithAuth,
      `/api/servers/${serverId}/widget-actions/${encodeURIComponent(widgetType)}/${encodeURIComponent(action.id)}`,
      'POST', { params, ...(ui.widgetId ? { widgetId: ui.widgetId } : {}) }) as { success?: boolean; output?: string; error?: string; message?: string } | null;
    if (data?.success !== true) throw new Error(data?.message || data?.error || `${action.label} failed`);
    const line = String(data.output ?? '').trim().split(/\r?\n/).filter(Boolean).pop() ?? '';
    let parsed: unknown;
    try { parsed = JSON.parse(line); } catch { throw new Error(`${action.label} did not answer with a permission result`); }
    const body = parsed as { ok?: boolean; error?: string };
    if (body.ok !== true) throw new Error(body.error || `${action.label} failed`);
    return body as Record<string, unknown>;
  }, [serverId, widgetType, ui.widgetId]);
  useEffect(() => {
    if (!sheet || sheet.mode !== 'preview' || !previewUrl || isImage || isPdf) { setSheetText(null); return; }
    const ctrl = new AbortController();
    setSheetBusy(true);
    void fetchWithAuth(previewUrl, { signal: ctrl.signal })
      .then(async r => {
        if (r.ok) return r.arrayBuffer();
        throw new Error(await streamErrorMessage(r));
      })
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
      .catch(err => {
        if ((err as Error).name === 'AbortError') return;
        const message = err instanceof Error ? err.message : String(err);
        setSheetText(/not found|does not exist|no such file|HTTP 404/i.test(message) ? 'File no longer exists.' : message);
      })
      .finally(() => setSheetBusy(false));
    return () => ctrl.abort();
  }, [sheet, previewUrl, isImage, isPdf, isArchive]);
  useEffect(() => {
    const onEscape = (e: KeyboardEvent) => {
      if (e.key !== 'Escape') return;
      if (sheet) { e.preventDefault(); setSheet(null); }
      else if (sizeSheet) { e.preventDefault(); setSizeSheet(null); }
      else if (searchOpen) { e.preventDefault(); setSearchOpen(false); }
      else if (pasteConflict) { e.preventDefault(); setPasteConflict(null); }
      else if (toolbarMenu) { e.preventDefault(); setToolbarMenu(null); }
      else if (menu) { e.preventDefault(); setMenu(null); }
      else if (prompt) { e.preventDefault(); setPrompt(null); }
    };
    document.addEventListener('keydown', onEscape);
    return () => document.removeEventListener('keydown', onEscape);
  }, [sheet, sizeSheet, searchOpen, pasteConflict, toolbarMenu, menu, prompt]);

  const navigate = (path: string) => {
    const target = normalizePath(path, state.style);
    dispatch({ type: 'navigate', path: target });
    // The drives level is not a folder, so it never joins the recent folders.
    if (state.style === WINDOWS_STYLE && isDrivesPath(target)) return;
    const key = `bosun.files.recent:${widgetType}`;
    setRecent(prev => {
      const next = [target, ...prev.filter(p => p !== target)].slice(0, 8);
      try { localStorage.setItem(key, JSON.stringify(next)); } catch { /* storage disabled */ }
      return next;
    });
  };
  // A folder root is a jail: Up leaves it for the drives level instead of climbing to its parent on the host.
  const goUp = () => dispatch({ type: 'navigate', path: parentPathInRoots(state.path, roots, state.style) });
  const openItem = (item: FileItem) => {
    if (!items.some(i => i.name === item.name)) { setNotice('That item is no longer in this folder.'); return; }
    const badge = windows ? linkBadge(item) : null;
    if (badge && !badge.usable) {
      setNotice(`“${item.name}” won’t open: ${badge.reason ?? 'the link cannot be followed.'}`);
      return;
    }
    const folder = linkedFolder(item, state.path, state.style);
    if (folder) { navigate(folder); return; }
    if (item.kind === 'dir') { navigate(joinPath(state.path, item.name, state.style)); return; }
    if (bootPath && boot?.preview) {
      const preview = ui.actions.get(boot.preview);
      if (preview && ui.allowed(preview)) { run(preview, item); return; }
      setNotice('You do not have permission to preview files on the flash drive.');
      return;
    }
    if (block.previewStream) {
      if (!canUse('previewStream')) { setNotice('You do not have permission to preview files here.'); return; }
      setSheet({ item, mode: 'preview' }); setSheetText(null); setSheetHash(null); return;
    }
    const open = canUse('open') ? actionOf(block.open) : undefined;
    if (open) run(open, item);
    else {
      const preview = canUse('preview') ? actionOf(block.preview) : undefined;
      if (preview) run(preview, item);
      else if (block.open || block.preview) setNotice('You do not have permission to open this file here.');
    }
  };

  const streamErrorMessage = async (res: Response): Promise<string> => {
    let message = `HTTP ${res.status}`;
    try {
      const body = await res.json() as { error?: string | { message?: string } };
      message = typeof body.error === 'string' ? body.error : body.error?.message || message;
    } catch { /* not JSON */ }
    return message;
  };

  const downloadName = (res: Response, fallback: string): string => {
    const header = res.headers.get('Content-Disposition') ?? '';
    const encoded = /filename\*=UTF-8''([^;]+)/i.exec(header);
    if (encoded) { try { return decodeURIComponent(encoded[1]); } catch { /* use fallback */ } }
    const plain = /filename="([^"]*)"/i.exec(header);
    return plain?.[1] || fallback;
  };

  const saveStream = async (url: string, fallback: string) => {
    try {
      const res = await fetchWithAuth(url);
      if (!res.ok) { setNotice(await streamErrorMessage(res)); return; }
      const objectUrl = URL.createObjectURL(await res.blob());
      const a = document.createElement('a');
      a.href = objectUrl;
      a.download = downloadName(res, fallback);
      a.rel = 'noopener';
      document.body.appendChild(a);
      a.click();
      a.remove();
      setTimeout(() => URL.revokeObjectURL(objectUrl), 60_000);
    } catch (err) {
      setNotice(err instanceof Error ? err.message : 'The download failed');
    }
  };

  const download = async (item?: FileItem | null) => {
    if (!canUse('download')) { setNotice('You do not have permission to download files here.'); return; }
    const action = actionOf(block.download);
    if (!action || !serverId || !widgetType) { setNotice('No download action is configured.'); return; }
    const target = item ?? (single ?? null);
    const badge = target && windows ? linkBadge(target) : null;
    if (badge && !badge.usable) {
      setNotice(`“${target?.name}” won’t download: ${badge.reason ?? 'the link cannot be followed.'}`);
      return;
    }
    await saveStream(streamUrl(action, target), target?.name ?? 'download');
  };

  // A zip or tar.gz of the selection, streamed by the download_archive action. Windows writes zip; a POSIX host writes
  // tar.gz, which every POSIX host can read without an extra tool.
  const downloadArchive = async (targets: FileItem[]) => {
    const action = actionOf('download_archive');
    if (!action) { setNotice('No archive download action is configured.'); return; }
    if (!ui.allowed(action)) { setNotice('You do not have permission to download an archive here.'); return; }
    const note = actionUnavailable(action, viewCtx);
    if (note) { setNotice(note); return; }
    if (!targets.length) { setNotice('Choose at least one item to download.'); return; }
    const format = windows ? 'zip' : 'tar.gz';
    const params = paramsFor(action, targets.length === 1 ? targets[0] : null, {
      paths: targets.map(item => joinPath(state.path, item.name, state.style)).join('\n'),
      path: undefined,
      format,
    });
    await saveStream(streamUrlFor(action, params), format === 'zip' ? 'files.zip' : 'files.tar.gz');
  };

  const explainPreviewFailure = async (url: string) => {
    try {
      const res = await fetchWithAuth(url);
      setPreviewError(res.ok ? 'Could not preview this file.' : await streamErrorMessage(res));
    } catch {
      setPreviewError('Could not preview this file.');
    }
  };

  useEffect(() => {
    if (!sheet || sheet.mode !== 'preview' || !isPdf || pdfMode !== 'inline' || !previewUrl) { setPdfBlobUrl(null); return; }
    let live = true;
    const ctrl = new AbortController();
    setPdfBlobUrl(null);
    void fetchWithAuth(previewUrl, { signal: ctrl.signal })
      .then(async r => {
        if (!r.ok) throw new Error(await streamErrorMessage(r));
        const body = await r.arrayBuffer();
        if (live) {
          pdfOpenedAt.current = Date.now();
          setPdfBlobUrl(URL.createObjectURL(new Blob([body], { type: 'application/pdf' })));
        }
      })
      .catch(err => {
        if (!live || (err as Error).name === 'AbortError') return;
        setPdfMode('fallback');
        setPdfError(true);
      });
    return () => { live = false; ctrl.abort(); };
  }, [sheet?.item.name, sheet?.mode, isPdf, pdfMode, previewUrl]);
  useEffect(() => {
    if (!pdfBlobUrl) return;
    return () => URL.revokeObjectURL(pdfBlobUrl);
  }, [pdfBlobUrl]);
  useEffect(() => {
    if (!pdfBlobUrl || pdfLoaded || pdfMode !== 'inline') return;
    const timer = setTimeout(() => { setPdfMode('fallback'); setPdfError(true); }, 5_000);
    return () => clearTimeout(timer);
  }, [pdfBlobUrl, pdfLoaded, pdfMode]);

  const uploadUrl = (action: PublicActionLike, file: File, overwrite: boolean, conflict = ''): string => {
    const qs = new URLSearchParams();
    const params = paramsFor(action, null, {
      path: joinPath(state.path, file.name, state.style), dir: state.path, name: file.name, overwrite, conflict,
    });
    for (const [name, value] of Object.entries(params)) {
      if (value !== undefined && value !== null) qs.set(name, String(value));
    }
    // Level 36: which widget instance the upload ran from, so the post step reads its settings and the audit entry says so.
    if (ui.widgetId) qs.set('widget_id', ui.widgetId);
    return `/api/servers/${encodeURIComponent(serverId)}/widget-streams/${encodeURIComponent(widgetType)}/${encodeURIComponent(action.id)}?${qs.toString()}`;
  };

  const putFile = (task: UploadTask, overwrite: boolean, conflict = '') => {
    if (!canUse('upload')) return;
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
        try {
          const body = JSON.parse(xhr.responseText) as { message?: unknown; data?: { message?: unknown } };
          const message = typeof body.data?.message === 'string' ? body.data.message : body.message;
          if (typeof message === 'string' && message) setNotice(message);
        } catch { /* an empty or non-JSON success body is fine */ }
        void load(true);
      } else {
        const message = uploadFailureMessage(xhr.status, xhr.responseText, action.stream?.maxBytes);
        const conflict = xhr.status === 409 || /exists/i.test(message);
        setUploads(prev => prev.map(t => t.id === task.id ? { ...t, status: 'error', error: withServiceAccountHint(message, config.account, serviceVariantsAllowed), conflict, xhr: undefined } : t));
      }
    };
    xhr.onerror = () => setUploads(prev => prev.map(t => t.id === task.id ? { ...t, status: 'error', error: 'The upload failed', xhr: undefined } : t));
    xhr.onabort = () => setUploads(prev => prev.map(t => t.id === task.id ? { ...t, status: 'cancelled', xhr: undefined } : t));
    setUploads(prev => prev.map(t => t.id === task.id ? { ...t, status: 'uploading', xhr } : t));
    xhr.send(task.file);
  };

  const addFiles = (files: FileList | File[]) => {
    if (!block.upload) { setNotice('No upload action is configured.'); return; }
    const upload = actionOf(block.upload);
    const unsupported = upload ? actionUnavailable(upload, viewCtx) : null;
    if (unsupported) { setNotice(unsupported); return; }
    if (!canUse('upload')) { setNotice('You do not have permission to upload files here.'); return; }
    const action = upload;
    if (!action) { setNotice('No upload action is configured.'); return; }
    // The server only refuses an oversized body after the whole file was sent, so check the action's limit first.
    const limit = action.stream?.maxBytes;
    const { accepted, tooLarge } = splitUploadsBySize(Array.from(files), limit);
    if (tooLarge.length && limit) {
      const skipped: UploadTask[] = tooLarge.map((file, i) => ({
        id: `${Date.now()}-big-${i}-${file.name}`, name: file.name, size: file.size, loaded: 0, status: 'error', error: oversizeRowMessage(file, limit),
      }));
      setUploads(prev => [...prev, ...skipped]);
      setNotice(oversizeNotice(tooLarge, limit), null, false);
    }
    const next: UploadTask[] = accepted.map((file, i) => ({
      id: `${Date.now()}-${i}-${file.name}`, name: file.name, size: file.size, loaded: 0, status: 'queued', file,
    }));
    setUploads(prev => [...prev, ...next]);
    for (const task of next) putFile(task, false);
  };

  const pasteWith = (action: PublicActionLike, clip: { names: string[]; source: string; mode: 'copy' | 'cut' }, conflict: '' | 'overwrite' | 'skip' | 'keepboth', dest = state.path) => {
    run(action, null, {
      paths: clip.names.map(n => joinPath(clip.source, n, state.style)).join('\n'),
      to: dest, dir: dest, overwrite: conflict === 'overwrite', conflict, path: undefined,
    });
    if (clip.mode === 'cut') dispatch({ type: 'clearClipboard' });
  };

  const pasteClipboard = async (dest = state.path) => {
    const clip = state.clipboard;
    if (!clip || !clip.names.length) return;
    if (!canUse(clip.mode === 'cut' ? 'move' : 'copy')) { setNotice(clip.mode === 'cut' ? 'You do not have permission to move files here.' : 'You do not have permission to copy files here.'); return; }
    const action = actionOf(clip.mode === 'cut' ? block.move : block.copy);
    if (!action) { setNotice(clip.mode === 'cut' ? 'No move action is configured.' : 'No copy action is configured.'); return; }
    const origin = state.path;
    // Check the destination as it is now, without replacing the listing of the folder the person is looking at.
    const fresh = await fetchListing(dest, true);
    if (state.path !== origin) return;
    if (!fresh) { setNotice('Could not check the destination folder. Try again.'); return; }
    const conflicts = conflictingNames(clip.names, fresh.items);
    if (conflicts.length) { setPasteConflict({ action, clip: { ...clip }, dest, conflicts }); return; }
    pasteWith(action, clip, '', dest);
  };

  const choosePaste = (conflict: 'overwrite' | 'skip' | 'keepboth') => {
    if (!pasteConflict) return;
    const { action, clip, dest, conflicts } = pasteConflict;
    setPasteConflict(null);
    if (conflict === 'skip' && conflicts.length === clip.names.length) {
      setNotice('Nothing pasted: every name already exists in this folder.');
      return;
    }
    pasteWith(action, clip, conflict, dest);
  };

  const runSearch = async () => {
    if (!block.search || !loadDataset) { setSearchError('No search dataset is configured.'); return; }
    setSearchBusy(true);
    setSearchError(null);
    setSearchResults(null);
    const r = await loadDataset(block.search, {
      ...argsFor(), path: state.path, limit: '200',
      ...searchFilterArgs({ query: searchQuery, kind: searchKind, minKb: searchMinKb, maxKb: searchMaxKb, days: searchDays }),
    });
    if (!r.ok) setSearchError(r.error);
    else {
      const data = r.data as { items?: FileItem[]; error?: string } | null;
      setSearchResults(data?.items ?? []);
      if (data?.error) setSearchError(data.error);
    }
    setSearchBusy(false);
  };

  const showFolderSize = async (path: string) => {
    if (!block.folderSize || !loadDataset) { setNotice('No folder-size dataset is configured.'); return; }
    const r = await loadDataset(block.folderSize, { ...argsFor(), path, limit: '200' });
    if (!r.ok) { setNotice(r.error); return; }
    const data = r.data as { items?: FileItem[]; error?: string } | null;
    if (data?.error) { setNotice(data.error); return; }
    setSizeSheet({ path, items: data?.items ?? [] });
  };

  const gridColumns = (): number => {
    const rows = gridRef.current?.querySelectorAll<HTMLElement>('[data-name]');
    if (!rows?.length) return 1;
    const top = rows[0].offsetTop;
    let columns = 0;
    for (const row of Array.from(rows)) {
      if (row.offsetTop !== top) break;
      columns += 1;
    }
    return Math.max(1, columns || rows.length);
  };

  const onKeyDown = (e: React.KeyboardEvent) => {
    const target = e.target as HTMLElement | null;
    if (isTypingTarget(target ? { tagName: target.tagName, isContentEditable: target.isContentEditable } : null)) return;
    const meta = e.ctrlKey || e.metaKey;
    if (meta && e.key.toLowerCase() === 'a') { e.preventDefault(); dispatch({ type: 'selectAll', order }); return; }
    if (meta && e.key.toLowerCase() === 'c') { if (state.selection.length) { e.preventDefault(); dispatch({ type: 'setClipboard', names: state.selection, source: state.path, mode: 'copy' }); } return; }
    if (meta && e.key.toLowerCase() === 'x') { if (state.selection.length) { e.preventDefault(); dispatch({ type: 'setClipboard', names: state.selection, source: state.path, mode: 'cut' }); } return; }
    if (meta && e.key.toLowerCase() === 'v') { if (!canPaste) return; e.preventDefault(); void pasteClipboard(); return; }
    if (e.key === 'Backspace') { e.preventDefault(); goUp(); return; }
    if (e.key === 'Enter' && single) { e.preventDefault(); openItem(single); return; }
    if (e.key === 'F2' && single && block.rename) { if (!canUse('rename')) { setNotice('You do not have permission to rename files here.'); return; } e.preventDefault(); setPrompt({ kind: 'rename', item: single, value: single.name }); return; }
    if (e.key === 'Delete' && state.selection.length && block.delete) { if (!canUse('delete')) { setNotice('You do not have permission to delete files here.'); return; } e.preventDefault(); promptDelete(); return; }
    const gridKey = e.key as GridMoveKey;
    if (state.look === 'grid' && ['ArrowLeft', 'ArrowRight', 'ArrowUp', 'ArrowDown', 'Home', 'End'].includes(gridKey)) {
      if (!order.length) return;
      e.preventDefault();
      const at = single ? order.indexOf(single.name) : -1;
      const next = gridIndex(at, gridKey, order.length, gridColumns());
      const item = shown[next];
      if (item) { dispatch({ type: 'click', name: item.name, order, shift: e.shiftKey }); focusRow(item.name); }
      return;
    }
    if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
      if (!order.length) return;
      e.preventDefault();
      const at = single ? order.indexOf(single.name) : -1;
      const next = e.key === 'ArrowDown' ? Math.min(order.length - 1, at + 1) : Math.max(0, at - 1);
      const item = shown[next];
      if (item) { dispatch({ type: 'click', name: item.name, order, shift: e.shiftKey }); focusRow(item.name); }
    }
  };

  const focusRow = (name: string) => {
    requestAnimationFrame(() => {
      const el = gridRef.current?.querySelector<HTMLElement>(`[data-name="${CSS.escape(name)}"]`);
      el?.focus();
      el?.scrollIntoView?.({ block: 'nearest', inline: 'nearest' });
    });
  };

  const submitPrompt = () => {
    if (!prompt) return;
    const value = prompt.value.trim();
    if (!value) return;
    if (state.style === WINDOWS_STYLE && ['rename', 'newFolder', 'newFile', 'archive'].includes(prompt.kind)) {
      const problem = nameProblem(value, state.style);
      if (problem) { setNotice(problem); return; }
    }
    if (state.style === WINDOWS_STYLE && (prompt.kind === 'copy' || prompt.kind === 'move')) {
      const problem = pathProblem(value, state.style);
      if (problem) { setNotice(problem); return; }
    }
    if (prompt.kind === 'archive') {
      if (!canUse('archive')) { setPrompt(null); setNotice('You do not have permission to create archives here.'); return; }
      if (!prompt.action) { setPrompt(null); return; }
      const items = prompt.items ?? [];
      const format = prompt.format ?? defaultArchiveFormat(capabilities);
      if (!items.length) { setNotice('Choose at least one item to archive.'); return; }
      if (!archiveFormatAvailable(capabilities, format)) { setNotice(`${format} is not installed on this host.`); return; }
      run(prompt.action, items.length === 1 ? items[0] : null, {
        paths: items.map(item => joinPath(state.path, item.name, state.style)).join('\n'), path: undefined,
        dir: state.path, name: value, format, overwrite: false,
      });
      setPrompt(null);
      return;
    }
    const actionKey = prompt.kind === 'rename' ? 'rename' : prompt.kind === 'copy' ? 'copy' : prompt.kind === 'move' ? 'move' : prompt.kind === 'newFolder' ? 'newFolder' : prompt.kind === 'newFile' ? 'newFile' : prompt.kind;
    if (!canUse(actionKey)) { setPrompt(null); setNotice('You do not have permission to do that here.'); return; }
    const action = prompt.kind === 'chmod' ? actionOf('chmod') : prompt.kind === 'chown' ? actionOf('chown') : prompt.kind === 'chgrp' ? actionOf('chgrp') : actionOf(prompt.kind === 'rename' ? block.rename : prompt.kind === 'copy' ? block.copy : prompt.kind === 'move' ? block.move : prompt.kind === 'newFolder' ? block.newFolder : block.newFile);
    if (!action) { setPrompt(null); return; }
    const extra: Record<string, unknown> = {};
    if (prompt.kind === 'rename') extra.to = value;
    else if (prompt.kind === 'copy' || prompt.kind === 'move') extra.to = normalizePath(value, state.style);
    else if (prompt.kind === 'chmod') { extra.mode = value; extra.recursive = prompt.recursive === true; extra.path = joinPath(state.path, prompt.item?.name ?? '', state.style); }
    else if (prompt.kind === 'chown') { const [owner, group] = value.split(':'); extra.owner = owner; extra.group = group ?? ''; extra.recursive = prompt.recursive === true; extra.path = joinPath(state.path, prompt.item?.name ?? '', state.style); }
    else if (prompt.kind === 'chgrp') { extra.group = value; extra.recursive = prompt.recursive === true; extra.path = joinPath(state.path, prompt.item?.name ?? '', state.style); }
    else extra.name = value;
    if (prompt.kind === 'newFolder' || prompt.kind === 'newFile') extra.dir = state.path;
    const target = prompt.items && prompt.items.length > 1 ? null : prompt.item ?? prompt.items?.[0] ?? null;
    if (prompt.kind === 'copy' || prompt.kind === 'move') {
      if (target) extra.paths = undefined;
      else {
        extra.paths = (prompt.items ?? selected).map(item => joinPath(state.path, item.name, state.style)).join('\n');
        extra.path = undefined;
      }
    }
    run(action, target, extra);
    setPrompt(null);
  };

  const onDropRows = (target: FileItem | null) => {
    const problem = dropProblem(state, target);
    if (problem) { setNotice(problem); setDragOver(null); return; }
    if (!canUse('move')) { setNotice('You do not have permission to move files here.'); return; }
    const action = actionOf(block.move);
    if (!action) { setNotice('No move action is configured.'); return; }
    const dest = dropDirectory(state, target);
    const names = state.selection.length ? state.selection : [];
    if (!names.length) return;
    run(action, null, {
      paths: names.length === 1 ? undefined : names.map(n => joinPath(state.path, n, state.style)).join('\n'), to: dest, dir: dest, overwrite: false,
      path: names.length === 1 ? joinPath(state.path, names[0], state.style) : undefined,
    });
    setDragOver(null);
  };

  const allowedActionIds = useMemo(() => {
    const ids = new Set<string>();
    ui.actions.forEach(action => { if (ui.allowed(action)) ids.add(action.id); });
    return ids;
  }, [ui]);
  const actionChoices = useMemo<FileActionChoice[]>(() => {
    const choice = (key: string, id: string | undefined): FileActionChoice => {
      const action = actionOf(id);
      const note = action ? actionUnavailable(action, viewCtx) : null;
      return { key, actionId: action?.id, ...(note ? { unavailable: note } : {}) };
    };
    const out = [
      choice('open', block.open), choice('preview', block.preview), choice('previewStream', block.previewStream),
      choice('edit', block.edit), choice('download', block.download), choice('rename', block.rename),
      choice('copy', block.copy), choice('move', block.move), choice('delete', block.delete),
      choice('upload', block.upload), choice('newFolder', block.newFolder), choice('newFile', block.newFile),
      choice('extract', block.extract), choice('terminal', block.terminal),
    ];
    if (archiveAction) {
      const note = actionUnavailable(archiveAction, viewCtx);
      out.push({ key: 'archive', actionId: archiveAction.id, ...(note ? { unavailable: note } : {}) });
    }
    for (const id of block.actions ?? []) out.push(choice(id, id));
    return out;
  }, [actionOf, block, archiveAction, viewCtx]);
  const available = useMemo(() => availableFileActions(actionChoices, allowedActionIds), [actionChoices, allowedActionIds]);
  const unavailableByKey = useMemo(() => {
    const out = new Map<string, string>();
    for (const choice of actionChoices) if (choice.unavailable) out.set(choice.key, choice.unavailable);
    return out;
  }, [actionChoices]);
  // Permission to run an action, whether or not this host can run it, so a disabled entry can still be explained.
  const permittedKeys = useMemo(() => {
    const out = new Set<string>();
    for (const choice of actionChoices) if (choice.actionId && allowedActionIds.has(choice.actionId)) out.add(choice.key);
    return out;
  }, [actionChoices, allowedActionIds]);
  const permitted = useCallback((key: string) => permittedKeys.has(key), [permittedKeys]);
  const noteFor = useCallback((key: string) => unavailableByKey.get(key) ?? null, [unavailableByKey]);
  // The flash drive is read-only: no search, measure, upload, edit, rename, copy, move, delete, chmod or archive.
  const canUse = useCallback((key: string) => {
    if (bootPath && !['open', 'preview', 'download'].includes(key)) return false;
    return available.has(key);
  }, [available, bootPath]);
  const aclEditActions = useMemo(() => {
    const pick = (id: string): PublicActionLike | undefined => {
      const action = actionOf(id);
      return action && ui.allowed(action) ? action : undefined;
    };
    return { add: pick('acl_add'), remove: pick('acl_remove'), inheritance: pick('acl_inheritance'), owner: pick('acl_owner') };
  }, [actionOf, ui]);
  // An action the host cannot run is shown disabled with its note, not hidden, when the caller may run it.
  const showAction = useCallback((key: string) => canUse(key) || (permitted(key) && !!noteFor(key)), [canUse, permitted, noteFor]);
  const canPaste = !!state.clipboard && canUse(state.clipboard.mode === 'cut' ? 'move' : 'copy');

  const promptDelete = useCallback(() => {
    if (!canUse('delete')) { setNotice('You do not have permission to delete files here.'); return; }
    const action = actionOf(block.delete);
    if (!action) return;
    const targets = selected.length ? selected : single ? [single] : [];
    if (!targets.length) return;
    run(action, targets.length === 1 ? targets[0] : null, { recursive: true });
  }, [canUse, actionOf, block.delete, selected, single, run, setNotice]);

  const onPromptKeyDown = (event: ReactKeyboardEvent<HTMLDivElement>) => {
    if (event.key !== 'Tab') return;
    const dialog = promptRef.current;
    if (!dialog) return;
    const focusables = focusableIn(dialog);
    if (!focusables.length) { event.preventDefault(); dialog.focus(); return; }
    const current = focusables.indexOf(document.activeElement as HTMLElement);
    const next = nextFocusIndex(current, focusables.length, event.shiftKey);
    event.preventDefault();
    focusables[next]?.focus();
  };

  // A dashboard card does not always hold focus after a row is selected. Delete still belongs to the visible selection,
  // so handle it at the document when focus is outside this block; the block's own keydown handles the focused case.
  useEffect(() => {
    const onDocumentKey = (event: KeyboardEvent) => {
      if (event.defaultPrevented || event.key !== 'Delete' || !isActiveFilesBlock(blockId)) return;
      if (prompt || !state.selection.length || !block.delete) return;
      const target = event.target as HTMLElement | null;
      if (rootRef.current?.contains(target)) return;
      const owner = target?.closest?.('[data-files-block]');
      if (owner && owner !== rootRef.current) return;
      if (target?.closest?.('[role="dialog"], [role="menu"], input, textarea, select, [contenteditable="true"]')) return;
      if (isTypingTarget(target ? { tagName: target.tagName, isContentEditable: target.isContentEditable } : null)) return;
      event.preventDefault();
      promptDelete();
    };
    document.addEventListener('keydown', onDocumentKey);
    return () => document.removeEventListener('keydown', onDocumentKey);
  }, [blockId, prompt, state.selection.length, block.delete, promptDelete]);

  const openTransfer = (kind: 'copy' | 'move', targets: FileItem[]) => {
    if (!canUse(kind)) { setNotice(`You do not have permission to ${kind} files here.`); return; }
    const action = actionOf(kind === 'copy' ? block.copy : block.move);
    if (!action) return;
    setPrompt({ kind, item: targets.length === 1 ? targets[0] : undefined, items: targets, value: state.path });
  };

  const openArchivePrompt = (targets: FileItem[]) => {
    if (!canUse('archive') || !archiveAction) { setNotice('You do not have permission to create archives here.'); return; }
    const name = targets.length === 1 ? targets[0].name : baseName(state.path, state.style) || 'archive';
    setPrompt({ kind: 'archive', action: archiveAction, items: targets, value: name, format: defaultArchiveFormat(capabilities) });
  };

  const rowMenu = (item?: FileItem) => {
    type Entry = { label: string; icon: React.ReactNode; run: () => void; disabled?: boolean; note?: string };
    const entries: Entry[] = [];
    if (!item) {
      if (state.clipboard?.names.length && canPaste) entries.push({ label: 'Paste', icon: <Clipboard className="size-3.5" aria-hidden />, run: () => { void pasteClipboard(); } });
      entries.push({ label: 'Select all', icon: <Check className="size-3.5" aria-hidden />, run: () => dispatch({ type: 'selectAll', order }) });
      const paneNote = transferSelectionProblem(selected) ?? undefined;
      if (transferCopyAvailable) entries.push({ label: 'Copy to another server…', icon: <Copy className="size-3.5" aria-hidden />, disabled: !!paneNote, note: paneNote, run: () => openServerTransfer('copy', selected) });
      if (transferMoveAvailable) entries.push({ label: 'Move to another server…', icon: <ArrowRight className="size-3.5" aria-hidden />, disabled: !!paneNote, note: paneNote, run: () => openServerTransfer('move', selected) });
      return entries;
    }
    const targets = state.selection.includes(item.name) ? selected : [item];
    const multi = targets.length > 1;
    const singleTarget = targets.length === 1 ? targets[0] : null;
    const seen = new Set<string>();
    /** `key` is the block's action slot, which `canUse` and the unavailable note are keyed by; `id` names the action. */
    const add = (key: string, id: string | undefined, label: string, icon: React.ReactNode, fn: (a: PublicActionLike) => void, opts: { note?: string } = {}) => {
      if (!id) return;
      const a = actionOf(id);
      if (!a || seen.has(a.id)) return;
      const note = opts.note ?? actionUnavailable(a, viewCtx);
      if (note) {
        if (!permitted(key)) return;
        seen.add(a.id);
        entries.push({ label, icon, disabled: true, note, run: () => {} });
        return;
      }
      if (!canUse(key)) return;
      seen.add(a.id);
      entries.push({ label, icon, run: () => fn(a) });
    };
    const folder = item.kind === 'dir';
    const folderLink = linkedFolder(item, state.path, state.style);
    const opensFolder = folder || !!folderLink;
    const blocked = windows ? linkBadge(item)?.reason ?? null : null;
    const extractId = actionOf(block.extract)?.id;
    if (!multi) {
      if (opensFolder) {
        entries.push(blocked
          ? { label: 'Open', icon: <Folder className="size-3.5" aria-hidden />, disabled: true, note: blocked, run: () => {} }
          : { label: 'Open', icon: <Folder className="size-3.5" aria-hidden />, run: () => openItem(item) });
      } else {
        add('open', block.open, 'Open', <Eye className="size-3.5" aria-hidden />, a => run(a, item), { note: blocked ?? undefined });
        if (block.previewStream) {
          if (blocked) entries.push({ label: 'Quick preview', icon: <Eye className="size-3.5" aria-hidden />, disabled: true, note: blocked, run: () => {} });
          else if (canUse('previewStream')) entries.push({ label: 'Quick preview', icon: <Eye className="size-3.5" aria-hidden />, run: () => { setSheet({ item, mode: 'preview' }); setSheetText(null); setSheetHash(null); } });
        }
        add('preview', block.preview, 'Preview', <Eye className="size-3.5" aria-hidden />, a => run(a, item), { note: blocked ?? undefined });
      }
      entries.push({ label: 'Details', icon: <Info className="size-3.5" aria-hidden />, run: () => { setSheet({ item, mode: 'details' }); setSheetText(null); setSheetHash(null); } });
      if (opensFolder && block.folderSize) {
        entries.push(blocked
          ? { label: 'Folder size', icon: <MoreVertical className="size-3.5" aria-hidden />, disabled: true, note: blocked, run: () => {} }
          : { label: 'Folder size', icon: <MoreVertical className="size-3.5" aria-hidden />, run: () => { void showFolderSize(joinPath(state.path, item.name, state.style)); } });
      }
      if (!opensFolder) {
        add('edit', block.edit, 'Edit', <Pencil className="size-3.5" aria-hidden />, a => run(a, item), { note: blocked ?? undefined });
        add('download', block.download, 'Download', <Download className="size-3.5" aria-hidden />, () => { void download(item); }, { note: blocked ?? undefined });
      }
      add('rename', block.rename, 'Rename', <Pencil className="size-3.5" aria-hidden />, () => setPrompt({ kind: 'rename', item, value: item.name }));
      if (windows && capabilities?.acl && block.acl) {
        const aclIds = ['acl_add', 'acl_remove', 'acl_inheritance', 'acl_owner'];
        const usable = aclIds.filter(id => canUse(id));
        if (usable.length) {
          const link = item.kind === 'link' || !!item.link;
          entries.push({
            label: 'Permissions…', icon: <Settings className="size-3.5" aria-hidden />,
            disabled: link, note: link ? 'Permissions cannot be changed through a link or junction' : undefined,
            run: () => { if (!link) setAclDialog({ item }); },
          });
        } else if (aclIds.some(id => permitted(id))) {
          entries.push({ label: 'Permissions…', icon: <Settings className="size-3.5" aria-hidden />, disabled: true, note: 'You do not have permission to change permissions here.', run: () => {} });
        }
      }
    }
    if (opensFolder && state.clipboard?.names.length && canPaste && !blocked) {
      entries.push({ label: 'Paste into', icon: <Clipboard className="size-3.5" aria-hidden />, run: () => { void pasteClipboard(joinPath(state.path, item.name, state.style)); } });
    }
    add('copy', block.copy, 'Copy to…', <Copy className="size-3.5" aria-hidden />, () => openTransfer('copy', targets));
    add('move', block.move, 'Move to…', <ArrowRight className="size-3.5" aria-hidden />, () => openTransfer('move', targets));
    if (transferCopyAvailable || transferMoveAvailable) {
      const problem = transferSelectionProblem(targets) ?? undefined;
      if (transferCopyAvailable) entries.push({ label: 'Copy to another server…', icon: <Copy className="size-3.5" aria-hidden />, disabled: !!problem, note: problem, run: () => openServerTransfer('copy', targets) });
      if (transferMoveAvailable) entries.push({ label: 'Move to another server…', icon: <ArrowRight className="size-3.5" aria-hidden />, disabled: !!problem, note: problem, run: () => openServerTransfer('move', targets) });
    }
    for (const id of block.actions ?? []) {
      // POSIX ownership, the interactive terminal and link creation have no Windows equivalent in this phase. The ACL
      // edit actions are offered through the single "Permissions…" entry above, not one row each.
      if (/^acl_/i.test(id)) continue;
      if (windows && (id === 'chmod' || id === 'chown' || id === 'chgrp' || id === 'terminal' || /link/i.test(id))) continue;
      const a = actionOf(id);
      if (!a || (archiveAction && a.id === archiveAction.id)) continue;
      if (multi) continue;
      if (extractId && a.id === extractId) {
        if (folder || !isArchiveName(item.name)) continue;
        if (windows && !archiveFormatForName(item.name)) {
          if (permitted(id)) entries.push({ label: a.label, icon: <MoreVertical className="size-3.5" aria-hidden />, disabled: true, note: 'Only .zip, .tar and .tar.gz archives can be extracted on Windows', run: () => {} });
          continue;
        }
      }
      const note = actionUnavailable(a, viewCtx) ?? undefined;
      if (note) {
        if (!permitted(id)) continue;
        entries.push({ label: a.label, icon: <MoreVertical className="size-3.5" aria-hidden />, disabled: true, note, run: () => {} });
      } else if (id === 'chmod') entries.push({ label: a.label, icon: <MoreVertical className="size-3.5" aria-hidden />, run: () => setPrompt({ kind: 'chmod', item, value: item.mode ?? '644', recursive: false }) });
      else if (id === 'chown') entries.push({ label: a.label, icon: <MoreVertical className="size-3.5" aria-hidden />, run: () => setPrompt({ kind: 'chown', item, value: `${item.owner ?? ''}:${item.group ?? ''}`, recursive: false }) });
      else if (id === 'chgrp') entries.push({ label: a.label, icon: <MoreVertical className="size-3.5" aria-hidden />, run: () => setPrompt({ kind: 'chgrp', item, value: item.group ?? '', recursive: false }) });
      else if (canUse(id)) entries.push({ label: a.label, icon: <MoreVertical className="size-3.5" aria-hidden />, run: () => run(a, item) });
    }
    if (archiveAction) {
      const note = actionUnavailable(archiveAction, viewCtx);
      if (note) {
        if (permitted('archive')) entries.push({ label: 'Create archive', icon: <Archive className="size-3.5" aria-hidden />, disabled: true, note, run: () => {} });
      } else if (canUse('archive')) {
        entries.push({ label: 'Create archive', icon: <Archive className="size-3.5" aria-hidden />, run: () => openArchivePrompt(targets) });
      }
    }
    const downloadArchiveAction = actionOf('download_archive');
    if (downloadArchiveAction) {
      const note = actionUnavailable(downloadArchiveAction, viewCtx);
      if (note) {
        if (ui.allowed(downloadArchiveAction)) entries.push({ label: 'Download as archive', icon: <Download className="size-3.5" aria-hidden />, disabled: true, note, run: () => {} });
      } else if (ui.allowed(downloadArchiveAction)) {
        entries.push({ label: 'Download as archive', icon: <Download className="size-3.5" aria-hidden />, run: () => { void downloadArchive(targets); } });
      }
    }
    add('delete', block.delete, 'Delete', <Trash2 className="size-3.5 text-destructive" aria-hidden />, a => run(a, singleTarget, { recursive: true }));
    return entries;
  };
  if (!ui.loadDataset || !serverId || !widgetType) {
    return <div className="p-2 text-xs text-muted-foreground">This browser needs a widget on a server.</div>;
  }

  const compact = size === 'sm';
  const showSidebar = !compact && !!roots.length && (fill ? true : size !== 'xs');
  const crumbs = breadcrumbs(state.path, state.style, roots);
  const space = listingSpace(listing);
  const sheetBadge = sheet && windows ? linkBadge(sheet.item) : null;
  const sheetBlocked = sheetBadge && !sheetBadge.usable ? sheetBadge.reason ?? 'The link cannot be followed.' : null;
  const anyUpload = uploads.some(u => u.status === 'uploading' || u.status === 'queued');

  return (
    <div
      ref={rootRef}
      data-files-block=""
      className="@container flex min-h-0 flex-1 flex-col gap-2"
      onPointerDownCapture={() => claimActiveFilesBlock(blockId)}
      onFocusCapture={() => claimActiveFilesBlock(blockId)}
      onKeyDown={onKeyDown}
      tabIndex={-1}
    >
      {/* Toolbar: navigation, path, sort/filter, hidden, look and the actions this person may use. */}
      <div className="flex shrink-0 flex-wrap items-center gap-1">
        <button type="button" className={`${iconButtonClass} shrink-0`} title="Back" aria-label="Back" disabled={state.index <= 0} onClick={() => dispatch({ type: 'back' })}><ArrowLeft className="size-3.5" aria-hidden /></button>
        <button type="button" className={`${iconButtonClass} shrink-0`} title="Forward" aria-label="Forward" disabled={state.index >= state.history.length - 1} onClick={() => dispatch({ type: 'forward' })}><ArrowRight className="size-3.5" aria-hidden /></button>
        <button type="button" className={`${iconButtonClass} shrink-0`} title="Up one folder" aria-label="Up one folder" disabled={windows ? isDrivesPath(state.path) : state.path === '/'} onClick={goUp}><ArrowUp className="size-3.5" aria-hidden /></button>
        <button type="button" className={`${iconButtonClass} shrink-0`} title="Reload" aria-label="Reload" onClick={() => void load(true)} disabled={loading}><RefreshCw className={`size-3.5 ${loading ? 'animate-spin motion-reduce:animate-none' : ''}`} aria-hidden /></button>
        <div className="mx-1 flex w-full min-w-0 flex-wrap items-center gap-1 text-xs @md:w-auto @md:flex-1 @md:basis-56 @md:flex-nowrap">
          {crumbs.map((c, i) => (
            <span key={c.path} className="flex min-w-0 shrink items-center gap-1">
              {i > 0 && <span className="text-muted-foreground">{windows ? '\\' : '/'}</span>}
              <button type="button" className="min-w-0 max-w-[12rem] truncate rounded px-1 py-0.5 hover:bg-muted" onClick={() => navigate(c.path)} title={c.path || (windows ? 'This PC' : '/')}>{c.name}</button>
            </span>
          ))}
          <input
            className={`${inputClass} min-w-0 flex-1 basis-28 @md:!w-40 @md:flex-none`}
            aria-label="Path"
            placeholder={windows ? 'C:\\Users\\you' : undefined}
            value={pathDraft}
            onChange={e => setPathDraft(e.target.value)}
            onKeyDown={e => {
              if (e.key !== 'Enter') return;
              e.preventDefault();
              e.stopPropagation();
              const draft = pathDraft.trim();
              if (windows && !draft) { navigate(DRIVES_PATH); return; }
              const problem = pathProblem(draft, state.style);
              if (problem) { setNotice(problem); return; }
              navigate(draft);
            }}
          />
        </div>
        <button type="button" className={`${toolbarButtonClass('small', 'outline')} shrink-0`} title="Copy the selection" aria-label="Copy the selection" disabled={!state.selection.length} onClick={() => dispatch({ type: 'setClipboard', names: state.selection, source: state.path, mode: 'copy' })}><Clipboard className="size-3.5" aria-hidden /><span className="hidden @[36rem]:inline">Copy</span></button>
        {((block.copy || block.move) && (canUse('copy') || canUse('move') || noteFor('copy') || noteFor('move'))) && <button type="button" className={`${toolbarButtonClass('small', 'outline')} shrink-0`} title={(!canPaste && (noteFor('copy') ?? noteFor('move'))) || 'Paste into this folder'} aria-label="Paste into this folder" disabled={!canPaste} onClick={() => { void pasteClipboard(); }}><Clipboard className="size-3.5" aria-hidden /><span className="hidden @[36rem]:inline">Paste</span></button>}
        {transferCopyAvailable && <button type="button" className={`${toolbarButtonClass('small', 'outline')} shrink-0`} title={transferSelectionNote ?? 'Copy the selection to another server'} aria-label="Copy to another server…" disabled={!state.selection.length || !!transferSelectionNote} onClick={() => openServerTransfer('copy', selected)}><Copy className="size-3.5" aria-hidden /><span className="hidden @[48rem]:inline">Copy to another server…</span></button>}
        {transferMoveAvailable && <button type="button" className={`${toolbarButtonClass('small', 'outline')} shrink-0`} title={transferSelectionNote ?? 'Move the selection to another server'} aria-label="Move to another server…" disabled={!state.selection.length || !!transferSelectionNote} onClick={() => openServerTransfer('move', selected)}><ArrowRight className="size-3.5" aria-hidden /><span className="hidden @[48rem]:inline">Move to another server…</span></button>}
        {block.upload && showAction('upload') && <button type="button" className={`${toolbarButtonClass('small', 'outline')} shrink-0`} disabled={!canUse('upload')} title={noteFor('upload') ?? undefined} onClick={() => fileInput.current?.click()}><Upload className="size-3.5" aria-hidden /> Upload</button>}
        {block.newFolder && showAction('newFolder') && <button type="button" className={`${toolbarButtonClass('small', 'outline')} shrink-0`} disabled={!canUse('newFolder')} title={noteFor('newFolder') ?? undefined} onClick={() => setPrompt({ kind: 'newFolder', value: 'New folder' })}><FolderPlus className="size-3.5" aria-hidden /> Folder</button>}
        {block.newFile && showAction('newFile') && <button type="button" className={`${toolbarButtonClass('small', 'outline')} shrink-0`} disabled={!canUse('newFile')} title={noteFor('newFile') ?? undefined} onClick={() => setPrompt({ kind: 'newFile', value: 'New file' })}><FilePlus className="size-3.5" aria-hidden /> File</button>}
        {block.search && <button type="button" className={`${toolbarButtonClass('small', 'outline')} shrink-0`} onClick={() => setSearchOpen(true)}><Search className="size-3.5" aria-hidden /> Search</button>}
        <button type="button" className={`${iconButtonClass} shrink-0`} title="Select all" aria-label="Select all" onClick={() => dispatch({ type: 'selectAll', order })}><Check className="size-3.5" aria-hidden /></button>
        <button type="button" className={`${iconButtonClass} shrink-0`} title={state.look === 'list' ? 'Grid' : 'List'} aria-label={state.look === 'list' ? 'Grid' : 'List'} onClick={() => dispatch({ type: 'look', look: state.look === 'list' ? 'grid' : 'list' })}>{state.look === 'list' ? <Grid2X2 className="size-3.5" aria-hidden /> : <List className="size-3.5" aria-hidden />}</button>
        {block.folderSize && <button type="button" className={`${iconButtonClass} shrink-0`} title="More actions" aria-label="More actions" onClick={e => setToolbarMenu({ x: e.clientX, y: e.clientY })}><MoreVertical className="size-3.5" aria-hidden /></button>}
      </div>
      <div className="flex shrink-0 flex-wrap items-center gap-1 md:flex-nowrap">
        <label className="flex shrink-0 items-center gap-1 text-xs"><input type="checkbox" checked={state.showHidden} onChange={() => dispatch({ type: 'toggleHidden' })} /> Hidden</label>
        <select className={`${inputClass} !w-auto shrink-0`} value={state.sort} aria-label="Sort by" onChange={e => dispatch({ type: 'sort', sort: e.target.value as 'name' | 'size' | 'modified' | 'type' })}>
          <option value="name">Name</option><option value="size">Size</option><option value="modified">Modified</option><option value="type">Type</option>
        </select>
        <label className="flex shrink-0 items-center gap-1 text-xs"><input type="checkbox" checked={state.direction === 'desc'} onChange={() => dispatch({ type: 'sort', sort: state.sort })} /> Desc</label>
        <input className={`${inputClass} min-w-[8rem] flex-1 md:!w-44 md:flex-none`} placeholder="Filter…" value={state.filter} onChange={e => dispatch({ type: 'filter', value: e.target.value })} aria-label="Filter by name" />
      </div>
      {elevated && <div role="status" className="shrink-0 rounded border border-amber-400 bg-amber-50 px-2 py-1 text-xs font-medium text-amber-900 dark:border-amber-700 dark:bg-amber-950/40 dark:text-amber-200">Elevated: actions run through the service account and ask for confirmation.</div>}
      {bootPath && <div role="status" className="shrink-0 rounded border border-amber-400 bg-amber-50 px-2 py-1 text-xs font-medium text-amber-900 dark:border-amber-700 dark:bg-amber-950/40 dark:text-amber-200">{BOOT_BANNER}</div>}
      {unraidKind === 'array' && (
        <div role="status" className="shrink-0 rounded border border-amber-300 bg-amber-50 px-2 py-1 text-xs text-amber-900 dark:border-amber-800 dark:bg-amber-950/40 dark:text-amber-200">
          Listing or searching an individual array disk spins it up.
        </div>
      )}
      {unraidKind === 'boot' && !bootPath && (
        <div role="status" className="shrink-0 rounded border border-amber-300 bg-amber-50 px-2 py-1 text-xs text-amber-900 dark:border-amber-800 dark:bg-amber-950/40 dark:text-amber-200">
          This is the Unraid flash drive (FAT32): permissions and ownership cannot be changed, files over 4 GB do not fit, and editing config files can make the server fail to boot. Reading it needs the administrator account.
        </div>
      )}
      {state.clipboard && (
        <div className="flex shrink-0 items-center gap-2 rounded border border-primary/30 bg-primary/10 px-2 py-1 text-xs text-primary">
          <Scissors className="size-3" aria-hidden /> {state.clipboard.mode === 'cut' ? 'Cut' : 'Copied'} {state.clipboard.names.length} item{state.clipboard.names.length === 1 ? '' : 's'} from {state.clipboard.source}
          <button type="button" className="ml-auto rounded p-0.5 hover:bg-primary/20" aria-label="Clear clipboard" onClick={() => dispatch({ type: 'clearClipboard' })}><X className="size-3" aria-hidden /></button>
        </div>
      )}
      {notice && (
        <div role="status" className="shrink-0 rounded border border-amber-300 bg-amber-50 px-2 py-1 text-xs text-amber-900 dark:border-amber-800 dark:bg-amber-950/40 dark:text-amber-200">
          <span className="break-words">{withServiceAccountHint(notice, config.account, serviceVariantsAllowed)}</span>
          <button type="button" className="ml-2 underline" onClick={() => setNotice(null)}>dismiss</button>
          {noticeDetail && (
            <details className="mt-1">
              <summary className="cursor-pointer underline">Details</summary>
              <pre className="mt-1 max-h-40 overflow-auto whitespace-pre-wrap break-words rounded bg-amber-100/60 p-1 text-[11px] dark:bg-amber-900/30">{noticeDetail}</pre>
            </details>
          )}
        </div>
      )}
      {error && <div role="alert" className="shrink-0 rounded border border-destructive/30 bg-destructive/10 px-2 py-1 text-xs text-destructive">{error}</div>}

      <div className="flex min-h-0 flex-1 gap-2">
        {showSidebar && (
          <aside className="hidden w-40 shrink-0 flex-col gap-1 overflow-y-auto border-r border-border pr-2 text-xs md:flex">
            <div className="px-1 font-medium text-muted-foreground">Places</div>
            {bootMode && capabilities?.unraid && (
              <button type="button" className={`flex items-center gap-1 rounded px-1 py-0.5 text-left hover:bg-muted ${state.path === '/boot' ? 'bg-muted font-medium' : ''}`} onClick={() => navigate('/boot')} title="/boot">
                <Folder className="size-3.5 shrink-0" aria-hidden /><span className="truncate">Flash (/boot)</span>
              </button>
            )}
            {bookmarks.map(path => (
              <button key={path} type="button" className={`flex items-center gap-1 rounded px-1 py-0.5 text-left hover:bg-muted ${normalizePath(path, state.style) === state.path ? 'bg-muted font-medium' : ''}`} onClick={() => navigate(path)} title={path}>
                <Folder className="size-3.5 shrink-0" aria-hidden /><span className="truncate">{path}</span>
              </button>
            ))}
            {recent.length > 0 && <div className="mt-2 px-1 font-medium text-muted-foreground">Recent</div>}
            {recent.map(path => (
              <button key={`recent-${path}`} type="button" className={`flex items-center gap-1 rounded px-1 py-0.5 text-left hover:bg-muted ${normalizePath(path, state.style) === state.path ? 'bg-muted font-medium' : ''}`} onClick={() => navigate(path)} title={path}>
                <Folder className="size-3.5 shrink-0" aria-hidden /><span className="truncate">{path}</span>
              </button>
            ))}
            {roots.map(r => {
              const Icon = isFolderRoot(r, state.style) ? Folder : DRIVE_ICON[r.drive ?? 'unknown'] ?? HardDrive;
              return (
                <button key={r.path} type="button" className={`flex items-center gap-1 rounded px-1 py-0.5 text-left hover:bg-muted ${normalizePath(r.path, state.style) === state.path ? 'bg-muted font-medium' : ''}`}
                  onClick={() => navigate(r.path)} title={r.label ? `${r.path} (${r.label})` : r.path}>
                  <Icon className="size-3.5 shrink-0" aria-hidden /><span className="truncate">{r.name}</span>
                </button>
              );
            })}
          </aside>
        )}
        <div
          ref={gridRef}
          role={state.look === 'grid' ? 'grid' : 'treegrid'}
          aria-label={block.label ?? 'Files'}
          aria-multiselectable
          tabIndex={0}
          className={`min-h-0 flex-1 overflow-auto rounded border border-border outline-none focus-visible:ring-2 focus-visible:ring-primary ${state.look === 'grid' ? 'grid grid-cols-2 gap-2 p-2 sm:grid-cols-3 md:grid-cols-4' : ''}`}
          onClick={e => {
            if ((e.target as HTMLElement).closest('[data-name]')) return;
            gridRef.current?.focus();
            dispatch({ type: 'clearSelection' });
          }}
          onContextMenu={e => {
            if ((e.target as HTMLElement).closest('[data-name]')) return;
            e.preventDefault();
            gridRef.current?.focus();
            setMenu({ x: Math.max(8, Math.min(e.clientX, window.innerWidth - 180)), y: Math.max(8, Math.min(e.clientY, window.innerHeight - 360)) });
          }}
          onDragOver={e => { if (canUse('upload') && e.dataTransfer.types.includes('Files')) { e.preventDefault(); setDragOver('pane'); } }}
          onDragLeave={() => setDragOver(null)}
          onDrop={e => { if (e.dataTransfer.files?.length) { e.preventDefault(); if (!canUse('upload')) { setNotice('You do not have permission to upload files here.'); return; } setDragOver(null); addFiles(e.dataTransfer.files); } }}
          onPaste={e => {
            const files = e.clipboardData?.files;
            if (!files?.length) return;
            e.preventDefault();
            if (!canUse('upload')) { setNotice('You do not have permission to upload files here.'); return; }
            addFiles(files);
          }}
        >
          {drivesView ? (
            <div className="col-span-full grid grid-cols-1 gap-2 p-2 sm:grid-cols-2 @lg:grid-cols-3">
              {roots.length ? roots.map(root => {
                const folder = isFolderRoot(root, state.style);
                const Icon = folder ? Folder : DRIVE_ICON[root.drive ?? 'unknown'] ?? HardDrive;
                const label = root.label?.trim() ?? '';
                const kind = folder ? 'Folder shortcut' : driveKindLabel(root.drive);
                const usage = rootUsage(root);
                return (
                  <button
                    key={root.path}
                    type="button"
                    aria-label={`${root.name} ${label || kind}`}
                    title={root.path}
                    className="flex min-w-0 items-center gap-2 rounded border border-border p-2 text-left text-xs hover:bg-muted focus-visible:ring-2 focus-visible:ring-primary"
                    onClick={() => navigate(root.path)}
                  >
                    <Icon className="size-5 shrink-0 text-primary" aria-hidden />
                    <span className="min-w-0 flex-1">
                      <span className="block truncate font-medium">{root.name}{label ? ` · ${label}` : ''}</span>
                      <span className="block truncate text-[10px] text-muted-foreground">{kind}</span>
                      {usage && (
                        <>
                          <span className="mt-1 block h-1 overflow-hidden rounded bg-muted"><span className="block h-full bg-primary" style={{ width: `${usage.percent}%` }} /></span>
                          <span className="block truncate text-[10px] text-muted-foreground">{usage.text}</span>
                        </>
                      )}
                    </span>
                  </button>
                );
              }) : <div className="col-span-full p-3 text-xs text-muted-foreground">No drives are configured.</div>}
            </div>
          ) : (
            <>
              {!shown.length && !error && (loading || !listing
                ? <div className="flex items-center gap-2 p-3 text-xs text-muted-foreground"><Loader2 className="size-3.5 animate-spin motion-reduce:animate-none" aria-hidden /> Loading…</div>
                : <div className="p-3 text-xs text-muted-foreground">This folder is empty.</div>)}
              {shown.map(item => {
                const link = windows ? linkBadge(item) : null;
                const blockedLink = !!link && !link.usable;
                const opensFolder = item.kind === 'dir' || !!linkedFolder(item, state.path, state.style);
                const Icon = link ? (blockedLink ? Unplug : Link2) : KIND_ICON[item.kind] ?? File;
                const isSel = state.selection.includes(item.name);
                const badges = (
                  <>
                    {link && (
                      <span className={`inline-flex items-center gap-0.5 rounded px-1 text-[10px] ${blockedLink ? 'bg-destructive/10 text-destructive' : 'bg-muted text-muted-foreground'}`} title={link.title}>
                        <Link2 className="size-2.5" aria-hidden />{link.text}{blockedLink ? ' · won’t open' : ''}
                      </span>
                    )}
                    {windows && attributeBadges(item).map(attr => (
                      <span key={attr.key} title={attr.title} className="rounded bg-muted px-1 text-[10px] text-muted-foreground">{attr.key}</span>
                    ))}
                    {item.mount && <span className="rounded bg-muted px-1 text-[10px] text-muted-foreground">mount</span>}
                    {item.kind === 'link' && item.broken && !item.link && <span className="rounded bg-destructive/10 px-1 text-[10px] text-destructive">broken</span>}
                    {item.invalid && !item.link && <span className="rounded bg-destructive/10 px-1 text-[10px] text-destructive" title="This name is not valid UTF-8. The exact bytes are in name_b64; rename it on the host before using it here.">invalid UTF-8</span>}
                    {item.kind !== 'dir' && item.kind !== 'file' && !item.link && <span className="rounded bg-muted px-1 text-[10px] text-muted-foreground">{KIND_LABEL[item.kind] ?? item.kind}</span>}
                  </>
                );
                return (
                  <div
                    key={item.name}
                    data-name={item.name}
                    role="row"
                    aria-selected={isSel}
                    aria-disabled={blockedLink || undefined}
                    tabIndex={isSel || (!state.selection.length && item === shown[0]) ? 0 : -1}
                    draggable={canUse('move')}
                    onDragStart={e => {
                      if (!canUse('move')) { e.preventDefault(); return; }
                      if (!state.selection.includes(item.name)) dispatch({ type: 'click', name: item.name, order });
                      e.dataTransfer.setData('application/x-bosun-files', item.name);
                      e.dataTransfer.effectAllowed = 'move';
                    }}
                    onDragOver={e => { if (canUse('move') && opensFolder) { e.preventDefault(); setDragOver(item.name); } }}
                    onDragLeave={() => setDragOver(null)}
                    onDrop={e => { if (opensFolder) { e.preventDefault(); e.stopPropagation(); onDropRows(item); } }}
                    onContextMenu={e => {
                      e.preventDefault();
                      e.stopPropagation();
                      if (!state.selection.includes(item.name)) dispatch({ type: 'click', name: item.name, order });
                      setMenu({ x: Math.max(8, Math.min(e.clientX, window.innerWidth - 180)), y: Math.max(8, Math.min(e.clientY, window.innerHeight - 360)), item });
                    }}
                    onClick={e => {
                      e.stopPropagation();
                      gridRef.current?.focus();
                      dispatch({ type: 'click', name: item.name, order, shift: e.shiftKey, meta: e.ctrlKey || e.metaKey });
                    }}
                    onDoubleClick={() => openItem(item)}
                    className={
                      state.look === 'grid'
                        ? `flex cursor-default select-none flex-col items-center gap-1 rounded p-2 text-center outline-none focus-visible:ring-2 focus-visible:ring-primary ${isSel ? 'bg-primary/10 ring-1 ring-primary/40' : 'hover:bg-muted'} ${dragOver === item.name ? 'ring-2 ring-primary' : ''} ${blockedLink ? 'opacity-60' : ''}`
                        : `flex cursor-default select-none items-center gap-2 rounded px-2 py-1 text-xs outline-none focus-visible:ring-2 focus-visible:ring-primary ${isSel ? 'bg-primary/10 ring-1 ring-primary/40' : 'hover:bg-muted'} ${dragOver === item.name ? 'ring-2 ring-primary' : ''} ${blockedLink ? 'opacity-60' : ''}`
                    }
                  >
                    <Icon className={`size-4 shrink-0 ${opensFolder ? 'text-primary' : 'text-muted-foreground'}`} aria-hidden />
                    <span className="min-w-[6rem] flex-1 truncate" title={item.target ? `${item.name} → ${item.target}` : item.name}>{item.name}</span>
                    {state.look === 'list' ? (
                      <>
                        <span className="hidden w-20 shrink-0 items-center gap-1 overflow-hidden @md:flex">{badges}</span>
                        <span className="w-20 shrink-0 text-right tabular-nums text-muted-foreground">{opensFolder ? '' : bytes(item.size)}</span>
                        <span className="hidden w-36 shrink-0 truncate text-muted-foreground @xl:block">{when(item.modified)}</span>
                        <span className="hidden w-24 shrink-0 truncate text-muted-foreground @2xl:block" title={windows ? 'Attributes' : 'Mode'}>{windows ? attributesText(item) : item.mode ?? ''}</span>
                      </>
                    ) : badges}
                  </div>
                );
              })}
              {listing?.truncated && <div className="col-span-full p-2 text-xs text-amber-700 dark:text-amber-300">This folder has more entries than one listing shows; narrow it with the filter.</div>}
            </>
          )}
        </div>
      </div>

      {/* Footer: selection count and free space. */}
      <div className="flex shrink-0 flex-wrap items-center gap-2 text-[11px] text-muted-foreground">
        <span>{drivesView
          ? `${roots.length} drive${roots.length === 1 ? '' : 's'}`
          : state.selection.length ? `${state.selection.length} selected` : `${shown.length} item${shown.length === 1 ? '' : 's'}`}</span>
        {space.free !== undefined && space.total !== undefined && <span>· {bytes(space.free)} free of {bytes(space.total)}</span>}
        {single && <span className="truncate">· {single.kind === 'dir' || linkedFolder(single, state.path, state.style) ? 'folder' : bytes(single.size)}{single.owner ? ` · ${single.owner}` : ''}</span>}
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

      <FilesTransferPanel
        jobs={transfers.jobs} speeds={transfers.speeds} error={transfers.error} nameOf={transferServerName}
        canDeleteSource={id => mayOnServer(FILES_PERMISSIONS.delete, id)}
        canUseServiceAccount={id => mayOnServer(FILES_PERMISSIONS.admin, id)}
        onCancel={transfers.cancel} onDeleteSource={transfers.deleteSource} onDismiss={transfers.dismiss} onClearError={transfers.clearError}
      />

      <input ref={fileInput} type="file" multiple className="hidden" onChange={e => { if (e.target.files?.length) addFiles(e.target.files); e.target.value = ''; }} />

      {sheet && (
        <FilesPortal>
        <div className="fixed inset-0 z-40 flex justify-end bg-black/20" onClick={() => setSheet(null)}>
          <aside className="flex h-full w-full max-w-xl flex-col gap-2 overflow-y-auto border-l border-border bg-card p-4 shadow-xl" onClick={e => e.stopPropagation()}>
            <div className="flex items-center gap-2">
              <h3 className="min-w-0 flex-1 truncate text-sm font-semibold">{sheet.item.name}</h3>
              <button ref={previewCloseRef} type="button" className={iconButtonClass} aria-label="Close preview" onClick={() => setSheet(null)}><X className="size-4" aria-hidden /></button>
            </div>
            <div className="flex flex-wrap gap-1 text-xs">
              {previewAction && (canUse('previewStream') || sheetBlocked) && <button type="button" className={buttonClass} disabled={!!sheetBlocked} title={sheetBlocked ?? undefined} onClick={() => setSheet({ ...sheet, mode: 'preview' })}>Preview</button>}
              <button type="button" className={buttonClass} onClick={() => setSheet({ ...sheet, mode: 'details' })}>Details</button>
              <button type="button" className={buttonClass} onClick={() => void navigator.clipboard?.writeText(joinPath(state.path, sheet.item.name, state.style))}>Copy path</button>
              {previewAction && previewUrl && (canUse('previewStream') || sheetBlocked) && (sheetBlocked
                ? <button type="button" className={buttonClass} disabled title={sheetBlocked}>Open in new tab</button>
                : <a href={previewUrl} target="_blank" rel="noopener noreferrer" className={buttonClass}>Open in new tab</a>)}
              {block.download && (canUse('download') || sheetBlocked) && <button type="button" className={buttonClass} disabled={!!sheetBlocked} title={sheetBlocked ?? undefined} onClick={() => { void download(sheet.item); }}>Download</button>}
              {block.terminal && !windows && canUse('terminal') && <button type="button" className={buttonClass} onClick={() => { const a = actionOf(block.terminal); if (a) run(a, sheet.item); }}>Open terminal here</button>}
            </div>
            {sheet.mode === 'preview' ? (
              <div className="min-h-0 flex-1 overflow-auto rounded border border-border p-2">
                {!previewAction && <p className="text-xs text-muted-foreground">No preview action is configured.</p>}
                {previewError && <p role="alert" className="rounded border border-destructive/30 bg-destructive/10 px-2 py-1 text-xs text-destructive">{previewError}</p>}
                {previewAction && canUse('previewStream') && isImage && previewUrl && !previewError && <img src={previewUrl} alt={sheet.item.name} className="max-h-[70vh] max-w-full object-contain" onError={() => void explainPreviewFailure(previewUrl)} />}
                {previewAction && canUse('previewStream') && isPdf && previewUrl && !previewError && (
                  <>
                    {pdfMode === 'fallback' ? (
                      <PdfPreviewFallback
                        name={sheet.item.name}
                        size={sheet.item.size}
                        openHref={previewUrl}
                        onDownload={block.download && canUse('download') ? () => { void download(sheet.item); } : undefined}
                      />
                    ) : (
                      <>
                        {!pdfLoaded && <p role="status" className="mb-1 text-xs text-muted-foreground">Loading PDF…</p>}
                        {pdfBlobUrl && (
                          <iframe
                            ref={pdfFrameRef}
                            src={pdfBlobUrl}
                            title={sheet.item.name}
                            className="h-[70vh] w-full"
                            onLoad={onPdfFrameLoad}
                            onPointerDown={() => { pdfFrameInteracted.current = true; }}
                            onError={() => { setPdfError(true); setPdfMode('fallback'); }}
                          />
                        )}
                      </>
                    )}
                    <PdfPreviewHint failed={pdfError} />
                  </>
                )}
                {previewAction && canUse('previewStream') && isArchive && archiveItems && <ul className="space-y-0.5 text-xs">{archiveItems.map(x => <li key={x.name} className="flex gap-2"><span className="min-w-0 flex-1 truncate">{x.name}</span><span className="text-muted-foreground">{bytes(x.size)}</span></li>)}</ul>}
                {previewAction && canUse('previewStream') && !isImage && !isPdf && !isArchive && (sheetBusy ? <p className="text-xs text-muted-foreground">Loading…</p> : <pre className="whitespace-pre-wrap break-words text-xs">{sheetText ?? ''}</pre>)}
              </div>
            ) : (
              <dl className="grid grid-cols-[8rem_1fr] gap-1 text-xs">
                <dt className="text-muted-foreground">Path</dt><dd className="break-all">{joinPath(state.path, sheet.item.name, state.style)}</dd>
                <dt className="text-muted-foreground">Kind</dt><dd>{sheet.item.kind}</dd>
                <dt className="text-muted-foreground">Size</dt><dd>{bytes(sheet.item.size)}</dd>
                <dt className="text-muted-foreground">Changed</dt><dd>{when(sheet.item.modified)}</dd>
                {windows ? (
                  <>
                    <dt className="text-muted-foreground">Attributes</dt>
                    <dd className="flex flex-wrap items-center gap-1">
                      {attributeBadges(sheet.item).length
                        ? attributeBadges(sheet.item).map(attr => <span key={attr.key} title={attr.title} className="rounded bg-muted px-1 text-[10px]">{attr.key} <span className="text-muted-foreground">{attr.title}</span></span>)
                        : '—'}
                    </dd>
                    {sheet.item.link && <><dt className="text-muted-foreground">Link</dt><dd>{linkBadge(sheet.item)?.text ?? sheet.item.link}{sheetBlocked ? ` · won’t open: ${sheetBlocked}` : ''}</dd></>}
                    {block.acl && loadDataset && (
                      <div className="col-span-2 mt-1 rounded border border-border p-2">
                        <div className="mb-1 flex items-center gap-2 text-xs font-semibold">
                          <span>Security</span>
                          {aclBusy && <Loader2 className="size-3 animate-spin motion-reduce:animate-none" aria-label="Reading permissions" />}
                          {acl && !sheetBlocked && ['acl_add', 'acl_remove', 'acl_inheritance', 'acl_owner'].some(id => canUse(id)) && (
                            <button type="button" className="ml-auto text-[11px] font-normal underline" onClick={() => setAclDialog({ item: sheet.item })}>Edit permissions…</button>
                          )}
                        </div>
                        {aclError && <p role="alert" className="text-xs text-destructive">{aclError}</p>}
                        {!aclError && acl && (
                          <>
                            <p className="text-xs"><span className="text-muted-foreground">Owner</span> {acl.owner || '—'} <span className="ml-2 text-muted-foreground">Group</span> {acl.group || '—'}</p>
                            <p className="text-xs"><span className="text-muted-foreground">Inheritance</span> {acl.inheritance ? 'enabled' : 'disabled'}{acl.protected ? ' (inheritance blocked)' : ''}</p>
                            {acl.aces?.length ? (
                              <ul className="mt-1 space-y-1">
                                {acl.aces.map((ace, i) => (
                                  <li key={`${ace.principal}-${i}`} className="rounded bg-muted/50 px-1.5 py-1 text-[11px]">
                                    <span className="font-medium">{ace.principal || '—'}</span>
                                    <span className={`ml-1 rounded px-1 ${ace.type === 'deny' ? 'bg-destructive/15 text-destructive' : 'bg-emerald-500/15 text-emerald-700 dark:text-emerald-300'}`}>{ace.type}</span>
                                    <span className="ml-1">{Array.isArray(ace.rights) ? ace.rights.join(', ') : String(ace.rights ?? 'Special')}</span>
                                    <span className="ml-1 text-muted-foreground">mask {ace.mask}</span>
                                    {ace.inherited && <span className="ml-1 text-muted-foreground">inherited</span>}
                                    {Array.isArray(ace.appliesTo) && ace.appliesTo.length ? <span className="ml-1 text-muted-foreground">({ace.appliesTo.join(', ')})</span> : null}
                                  </li>
                                ))}
                              </ul>
                            ) : <p className="mt-1 text-xs text-muted-foreground">No access rules.</p>}
                            <p className="mt-1 text-[10px] text-muted-foreground">Use Permissions… to change these rules.</p>
                          </>
                        )}
                        {!aclBusy && !acl && !aclError && <p className="text-xs text-muted-foreground">Reading permissions…</p>}
                      </div>
                    )}
                  </>
                ) : (
                  <>
                    <dt className="text-muted-foreground">Mode</dt><dd>{sheet.item.mode ?? ''}</dd>
                    <dt className="text-muted-foreground">Owner</dt><dd>{sheet.item.owner ?? ''}{sheet.item.group ? `:${sheet.item.group}` : ''}</dd>
                  </>
                )}
                {sheet.item.target && <><dt className="text-muted-foreground">Link target</dt><dd className="break-all">{sheet.item.target}</dd></>}
                <dt className="text-muted-foreground">MIME</dt><dd>{mimeGuess(sheet.item.name)}</dd>
                <dt className="text-muted-foreground">SHA-256</dt><dd className="break-all">{sheetHash ?? <button type="button" className="underline" onClick={() => { setSheetBusy(true); void ui.loadDataset?.('read', { ...argsFor(), path: joinPath(state.path, sheet.item.name, state.style), maxKb: String(configured('maxEditKb') ?? 256) }).then(r => { if (r.ok) setSheetHash(String((r.data as FileReadResult)?.sha256 ?? '')); }).finally(() => setSheetBusy(false)); }}>Compute</button>}</dd>
              </dl>
            )}
          </aside>
        </div>
        </FilesPortal>
      )}

      {searchOpen && (
        <FilesPortal>
        <div className="fixed inset-0 z-50 flex items-start justify-center bg-black/30 p-4" onClick={() => setSearchOpen(false)}>
          <div className="mt-10 w-full max-w-2xl rounded-lg border border-border bg-card p-4 shadow-xl" onClick={e => e.stopPropagation()}>
            <div className="flex items-center gap-2">
              <h3 className="min-w-0 flex-1 truncate text-sm font-semibold">Search below {state.path}</h3>
              <button type="button" className={iconButtonClass} aria-label="Close search" onClick={() => setSearchOpen(false)}><X className="size-4" aria-hidden /></button>
            </div>
            <div className="mt-2 flex flex-wrap items-center gap-1">
              <input autoFocus className={`${inputClass} min-w-[12rem] flex-1`} placeholder="Search names…" value={searchQuery} onChange={e => setSearchQuery(e.target.value)}
                onKeyDown={e => { if (e.key === 'Enter') { e.preventDefault(); e.stopPropagation(); void runSearch(); } }} aria-label="Search names" />
              <select className={`${inputClass} !w-auto`} value={searchKind} onChange={e => setSearchKind(e.target.value as 'any' | 'file' | 'dir' | 'link')} aria-label="Search kind">
                <option value="any">Any kind</option><option value="file">Files</option><option value="dir">Folders</option><option value="link">Links</option>
              </select>
              <label className="flex items-center gap-1 text-[11px] text-muted-foreground">Min KB
                <input className={`${inputClass} !w-20`} type="number" min="0" step="1" value={searchMinKb} onChange={e => setSearchMinKb(e.target.value)} aria-label="Minimum size in KB" />
              </label>
              <label className="flex items-center gap-1 text-[11px] text-muted-foreground">Max KB
                <input className={`${inputClass} !w-20`} type="number" min="0" step="1" value={searchMaxKb} onChange={e => setSearchMaxKb(e.target.value)} aria-label="Maximum size in KB" />
              </label>
              <label className="flex items-center gap-1 text-[11px] text-muted-foreground">Newer than
                <input className={`${inputClass} !w-20`} type="number" min="0" step="1" value={searchDays} onChange={e => setSearchDays(e.target.value)} aria-label="Modified within days" /> days
              </label>
              <button type="button" className={buttonClass} onClick={() => void runSearch()} disabled={searchBusy}>{searchBusy ? 'Searching…' : 'Search'}</button>
            </div>
            {searchError && <div role="alert" className="mt-2 rounded border border-destructive/30 bg-destructive/10 px-2 py-1 text-xs text-destructive">{searchError}</div>}
            <div className="mt-3 max-h-[60vh] overflow-auto rounded border border-border">
              {searchBusy && <p className="p-3 text-xs text-muted-foreground">Searching…</p>}
              {!searchBusy && searchResults && !searchResults.length && <p className="p-3 text-xs text-muted-foreground">No matches.</p>}
              {!searchBusy && searchResults?.map((r, i) => (
                <button key={r.path ?? `${r.name}-${i}`} type="button" className="flex w-full items-center gap-2 border-b border-border px-2 py-1 text-left text-xs last:border-0 hover:bg-muted"
                  onClick={() => { const p = r.path ?? joinPath(state.path, r.name); setPendingSelect({ path: parentPath(p, state.style), name: r.name }); navigate(parentPath(p, state.style)); setSearchOpen(false); }}>
                  {r.kind === 'dir' ? <Folder className="size-3.5 shrink-0 text-primary" aria-hidden /> : <File className="size-3.5 shrink-0 text-muted-foreground" aria-hidden />}
                  <span className="min-w-0 flex-1 truncate" title={r.path ?? r.name}>{r.name}</span>
                  <span className="max-w-[45%] truncate text-muted-foreground" title={r.path ?? ''}>{r.path ? parentPath(r.path, state.style) : ''}</span>
                </button>
              ))}
            </div>
            <p className="mt-2 text-[11px] text-muted-foreground">Search matches names below this folder. Choosing a result opens its containing folder.</p>
          </div>
        </div>
        </FilesPortal>
      )}

      {sizeSheet && (
        <FilesPortal>
        <div className="fixed inset-0 z-50 flex items-start justify-center bg-black/30 p-4" onClick={() => setSizeSheet(null)}>
          <div className="mt-10 w-full max-w-xl rounded-lg border border-border bg-card p-4 shadow-xl" onClick={e => e.stopPropagation()}>
            <div className="flex items-center gap-2">
              <h3 className="min-w-0 flex-1 truncate text-sm font-semibold">Folder size: {sizeSheet.path}</h3>
              <button type="button" className={iconButtonClass} aria-label="Close folder size" onClick={() => setSizeSheet(null)}><X className="size-4" aria-hidden /></button>
            </div>
            <p className="mt-1 text-xs text-muted-foreground">Total {bytes(sizeSheet.items.reduce((n, i) => n + (i.size ?? 0), 0))} in the items shown.</p>
            <ul className="mt-3 max-h-[60vh] space-y-0.5 overflow-auto rounded border border-border p-2 text-xs">
              {sizeSheet.items.map(i => (
                <li key={i.path ?? i.name} className="flex gap-2"><span className="min-w-0 flex-1 truncate" title={i.path ?? i.name}>{i.name}</span><span className="text-muted-foreground">{bytes(i.size)}</span></li>
              ))}
              {!sizeSheet.items.length && <li className="text-muted-foreground">No items.</li>}
            </ul>
          </div>
        </div>
        </FilesPortal>
      )}

      {pasteConflict && (
        <FilesPortal>
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/30 p-4" onClick={() => setPasteConflict(null)}>
          <div className="w-full max-w-sm rounded-lg border border-border bg-card p-4 shadow-xl" onClick={e => e.stopPropagation()}>
            <h3 className="text-sm font-semibold">Some names already exist</h3>
            <p className="mt-1 text-xs text-muted-foreground">
              {pasteConflict.conflicts.slice(0, 5).map(n => `“${n}”`).join(', ')}
              {pasteConflict.conflicts.length > 5 ? ` and ${pasteConflict.conflicts.length - 5} more` : ''} already exist in {pasteConflict.dest}.
            </p>
            <div className="mt-3 flex flex-wrap justify-end gap-2">
              <button type="button" className={buttonClass} onClick={() => setPasteConflict(null)}>Cancel</button>
              <button type="button" className={buttonClass} onClick={() => choosePaste('skip')}>Skip</button>
              <button type="button" className={buttonClass} onClick={() => choosePaste('keepboth')}>Keep both</button>
              <button type="button" className={buttonClass} onClick={() => choosePaste('overwrite')}>Overwrite</button>
            </div>
          </div>
        </div>
        </FilesPortal>
      )}

      {toolbarMenu && (
        <FilesToolbarMenu
          x={toolbarMenu.x} y={toolbarMenu.y} onClose={() => setToolbarMenu(null)}
          onFolderSize={() => { void showFolderSize(state.path); }}
        />
      )}

      {menu && <FilesContextMenu x={menu.x} y={menu.y} entries={rowMenu(menu.item)} onClose={() => setMenu(null)} />}

      {prompt && (
        <FilesPortal>
        <div ref={promptRef} role="dialog" aria-modal="true" aria-labelledby={promptTitleId} tabIndex={-1} onKeyDown={onPromptKeyDown} className="fixed inset-0 z-50 flex items-center justify-center bg-black/30 p-4" onClick={() => setPrompt(null)}>
          <div className="w-full max-w-sm rounded-lg border border-border bg-card p-4 shadow-xl" onClick={e => e.stopPropagation()}>
            <h3 id={promptTitleId} className="text-sm font-semibold">
              {prompt.kind === 'rename' ? 'Rename' : prompt.kind === 'copy' ? 'Copy to' : prompt.kind === 'move' ? 'Move to' : prompt.kind === 'newFolder' ? 'New folder' : prompt.kind === 'chmod' ? 'Permissions' : prompt.kind === 'chown' ? 'Owner and group' : prompt.kind === 'chgrp' ? 'Group' : prompt.kind === 'archive' ? 'Create archive' : 'New file'}
            </h3>
            <p className="mt-1 text-xs text-muted-foreground">
              {prompt.kind === 'rename' ? `A new name for ${prompt.item?.name ?? ''}.` : prompt.kind === 'copy' || prompt.kind === 'move' ? 'The destination folder.' : prompt.kind === 'chmod' ? 'Octal mode (for example 644 or 0755).' : prompt.kind === 'chown' ? 'owner:group' : prompt.kind === 'chgrp' ? 'group name' : prompt.kind === 'archive' ? `Archive name for ${prompt.items?.length ?? 0} item${(prompt.items?.length ?? 0) === 1 ? '' : 's'} in ${state.path}.` : `In ${state.path}.`}
            </p>
            <input autoFocus type="text" className={`${inputClass} mt-2 w-full`} aria-label={prompt.kind === 'archive' ? 'Archive name' : undefined} value={prompt.value} onChange={e => setPrompt({ ...prompt, value: e.target.value })}
              onKeyDown={e => { if (e.key === 'Enter') { e.preventDefault(); submitPrompt(); } if (e.key === 'Escape') setPrompt(null); }} />
            {prompt.kind === 'archive' && (
              <label className="mt-2 flex items-center gap-2 text-xs">
                <span className="text-muted-foreground">Format</span>
                <select className={`${inputClass} !w-auto`} aria-label="Archive format" value={prompt.format ?? defaultArchiveFormat(capabilities)} onChange={e => setPrompt({ ...prompt, format: e.target.value as ArchiveFormat })}>
                  {archiveFormatOptions(capabilities).map(option => <option key={option.value} value={option.value} disabled={!option.available}>{option.label}</option>)}
                </select>
              </label>
            )}
            {(prompt.kind === 'chmod' || prompt.kind === 'chown' || prompt.kind === 'chgrp') && <label className="mt-2 flex items-center gap-2 text-xs"><input type="checkbox" checked={prompt.recursive === true} onChange={e => setPrompt({ ...prompt, recursive: e.target.checked })} /> Apply to everything inside (recursive)</label>}
            <div className="mt-3 flex justify-end gap-2">
              <button type="button" className={buttonClass} onClick={() => setPrompt(null)}>Cancel</button>
              <button type="button" className={buttonClass} onClick={submitPrompt}>OK</button>
            </div>
          </div>
        </div>
        </FilesPortal>
      )}

      {transferRequest && transferTargets.length > 0 && (
        <FilesTransferDialog
          mode={transferRequest.mode}
          items={transferRequest.items}
          sourceFolder={state.path}
          sourceServerId={serverId}
          sourceStyle={state.style}
          sourceJail={argsFor().jail}
          destinations={transferTargets}
          widgetType={widgetType || FILES_WIDGET_TYPE}
          dataset={block.dataset}
          rootsDataset={block.roots}
          capabilitiesDataset={block.capabilities}
          pathParam={pathParam}
          argMap={block.args}
          onClose={() => setTransferRequest(null)}
          onStarted={ids => {
            setTransferRequest(null);
            transfers.watch(ids);
            setNotice(`${transferRequest.mode === 'move' ? 'Move' : 'Copy'} started. It keeps running if you leave this page; its progress is shown below.`);
          }}
          onError={message => setNotice(message, null, false)}
        />
      )}

      {aclDialog && windows && (
        <FilesAclDialog
          itemName={aclDialog.item.name}
          path={joinPath(state.path, aclDialog.item.name, state.style)}
          isFolder={aclDialog.item.kind === 'dir'}
          jail={argsFor().jail ?? '/'}
          actions={aclEditActions}
          loadAcl={() => loadAclFor(aclDialog.item)}
          runAction={runAclAction}
          serviceHint={serviceHint}
          onClose={() => setAclDialog(null)}
          onApplied={next => { setAcl(next); void load(true); }}
        />
      )}
    </div>
  );
}
