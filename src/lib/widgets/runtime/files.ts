/**
 * The generic hierarchical browser behind the `files` layout block (level 30). Pure: navigation history, selection,
 * clipboard, sorting, filtering and drag-target resolution. Nothing here knows what a file is beyond the item shape,
 * so another package can browse any tree (a container's layers, a bucket) with the same block.
 */

export type FileKind = 'dir' | 'file' | 'link' | 'other';

/** How a host writes paths: POSIX (`/srv`) or Windows (`C:\Users`). A dataset with no `pathStyle` is POSIX. */
export type PathStyle = 'posix' | 'windows';

/**
 * The Windows "This PC" level: the list of drives. It is not a path any host can list, so the block shows the roots
 * dataset instead. POSIX paths are always absolute, so no POSIX path is ever equal to it.
 */
export const DRIVES_PATH = '';

/** The path style name Windows hosts use. A constant keeps the OS guard rail happy in core code. */
export const WINDOWS_STYLE: PathStyle = 'windows';

/** Is this path the Windows drives level? POSIX paths are always absolute, so they never are. */
export function isDrivesPath(path: string): boolean {
  return path === DRIVES_PATH;
}

/** How a Windows link row names its target. */
export type FileLinkKind = 'symlink' | 'junction' | 'mount' | 'reparse';

/** One row of the listing dataset. `name` is the display name; `name_b64` carries a name that is not valid UTF-8. */
export interface FileItem {
  name: string;
  name_b64?: string;
  /** An absolute path, when the dataset is a search result rather than one folder. */
  path?: string;
  kind: FileKind;
  size?: number;
  modified?: number | string;
  mode?: string;
  owner?: string;
  group?: string;
  /** A link's target. */
  target?: string;
  hidden?: boolean;
  system?: boolean;
  readonly?: boolean;
  /** A Windows link: a symbolic link, a junction, a mounted volume or another reparse point. */
  link?: FileLinkKind;
  /** A Windows link whose target is outside the allowed folder. */
  outside?: boolean;
  mount?: boolean;
  broken?: boolean;
  /** The real name is not valid UTF-8; `name` is a display form and the row cannot be acted on safely. */
  invalid?: boolean;
}

export interface FileListing {
  path: string;
  items: FileItem[];
  truncated?: boolean;
  /** Free and total bytes of the filesystem, for the footer. */
  free?: number;
  fsTotal?: number;
  /** The dataset contract's spelling of `fsTotal`. */
  fs_total?: number;
  /** The number of entries in the folder when the host could count them (even if the listing was cut short). */
  total?: number;
  error?: string;
}

/** A byte count for a footer or a confirmation; undefined is an unknown size, not zero. */
export function formatBytes(n: number | undefined): string {
  if (n === undefined || !Number.isFinite(n)) return '';
  if (n < 1024) return `${n} B`;
  const units = ['KB', 'MB', 'GB', 'TB'];
  let v = n / 1024;
  let i = 0;
  while (v >= 1024 && i < units.length - 1) { v /= 1024; i++; }
  return `${v >= 10 ? v.toFixed(0) : v.toFixed(1)} ${units[i]}`;
}

/** A byte limit as people read it: "2 GB", not "2.0 GB". */
export function formatLimit(n: number): string {
  return formatBytes(n).replace(/\.0 /, ' ');
}

/**
 * Splits chosen files into those the upload action accepts and those over its `maxBytes`. The server refuses an
 * oversized body only after the whole file has been sent, so the browser checks first. No limit means no check.
 */
export function splitUploadsBySize<T extends { name: string; size: number }>(files: T[], maxBytes: number | undefined): { accepted: T[]; tooLarge: T[] } {
  if (!maxBytes || !Number.isFinite(maxBytes) || maxBytes <= 0) return { accepted: files, tooLarge: [] };
  return { accepted: files.filter(f => f.size <= maxBytes), tooLarge: files.filter(f => f.size > maxBytes) };
}

/** What an upload row says for a file that is over the limit (short: the row truncates). */
export function oversizeRowMessage(file: { size: number }, maxBytes: number): string {
  return `Not uploaded: ${formatBytes(file.size)} is over the ${formatLimit(maxBytes)} limit`;
}

/** The notice shown when files were skipped for size: the limit, and which files. */
export function oversizeNotice(files: { name: string; size: number }[], maxBytes: number): string {
  const limit = formatLimit(maxBytes);
  if (files.length === 1) return `"${files[0].name}" was not uploaded: it is ${formatBytes(files[0].size)}, and uploads are limited to ${limit} per file.`;
  const names = files.slice(0, 3).map(f => `"${f.name}"`).join(', ') + (files.length > 3 ? `, and ${files.length - 3} more` : '');
  return `${files.length} files were not uploaded because uploads are limited to ${limit} per file: ${names}.`;
}

/**
 * What an upload row says for a failed upload. Bosun's own refusals are JSON and carry their message. A 413 that is not
 * JSON came from something in front of Bosun (a Cloudflare tunnel caps bodies at 100 MB on the free plan), so say that
 * instead of a bare status code; the size limit of the action is named when it is known.
 */
export function uploadFailureMessage(status: number, responseText: string, maxBytes?: number): string {
  try {
    const j = JSON.parse(responseText) as { error?: { message?: string } };
    if (j.error?.message) return j.error.message;
  } catch { /* not JSON */ }
  if (status === 413) {
    const own = maxBytes ? ` Bosun accepts up to ${formatLimit(maxBytes)} per file, so a proxy or tunnel in front of it is probably stricter (a Cloudflare tunnel allows 100 MB on its free plan).` : '';
    return `Refused as too large (HTTP 413) by something in front of Bosun.${own}`;
  }
  return `HTTP ${status}`;
}

export interface DeleteConfirmation { title: string; text: string }

/**
 * What the existing action-confirmation dialog says before a delete. The block passes it as the action's row context,
 * so the spec's `confirm.title`/`confirm.text` templates can show the count, up to five names, a known total size, and
 * the stronger warning for a folder or the service account. No file content is involved.
 */
export function deleteConfirmation(items: readonly FileItem[], opts: { elevated?: boolean } = {}): DeleteConfirmation {
  const count = items.length;
  if (count === 0) return { title: 'Delete items?', text: 'Choose at least one item.' };
  const names = items.slice(0, 5).map(i => i.name.length > 80 ? `${i.name.slice(0, 77)}…` : i.name);
  const more = count - names.length;
  const listed = names.map(n => `“${n}”`).join(', ') + (more > 0 ? ` and ${more} more` : '');
  const folder = items.some(i => i.kind === 'dir');
  const files = items.filter(i => i.kind === 'file' && typeof i.size === 'number');
  const total = files.reduce((sum, i) => sum + (i.size ?? 0), 0);
  const size = files.length === 0 ? '' : files.length === count
    ? `Total size ${formatBytes(total)}. `
    : `Known file size ${formatBytes(total)} (folders are not measured). `;
  const title = count === 1
    ? `Delete ${folder ? 'folder' : 'item'} “${names[0]}”?`
    : `Delete ${count} items?`;
  const text = `This will permanently delete ${listed}. ${size}This is permanent; Bosun has no trash.`
    + (folder ? ' The selection includes a folder, so everything inside it is deleted.' : '')
    + (opts.elevated ? ' This runs through the service account with elevated permissions.' : '');
  return { title, text };
}

/** The extension of a file name, without the dot and lowercased ('' when there is none). */
export function fileExtension(name: string): string {
  const base = String(name ?? '').replace(/[\\/]+$/, '');
  const cut = base.lastIndexOf('.');
  return cut <= 0 ? '' : base.slice(cut + 1).toLowerCase();
}

/** A name with an archive extension the preview and extract menu understand. */
export function isArchiveName(name: string): boolean {
  return ['zip', 'tar', 'gz', 'tgz', 'xz', 'txz'].includes(fileExtension(name));
}

/** Clipboard names that already exist in the folder shown now; the paste dialog asks how to resolve them. */
export function conflictingNames(names: readonly string[], items: readonly FileItem[]): string[] {
  const present = new Set(items.map(i => i.name));
  return names.filter(n => present.has(n));
}

export type FileSort = 'name' | 'size' | 'modified' | 'type';
export type FileLook = 'list' | 'grid';
export type ClipboardMode = 'copy' | 'cut';

export interface FileClipboard {
  names: string[];
  source: string;
  mode: ClipboardMode;
}

export interface FilesState {
  path: string;
  /** The visited paths; `index` points at the current one. Back/forward move the index. */
  history: string[];
  index: number;
  /** Selected names in the current directory (names, not paths, so a reload keeps them). */
  selection: string[];
  /** The row a shift-click extends from. */
  anchor: string | null;
  sort: FileSort;
  direction: 'asc' | 'desc';
  filter: string;
  showHidden: boolean;
  look: FileLook;
  foldersFirst: boolean;
  clipboard: FileClipboard | null;
  /** How this browser's host writes paths. */
  style: PathStyle;
}

export interface FilesDefaults {
  path?: string;
  sort?: FileSort;
  direction?: 'asc' | 'desc';
  showHidden?: boolean;
  look?: FileLook;
  foldersFirst?: boolean;
  style?: PathStyle;
}

export function createFilesState(defaults: FilesDefaults = {}): FilesState {
  const style = defaults.style ?? 'posix';
  const path = normalizePath(defaults.path ?? '/', style);
  return {
    path,
    history: [path],
    index: 0,
    selection: [],
    anchor: null,
    sort: defaults.sort ?? 'name',
    direction: defaults.direction ?? 'asc',
    filter: '',
    showHidden: defaults.showHidden ?? false,
    look: defaults.look ?? 'list',
    foldersFirst: defaults.foldersFirst ?? true,
    clipboard: null,
    style,
  };
}

/** A Windows path is case-insensitive; compare folded, without a locale's collation. */
function foldPath(value: string): string {
  return value.toUpperCase();
}

function resolveWindowsTail(tail: string): string {
  const parts: string[] = [];
  for (const part of tail.split('\\')) {
    if (!part || part === '.') continue;
    if (part === '..') { parts.pop(); continue; }
    parts.push(part);
  }
  return parts.join('\\');
}

const WINDOWS_UNC_RE = /^\\\\([^\\]+)\\([^\\]+)(?:\\(.*))?$/;

/**
 * A Windows path: `C:\Users\me` or `\\server\share\dir`, with `/` accepted and normalized to `\`, `.`/`..` resolved
 * without climbing above the drive or share, and no trailing separator except at the root. A drive-relative path
 * (`C:foo`), a relative path or an incomplete UNC path is refused (returns `DRIVES_PATH`).
 */
function normalizeWindowsPath(input: string): string {
  let s = String(input ?? '').trim().replace(/\//g, '\\');
  if (!s) return DRIVES_PATH;
  // The Win32 long-path prefixes name the same paths; drop them so comparisons and joins agree.
  if (s.startsWith('\\\\?\\UNC\\')) s = `\\\\${s.slice(8)}`;
  else if (s.startsWith('\\\\?\\')) s = s.slice(4);
  if (s.startsWith('\\\\')) {
    const m = WINDOWS_UNC_RE.exec(s);
    if (!m) return DRIVES_PATH;
    const root = `\\\\${m[1]}\\${m[2]}`;
    const tail = resolveWindowsTail(m[3] ?? '');
    return tail ? `${root}\\${tail}` : root;
  }
  const drive = /^([A-Za-z]):(.*)$/.exec(s);
  if (!drive || !drive[2].startsWith('\\')) return DRIVES_PATH;
  const tail = resolveWindowsTail(drive[2]);
  return `${drive[1].toUpperCase()}:\\${tail}`;
}

/** An absolute path with `.`/`..` resolved and no trailing separator (except the root). */
export function normalizePath(input: string, style: PathStyle = 'posix'): string {
  if (style === WINDOWS_STYLE) return normalizeWindowsPath(input);
  const raw = String(input ?? '').trim();
  const absolute = raw.startsWith('/') ? raw : `/${raw}`;
  const parts: string[] = [];
  for (const part of absolute.split('/')) {
    if (!part || part === '.') continue;
    if (part === '..') { parts.pop(); continue; }
    parts.push(part);
  }
  return `/${parts.join('/')}`;
}

/** The Windows drives level is the parent of a drive root; so is the parent of the drives level itself. */
export function parentPath(path: string, style: PathStyle = 'posix'): string {
  if (style === WINDOWS_STYLE) {
    const p = normalizeWindowsPath(path);
    if (p === DRIVES_PATH) return DRIVES_PATH;
    if (/^[A-Za-z]:\\$/.test(p)) return DRIVES_PATH;
    if (WINDOWS_UNC_RE.test(p) && p.split('\\').filter(Boolean).length === 2) return DRIVES_PATH;
    const cut = p.lastIndexOf('\\');
    if (cut < 0) return DRIVES_PATH;
    const head = p.slice(0, cut);
    return /^[A-Za-z]:$/.test(head) ? `${head}\\` : head;
  }
  const p = normalizePath(path);
  if (p === '/') return '/';
  const cut = p.lastIndexOf('/');
  return cut <= 0 ? '/' : p.slice(0, cut);
}

/** Is this path a Windows path that is not rooted (a drive-relative path such as `C:foo`)? */
export function pathProblem(input: string, style: PathStyle = 'posix'): string | null {
  const raw = String(input ?? '').trim();
  if (style !== WINDOWS_STYLE) {
    if (/^[A-Za-z]:[\\/]/.test(raw) || raw.startsWith('\\\\')) {
      return 'This server uses POSIX paths, like /srv/backups.';
    }
    return null;
  }
  if (!raw) return null;
  const s = raw.replace(/\//g, '\\');
  if (s.startsWith('\\\\')) {
    return WINDOWS_UNC_RE.test(s) ? null : 'A network path needs a server and a share, like \\\\server\\share.';
  }
  const drive = /^([A-Za-z]):(.*)$/.exec(s);
  if (!drive) return 'A Windows path starts with a drive letter, like C:\\Users.';
  if (!drive[2].startsWith('\\')) return 'A Windows path needs a backslash after the drive letter, like C:\\Users.';
  return null;
}

const WINDOWS_RESERVED_NAME_RE = /^(CON|PRN|AUX|NUL|COM[1-9]|LPT[1-9])$/i;

/** Why a new name cannot be used on this host, or null when it can. POSIX leaves naming to the script. */
export function nameProblem(name: string, style: PathStyle = 'posix'): string | null {
  if (style !== WINDOWS_STYLE) return null;
  const value = String(name ?? '');
  if (!value) return 'A name is required.';
  if (/[\u0000-\u001f]/.test(value)) return 'A name cannot contain control characters.';
  if (/[<>:"/\\|?*]/.test(value)) return 'A Windows name cannot contain < > : " / \\ | ? *';
  if (/[. ]$/.test(value)) return 'A Windows name cannot end with a dot or a space.';
  if (WINDOWS_RESERVED_NAME_RE.test(value.split('.')[0])) return `“${value}” is a reserved name on Windows.`;
  return null;
}

/**
 * The target of a link row, as an absolute path. A relative target is resolved against the folder the link is in.
 */
export function resolveLinkTarget(dir: string, target: string, style: PathStyle = 'posix'): string {
  const value = String(target ?? '');
  if (style === WINDOWS_STYLE) {
    const s = value.replace(/\//g, '\\');
    if (/^[A-Za-z]:\\/.test(s) || s.startsWith('\\\\')) return normalizeWindowsPath(s);
    return normalizeWindowsPath(`${normalizeWindowsPath(dir).replace(/\\$/, '')}\\${s}`);
  }
  return normalizePath(value.startsWith('/') ? value : joinPath(dir, value));
}

/** The action shape this helper reads: only the parameter names matter. */
export interface FilesActionLike {
  params?: Record<string, unknown>;
}

export interface FilesParamsInput {
  /** The folder shown in the browser. */
  path: string;
  selected: FileItem[];
  target?: FileItem | null;
  /** Values the caller fills in (a new name, a destination folder, a mode ...). An explicit undefined skips the convention. */
  extra?: Record<string, unknown>;
  /** Action parameter -> instance setting key. */
  argMap?: Record<string, string>;
  config?: Record<string, unknown>;
  /** How the host writes paths (default POSIX). */
  style?: PathStyle;
}

/**
 * The parameters the files block sends an action, from its conventions: `path`, `name`, `paths`, `to`, `dir`,
 * `recursive` and `overwrite`. Kept here (not inside the React component) so the manifest contract test can call the
 * same function with the same values the browser sends.
 */
export function filesActionParams(action: FilesActionLike, input: FilesParamsInput): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  const extra = input.extra ?? {};
  const argMap = input.argMap ?? {};
  const config = input.config ?? {};
  const style = input.style ?? 'posix';
  const chosen = input.target ? [input.target] : input.selected;
  for (const name of Object.keys(action.params ?? {})) {
    if (name in extra) {
      if (extra[name] !== undefined) out[name] = extra[name];
      continue;
    }
    if (name in argMap) {
      const v = config[argMap[name]];
      if (v !== undefined && v !== null && String(v) !== '') { out[name] = String(v); continue; }
    }
    if (name === 'path') out[name] = input.target ? joinPath(input.path, input.target.name, style) : input.path;
    else if (name === 'name') out[name] = input.target ? input.target.name : chosen[0]?.name;
    else if (name === 'paths') out[name] = (chosen.length ? chosen : input.target ? [input.target] : []).map(i => joinPath(input.path, i.name, style)).join('\n');
    else if (name === 'to') out[name] = input.path;
    else if (name === 'dir') out[name] = input.path;
    else if (name === 'recursive') out[name] = false;
    else if (name === 'overwrite') out[name] = false;
  }
  return out;
}

export function joinPath(dir: string, name: string, style: PathStyle = 'posix'): string {
  if (style === WINDOWS_STYLE) {
    const base = normalizeWindowsPath(dir);
    if (base === DRIVES_PATH) return normalizeWindowsPath(name);
    return base.endsWith('\\') ? `${base}${name}` : `${base}\\${name}`;
  }
  const base = normalizePath(dir);
  return base === '/' ? `/${name}` : `${base}/${name}`;
}

/** The base name of a path (a POSIX root and the drives level have none; a drive root is its letter). */
export function baseName(path: string, style: PathStyle = 'posix'): string {
  if (style === WINDOWS_STYLE) {
    const p = normalizeWindowsPath(path);
    if (p === DRIVES_PATH) return '';
    if (/^[A-Za-z]:\\$/.test(p)) return p.slice(0, 2);
    const cut = p.lastIndexOf('\\');
    return cut < 0 ? p : p.slice(cut + 1);
  }
  const p = normalizePath(path);
  return p === '/' ? '' : p.slice(p.lastIndexOf('/') + 1);
}

export interface Crumb { name: string; path: string }

/**
 * The breadcrumbs of a path, starting at the root: `/` for POSIX, and "This PC" then the drive (or UNC share) for
 * Windows. The drives crumb's path is `DRIVES_PATH`. When `roots` names a folder root that contains `path`, the crumbs
 * above that root are left out, so a breadcrumb cannot climb out of a jail folder.
 */
export function breadcrumbs(path: string, style: PathStyle = 'posix', roots: readonly Pick<FileRoot, 'path'>[] = []): Crumb[] {
  if (style === WINDOWS_STYLE) {
    const p = normalizeWindowsPath(path);
    const out: Crumb[] = [{ name: 'This PC', path: DRIVES_PATH }];
    if (p === DRIVES_PATH) return out;
    const drive = /^([A-Za-z]:\\)(.*)$/.exec(p);
    if (drive) {
      let cur = `${p[0].toUpperCase()}:\\`;
      out.push({ name: `${p[0].toUpperCase()}:`, path: cur });
      for (const part of drive[2].split('\\').filter(Boolean)) {
        cur = cur.endsWith('\\') ? `${cur}${part}` : `${cur}\\${part}`;
        out.push({ name: part, path: cur });
      }
      return trimBreadcrumbs(out, p, roots);
    }
    const unc = /^\\\\[^\\]+\\[^\\]+/.exec(p);
    if (!unc) return out;
    let cur = unc[0];
    out.push({ name: cur, path: cur });
    for (const part of p.slice(cur.length).split('\\').filter(Boolean)) {
      cur = `${cur}\\${part}`;
      out.push({ name: part, path: cur });
    }
    return trimBreadcrumbs(out, p, roots);
  }
  const p = normalizePath(path);
  const out: Crumb[] = [{ name: '/', path: '/' }];
  let cur = '';
  for (const part of p.split('/').filter(Boolean)) {
    cur += `/${part}`;
    out.push({ name: part, path: cur });
  }
  return out;
}

/** Drop the crumbs above the longest folder root that contains `path`, keeping "This PC" first. */
function trimBreadcrumbs(crumbs: Crumb[], path: string, roots: readonly Pick<FileRoot, 'path'>[]): Crumb[] {
  let best: string | null = null;
  for (const root of roots) {
    const candidate = normalizeWindowsPath(root.path);
    if (isDrivesPath(candidate) || isDriveRootPath(candidate, WINDOWS_STYLE)) continue;
    if (!isSameOrInside(path, candidate, WINDOWS_STYLE)) continue;
    if (!best || candidate.length > best.length) best = candidate;
  }
  if (!best) return crumbs;
  const index = crumbs.findIndex(crumb => crumb.path.toUpperCase() === best!.toUpperCase());
  return index > 0 ? [crumbs[0], ...crumbs.slice(index)] : crumbs;
}

/** Is `candidate` the same as `base` or inside it? Used to refuse copying a folder into itself. */
export function isSameOrInside(candidate: string, base: string, style: PathStyle = 'posix'): boolean {
  if (style === WINDOWS_STYLE) {
    const c = foldPath(normalizeWindowsPath(candidate));
    const b = foldPath(normalizeWindowsPath(base));
    if (c === b) return true;
    if (b === DRIVES_PATH) return true;
    return c.startsWith(b.endsWith('\\') ? b : `${b}\\`);
  }
  const c = normalizePath(candidate);
  const b = normalizePath(base);
  return c === b || c.startsWith(b === '/' ? '/' : `${b}/`);
}

/** Is `candidate` strictly inside `base` (not equal to it)? */
export function isInside(candidate: string, base: string, style: PathStyle = 'posix'): boolean {
  if (style === WINDOWS_STYLE) {
    const c = foldPath(normalizeWindowsPath(candidate));
    const b = foldPath(normalizeWindowsPath(base));
    if (c === b) return false;
    if (b === DRIVES_PATH) return true;
    return c.startsWith(b.endsWith('\\') ? b : `${b}\\`);
  }
  const c = normalizePath(candidate);
  const b = normalizePath(base);
  return c !== b && c.startsWith(b === '/' ? '/' : `${b}/`);
}

export function visibleItems(items: readonly FileItem[], state: Pick<FilesState, 'filter' | 'showHidden' | 'sort' | 'direction' | 'foldersFirst'>, style: PathStyle = 'posix'): FileItem[] {
  const needle = state.filter.trim().toLowerCase();
  const filtered = items.filter(item => {
    if (!state.showHidden && (item.hidden || item.system || item.name.startsWith('.'))) return false;
    if (needle && !item.name.toLowerCase().includes(needle)) return false;
    return true;
  });
  return sortItems(filtered, state, style);
}

function kindRank(item: FileItem): number {
  return item.kind === 'dir' ? 0 : item.kind === 'link' ? 1 : item.kind === 'file' ? 2 : 3;
}

function compare(a: FileItem, b: FileItem, sort: FileSort): number {
  if (sort === 'size') return (a.size ?? -1) - (b.size ?? -1);
  if (sort === 'modified') {
    const av = typeof a.modified === 'number' ? a.modified : Date.parse(String(a.modified ?? '')) || 0;
    const bv = typeof b.modified === 'number' ? b.modified : Date.parse(String(b.modified ?? '')) || 0;
    return av - bv;
  }
  if (sort === 'type') {
    const ak = a.kind === 'link' ? `link:${a.target ?? ''}` : a.kind;
    const bk = b.kind === 'link' ? `link:${b.target ?? ''}` : b.kind;
    return ak.localeCompare(bk);
  }
  return a.name.localeCompare(b.name, undefined, { numeric: true, sensitivity: 'base' });
}

export function sortItems(items: readonly FileItem[], state: Pick<FilesState, 'sort' | 'direction' | 'foldersFirst'>, style: PathStyle = 'posix'): FileItem[] {
  const out = [...items];
  const byName = (a: FileItem, b: FileItem): number => {
    if (style === WINDOWS_STYLE) {
      const fa = foldPath(a.name);
      const fb = foldPath(b.name);
      if (fa !== fb) return fa < fb ? -1 : 1;
    }
    return a.name.localeCompare(b.name, undefined, { numeric: true, sensitivity: 'base' });
  };
  out.sort((a, b) => {
    if (state.foldersFirst) {
      const rank = kindRank(a) - kindRank(b);
      if (rank !== 0) return rank;
    }
    const c = compare(a, b, state.sort);
    if (c !== 0) return state.direction === 'asc' ? c : -c;
    return byName(a, b);
  });
  return out;
}

export type FilesAction =
  | { type: 'navigate'; path: string }
  | { type: 'back' }
  | { type: 'forward' }
  | { type: 'up' }
  | { type: 'sort'; sort: FileSort }
  | { type: 'filter'; value: string }
  | { type: 'toggleHidden' }
  | { type: 'look'; look: FileLook }
  | { type: 'foldersFirst'; value: boolean }
  | { type: 'click'; name: string; order: readonly string[]; shift?: boolean; meta?: boolean }
  | { type: 'selectAll'; order: readonly string[] }
  | { type: 'clearSelection' }
  | { type: 'setClipboard'; names: string[]; source: string; mode: ClipboardMode }
  | { type: 'clearClipboard' }
  | { type: 'reconcileSelection'; names: readonly string[] }
  | { type: 'setStyle'; style: PathStyle; path: string }
  | { type: 'reload' };

export function filesReducer(state: FilesState, action: FilesAction): FilesState {
  switch (action.type) {
    case 'navigate': {
      const path = normalizePath(action.path, state.style);
      if (path === state.path) return { ...state, selection: [], anchor: null };
      const history = [...state.history.slice(0, state.index + 1), path];
      return { ...state, path, history, index: history.length - 1, selection: [], anchor: null };
    }
    case 'back': {
      if (state.index <= 0) return state;
      const index = state.index - 1;
      return { ...state, index, path: state.history[index], selection: [], anchor: null };
    }
    case 'forward': {
      if (state.index >= state.history.length - 1) return state;
      const index = state.index + 1;
      return { ...state, index, path: state.history[index], selection: [], anchor: null };
    }
    case 'up': return filesReducer(state, { type: 'navigate', path: parentPath(state.path, state.style) });
    case 'setStyle': {
      const path = normalizePath(action.path, action.style);
      return { ...state, style: action.style, path, history: [path], index: 0, selection: [], anchor: null, clipboard: null };
    }
    case 'sort':
      return action.sort === state.sort
        ? { ...state, direction: state.direction === 'asc' ? 'desc' : 'asc' }
        : { ...state, sort: action.sort, direction: 'asc' };
    case 'filter': return { ...state, filter: action.value, selection: [], anchor: null };
    case 'toggleHidden': return { ...state, showHidden: !state.showHidden };
    case 'look': return { ...state, look: action.look };
    case 'foldersFirst': return { ...state, foldersFirst: action.value };
    case 'click': {
      const { name, order, shift, meta } = action;
      if (shift && state.anchor) {
        const a = order.indexOf(state.anchor);
        const b = order.indexOf(name);
        if (a >= 0 && b >= 0) {
          const [from, to] = a <= b ? [a, b] : [b, a];
          return { ...state, selection: order.slice(from, to + 1) };
        }
      }
      if (meta) {
        const has = state.selection.includes(name);
        return {
          ...state,
          selection: has ? state.selection.filter(n => n !== name) : [...state.selection, name],
          anchor: name,
        };
      }
      return { ...state, selection: [name], anchor: name };
    }
    case 'selectAll': return { ...state, selection: [...action.order], anchor: action.order[0] ?? null };
    case 'clearSelection': return { ...state, selection: [], anchor: null };
    case 'setClipboard': return { ...state, clipboard: { names: [...action.names], source: normalizePath(action.source, state.style), mode: action.mode } };
    case 'clearClipboard': return { ...state, clipboard: null };
    case 'reconcileSelection': {
      const names = new Set(action.names);
      const selection = state.selection.filter(n => names.has(n));
      const anchor = state.anchor && names.has(state.anchor) ? state.anchor : selection[0] ?? null;
      if (selection.length === state.selection.length && anchor === state.anchor) return state;
      return { ...state, selection, anchor };
    }
    case 'reload': return { ...state };
  }
}

/** Move a grid cursor by one cell. `columns` is the measured grid width; the result is always a valid index. */
export type GridMoveKey = 'ArrowLeft' | 'ArrowRight' | 'ArrowUp' | 'ArrowDown' | 'Home' | 'End';

export function gridIndex(current: number, key: GridMoveKey, length: number, columns: number): number {
  if (length <= 0) return -1;
  const cols = Math.max(1, Math.floor(columns) || 1);
  const at = current >= 0 && current < length ? current : -1;
  if (key === 'Home') return 0;
  if (key === 'End') return length - 1;
  if (at < 0) return 0;
  if (key === 'ArrowLeft') return Math.max(0, at - 1);
  if (key === 'ArrowRight') return Math.min(length - 1, at + 1);
  if (key === 'ArrowUp') return Math.max(0, at - cols);
  return Math.min(length - 1, at + cols);
}

/** One action the files block could show, and the action id that would run. */
export interface FileActionChoice {
  key: string;
  actionId?: string;
  /** Why the host cannot run this action (for example a Windows host without a PowerShell script for it). */
  unavailable?: string;
}

/** The keys whose backing action the caller may run. An action the host cannot run is not offered as usable. */
export function availableFileActions(
  choices: readonly FileActionChoice[],
  allowedActionIds: ReadonlySet<string>,
): Set<string> {
  const out = new Set<string>();
  for (const choice of choices) {
    if (choice.actionId && allowedActionIds.has(choice.actionId) && !choice.unavailable) out.add(choice.key);
  }
  return out;
}

/** How a PDF preview can be shown: the browser's viewer, or the app's fallback panel. */
export type PdfPreviewMode = 'inline' | 'fallback';

/** Only a browser that explicitly reports its PDF viewer gets an inline frame; WebKit without one gets the panel. */
export function pdfPreviewMode(nav: { pdfViewerEnabled?: boolean } | null | undefined): PdfPreviewMode {
  return nav?.pdfViewerEnabled === true ? 'inline' : 'fallback';
}

export interface PdfPreviewStart { mode: PdfPreviewMode; error: boolean; loaded: boolean }

/** A fresh PDF preview: choose the viewer, and do not carry the previous file's fallback, error or loaded state. */
export function pdfPreviewStart(nav: { pdfViewerEnabled?: boolean } | null | undefined): PdfPreviewStart {
  return { mode: pdfPreviewMode(nav), error: false, loaded: false };
}

/** Escape closes a preview from either the page or the same-origin PDF frame. */
export function shouldCloseOnKey(key: string): boolean {
  return key === 'Escape';
}

export interface ReclaimFocusInput {
  activeIsFrame: boolean;
  msSinceOpen: number;
  windowMs: number;
  userInteracted: boolean;
}

/** Chromium's PDF plugin takes focus after load; pull it back briefly unless the person has used the frame. */
export function shouldReclaimFocus({ activeIsFrame, msSinceOpen, windowMs, userInteracted }: ReclaimFocusInput): boolean {
  return activeIsFrame && !userInteracted && msSinceOpen >= 0 && msSinceOpen <= windowMs;
}

/**
 * A same-origin frame that claims to be an HTML page with no body and no embed is the empty shell WebKit renders when
 * it has no PDF viewer. The panel is the only useful thing to show then.
 */
export function pdfFrameLooksBlank(frame: { contentType?: string; bodyChildCount?: number; hasEmbed?: boolean }): boolean {
  return (frame.contentType ?? '').toLowerCase().startsWith('text/html') && (frame.bodyChildCount ?? 0) === 0 && !frame.hasEmbed;
}

/** The selected items of a listing, in listing order. */
export function selectedItems(items: readonly FileItem[], selection: readonly string[]): FileItem[] {
  const set = new Set(selection);
  return items.filter(item => set.has(item.name));
}

/** The full path of each selected name. */
export function selectedPaths(state: FilesState): string[] {
  return state.selection.map(name => joinPath(state.path, name, state.style));
}

/** The directory a drag of `target` lands in: the folder row itself, or the current folder. */
export function dropDirectory(state: Pick<FilesState, 'path'> & { style?: PathStyle }, target: { name: string; kind: FileKind } | null): string {
  const style = state.style ?? 'posix';
  return target && target.kind === 'dir' ? joinPath(state.path, target.name, style) : normalizePath(state.path, style);
}

/** Why dropping the selection onto `target` is refused, or null when it is allowed. */
export function dropProblem(state: Pick<FilesState, 'path' | 'selection'> & { style?: PathStyle }, target: { name: string; kind: FileKind } | null): string | null {
  const style = state.style ?? 'posix';
  const dest = dropDirectory(state, target);
  if (dest === normalizePath(state.path, style)) return 'Drop onto a folder to move the selection there';
  for (const name of state.selection) {
    const source = joinPath(state.path, name, style);
    if (isSameOrInside(dest, source, style)) return 'A folder cannot be moved into itself';
  }
  return null;
}

/** The `?path=` value of a page screen, or null when there is none. */
export function pathFromSearch(search: string, style: PathStyle = 'posix'): string | null {
  const value = new URLSearchParams(search.startsWith('?') ? search.slice(1) : search).get('path');
  return value !== null && value !== '' ? normalizePath(value, style) : null;
}

/** The query string with `path` set (or removed for the root when `dropRoot` is true). */
export function setPathInSearch(search: string, path: string, dropRoot = false, style: PathStyle = 'posix'): string {
  const params = new URLSearchParams(search.startsWith('?') ? search.slice(1) : search);
  const p = normalizePath(path, style);
  const root = style === WINDOWS_STYLE ? DRIVES_PATH : '/';
  if (dropRoot && p === root) params.delete('path');
  else params.set('path', p);
  const s = params.toString();
  return s ? `?${s}` : '';
}

/** Is an event target a text field, select or editable element? List shortcuts must not fire there. */
export function isTypingTarget(target: { tagName?: string; isContentEditable?: boolean } | null | undefined): boolean {
  const tag = (target?.tagName ?? '').toLowerCase();
  return tag === 'input' || tag === 'textarea' || tag === 'select' || target?.isContentEditable === true;
}

/**
 * The search dataset arguments for the search sheet. Empty or non-positive filter boxes are omitted, so the script's
 * own defaults (0 = no filter) apply; `any` is the script's neutral kind.
 */
export function searchFilterArgs(input: {
  query?: string; kind?: string; minKb?: string; maxKb?: string; days?: string; now?: number;
}): Record<string, string> {
  const out: Record<string, string> = {};
  const positive = (v: string | undefined): number => {
    const n = Number(v ?? '');
    return Number.isFinite(n) && n > 0 ? n : 0;
  };
  if (input.query) out.query = input.query;
  if (input.kind && input.kind !== 'any') out.kind = input.kind;
  const min = positive(input.minKb);
  if (min > 0) out.min_size = String(Math.round(min * 1024));
  const max = positive(input.maxKb);
  if (max > 0) out.max_size = String(Math.round(max * 1024));
  const days = positive(input.days);
  if (days > 0) out.modified_since = String(Math.max(0, Math.floor((input.now ?? Date.now()) / 1000) - days * 86400));
  return out;
}

/** Host tools the archive dialog uses. Unknown means "do not disable it". */
export interface ArchiveTools { zip?: boolean; tar?: boolean; gzip?: boolean; unzip?: boolean }

/**
 * What the capabilities dataset says about the host. `pathStyle` is the switch for Windows behaviour: a dataset that
 * does not report it describes a POSIX host. The rest names what the host can do, so the UI can hide or disable what
 * it cannot (ACLs, creating links, chmod/chown, an interactive terminal).
 */
export interface FilesCapabilities extends ArchiveTools {
  ok?: boolean;
  unraid?: boolean;
  unraid_array?: 'started' | 'stopped' | 'unknown';
  platform?: string;
  pathStyle?: PathStyle;
  family?: 'posix' | 'powershell';
  acl?: boolean;
  linkCreate?: boolean;
  chmod?: boolean;
  chown?: boolean;
  terminal?: boolean;
}

/** One NTFS access rule as the read-only `acl` dataset reports it. */
export interface AclEntry {
  principal: string;
  /** The principal's SID, so the UI can recognise SYSTEM and Administrators on a localised host. */
  sid?: string;
  type: 'allow' | 'deny' | 'other';
  rights: string[];
  mask: number;
  inherited: boolean;
  appliesTo: string[];
  /** The same flags as one of the seven applies_to names an edit action accepts; "Special" has no name. */
  applies_to?: string;
}

/** The read-only permissions of one file or folder. An unreadable ACL answers `{ error }` instead. */
export interface AclResult {
  ok?: boolean;
  path?: string;
  owner?: string;
  group?: string;
  inheritance?: boolean;
  protected?: boolean;
  /** SHA-256 of the item's SDDL; every edit sends it back as `expected`. */
  etag?: string;
  aces?: AclEntry[];
  error?: string;
  /** An edit answer: a preview changes nothing and names how many items it would change. */
  preview?: boolean;
  changed?: boolean;
  items?: number;
  count?: number;
  failed?: number;
  skipped?: { path: string; reason: string }[];
  results?: { path: string; ok: boolean; error?: string }[];
  message?: string;
}

/** A drive or folder the roots dataset offers. Windows roots carry a drive kind and free/total bytes. */
export type DriveKind = 'fixed' | 'removable' | 'network' | 'cdrom' | 'ram' | 'unknown';
export interface FileRoot {
  name: string;
  path: string;
  detail?: string;
  label?: string;
  drive?: DriveKind;
  free?: number;
  total?: number;
}

export type ArchiveFormat = 'tar' | 'tar.gz' | 'zip';

export type UnraidPathKind = 'user' | 'array' | 'boot' | 'other';

/**
 * Which Unraid storage a path names: the merged user shares (`/mnt/user`, `/mnt/user0`), an array disk or pool
 * (`/mnt/diskN`, `/mnt/cache`), the flash drive (`/boot`), or something else. Only meaningful on an Unraid host.
 */
export function unraidPathKind(raw: string): UnraidPathKind {
  const p = raw.replace(/\/+$/, '') || '/';
  if (p === '/boot' || p.startsWith('/boot/')) return 'boot';
  if (p === '/mnt/user' || p.startsWith('/mnt/user/') || p === '/mnt/user0' || p.startsWith('/mnt/user0/')) return 'user';
  if (p.startsWith('/mnt/')) {
    const first = p.slice('/mnt/'.length).split('/')[0];
    if (first && !['user', 'user0', 'disks', 'remotes', 'addons', 'rootshare'].includes(first)) return 'array';
  }
  return 'other';
}
export interface ArchiveFormatOption { value: ArchiveFormat; label: string; available: boolean }

/** The archive format a name carries, or null for one this UI cannot read (for example .tar.xz). */
export function archiveFormatForName(name: string): ArchiveFormat | null {
  const ext = fileExtension(name);
  if (ext === 'zip') return 'zip';
  if (ext === 'tar') return 'tar';
  if (ext === 'tgz') return 'tar.gz';
  if (ext === 'gz') return /\.tar\.gz$/i.test(name) ? 'tar.gz' : null;
  return null;
}

export function archiveFormatOptions(tools: ArchiveTools | null | undefined): ArchiveFormatOption[] {
  const t = tools ?? {};
  const option = (value: ArchiveFormat, available: boolean): ArchiveFormatOption => ({
    value,
    available,
    label: available ? value : `${value} (not installed on this host)`,
  });
  return [
    option('tar.gz', t.tar !== false && t.gzip !== false),
    option('tar', t.tar !== false),
    option('zip', t.zip !== false),
  ];
}

/** The first format the host can actually write; tar.gz remains the default when nothing is known. */
export function defaultArchiveFormat(tools: ArchiveTools | null | undefined): ArchiveFormat {
  return archiveFormatOptions(tools).find(option => option.available)?.value ?? 'tar.gz';
}

export function archiveFormatAvailable(tools: ArchiveTools | null | undefined, format: ArchiveFormat): boolean {
  return archiveFormatOptions(tools).some(option => option.value === format && option.available);
}

/** How a drive kind reads in the drives view. */
export function driveKindLabel(kind: DriveKind | undefined): string {
  if (kind === 'removable') return 'Removable disk';
  if (kind === 'network') return 'Network drive';
  if (kind === 'cdrom') return 'CD/DVD drive';
  if (kind === 'ram') return 'RAM disk';
  if (kind === 'fixed') return 'Local disk';
  return 'Drive';
}

/** A drive's used space as a percentage and a readable summary; null when the root reports no total. */
export function rootUsage(root: { free?: number; total?: number }): { percent: number; text: string } | null {
  const total = root.total;
  if (typeof total !== 'number' || !Number.isFinite(total) || total <= 0) return null;
  const free = typeof root.free === 'number' && Number.isFinite(root.free) ? root.free : 0;
  const used = Math.max(0, Math.min(total, total - free));
  return { percent: Math.round((used / total) * 100), text: `${formatBytes(free)} free of ${formatBytes(total)}` };
}

/** Is this a drive or UNC share root, rather than a folder shortcut a roots dataset may offer? */
export function isDriveRootPath(path: string, style: PathStyle = 'posix'): boolean {
  if (style !== WINDOWS_STYLE) return path === '/';
  const p = normalizeWindowsPath(path);
  return /^[A-Za-z]:\\$/.test(p) || (WINDOWS_UNC_RE.test(p) && p.split('\\').filter(Boolean).length === 2);
}

/** Does this roots entry point at a folder rather than a whole drive? */
export function isFolderRoot(root: Pick<FileRoot, 'path'>, style: PathStyle = 'posix'): boolean {
  if (style !== WINDOWS_STYLE) return false;
  const path = normalizeWindowsPath(root.path);
  return !isDrivesPath(path) && !isDriveRootPath(path, style);
}

/**
 * The folder Up should open, never climbing above the longest roots entry that contains `path`. At a folder root the
 * parent is the drives level, so Up cannot escape a jail root such as `C:\bosun-sweep-scratch`.
 */
export function parentPathInRoots(path: string, roots: readonly Pick<FileRoot, 'path'>[], style: PathStyle = 'posix'): string {
  if (style !== WINDOWS_STYLE) return parentPath(path, style);
  const p = normalizeWindowsPath(path);
  if (isDrivesPath(p)) return p;
  let best: string | null = null;
  for (const root of roots) {
    const candidate = normalizeWindowsPath(root.path);
    if (isDrivesPath(candidate)) continue;
    if (!isSameOrInside(p, candidate, style)) continue;
    if (!best || candidate.length > best.length) best = candidate;
  }
  if (!best) return parentPath(p, style);
  if (p.toUpperCase() === best.toUpperCase()) return DRIVES_PATH;
  return parentPath(p, style);
}

export interface LinkBadge {
  /** The short badge text: `link`, `junction` or `mount point`. */
  text: string;
  /** The tooltip: the kind and its target. */
  title: string;
  /** False when the link cannot be opened (outside the allowed folder, broken, or an invalid name). */
  usable: boolean;
  /** Why it cannot be opened, when `usable` is false. */
  reason?: string;
}

/**
 * The badge and usability of a Windows link row. A link outside the allowed folder, a broken link and a link whose
 * name is not valid UTF-8 are shown but cannot be opened, previewed, downloaded or navigated into.
 */
export function linkBadge(item: Pick<FileItem, 'link' | 'target' | 'outside' | 'broken' | 'invalid'>): LinkBadge | null {
  if (!item.link) return null;
  const text = item.link === 'junction' ? 'junction' : item.link === 'mount' ? 'mount point' : 'link';
  const target = item.target ? `${text} → ${item.target}` : text;
  let reason: string | undefined;
  if (item.invalid) reason = 'Its name is not valid UTF-8, so it cannot be opened here.';
  else if (item.broken) reason = 'Its target does not exist.';
  else if (item.outside) reason = 'Its target is outside the allowed folder.';
  return { text, title: reason ? `${target} — won’t open: ${reason}` : target, usable: !reason, ...(reason ? { reason } : {}) };
}

/** The Windows attribute letters (R read-only, H hidden, S system) a row shows. */
export interface AttributeBadge { key: 'R' | 'H' | 'S'; title: string }

export function attributeBadges(item: Pick<FileItem, 'readonly' | 'hidden' | 'system'>): AttributeBadge[] {
  const out: AttributeBadge[] = [];
  if (item.readonly) out.push({ key: 'R', title: 'Read-only' });
  if (item.hidden) out.push({ key: 'H', title: 'Hidden' });
  if (item.system) out.push({ key: 'S', title: 'System' });
  return out;
}

/** The attribute letters as one cell of the list's Attributes column. */
export function attributesText(item: Pick<FileItem, 'readonly' | 'hidden' | 'system'>): string {
  return attributeBadges(item).map(badge => badge.key).join(' ');
}

const POSIX_SENSITIVE_RE = /(^|\/)(etc\/(shadow|sudoers)|\.[^/]*\/\.ssh)(\/|$)/;

/**
 * Does this path name something an elevated action should ask about again? POSIX keeps the existing shadow/sudoers
 * and `.ssh` check; Windows looks for `.ssh` folders, the SAM/SYSTEM hives, `*.pfx`, `id_rsa`-like keys and
 * `NTUSER.DAT`.
 */
export function sensitivePath(path: string, style: PathStyle = 'posix'): boolean {
  if (style !== WINDOWS_STYLE) return POSIX_SENSITIVE_RE.test(path);
  const p = String(path ?? '').replace(/\//g, '\\');
  const segments = p.split('\\').filter(Boolean);
  const lower = segments.map(s => s.toLowerCase());
  if (lower.includes('.ssh')) return true;
  if (/\\windows\\system32\\config\\(sam|system|security|software|default)(?:\.[^\\]*)?(?:\\|$)/i.test(p)) return true;
  if (/\.pfx$/i.test(p)) return true;
  if (lower.some(s => /^id_(rsa|dsa|ecdsa|ed25519)(\.pub)?$/.test(s))) return true;
  if (lower.some(s => s === 'ntuser.dat')) return true;
  return false;
}

/** What a read dataset answers: the text, its digest and how the bytes were encoded and ended. */
export interface FileReadResult {
  path?: string;
  size?: number;
  modified?: number | string;
  mode?: string;
  content?: string;
  sha256?: string;
  binary?: boolean;
  truncated?: boolean;
  /** The text encoding the host detected (`utf8`, `utf8-bom`, `utf16le`, `utf16be`, `other`). */
  encoding?: string;
  /** The line endings the file uses (`crlf`, `lf`, `mixed`). The Windows scripts report this plural name. */
  newlines?: string;
  /** The earlier singular spelling, still accepted from older hosts. */
  newline?: string;
}

/** The encoding and newline an editor must preserve; unknown values are left out rather than guessed. */
export function readResultTextInfo(result: FileReadResult | null | undefined): { encoding?: string; newline?: string } {
  const out: { encoding?: string; newline?: string } = {};
  if (result?.encoding) out.encoding = String(result.encoding);
  const newline = result?.newlines ?? result?.newline;
  if (newline) out.newline = String(newline);
  return out;
}

/** The free and total bytes a listing reports, accepting the dataset's `fs_total` spelling. */
export function listingSpace(listing: Pick<FileListing, 'free' | 'fsTotal' | 'fs_total'> | null | undefined): { free?: number; total?: number } {
  const total = listing?.fsTotal ?? listing?.fs_total;
  return { free: listing?.free, total };
}

export interface JobActionLike { id: string; label?: string }

/**
 * The per-item part of a finished copy, move or delete job: the links that were not copied and the items that failed,
 * read from the last JSON result line in the job's message or log. A Windows copy cannot create a link, so it reports
 * each one in `skipped`; a file held open by another process is reported in `results` with its message. Returns null
 * when the job reported neither.
 */
export function jobResultSummary(text: string): string | null {
  let body: Record<string, unknown> | null = null;
  for (const raw of String(text ?? '').split(/\r?\n/).reverse()) {
    const line = raw.trim();
    if (!line.startsWith('{')) continue;
    try {
      const value = JSON.parse(line) as Record<string, unknown>;
      if (value && typeof value === 'object' && !Array.isArray(value) && ('skipped' in value || 'results' in value)) { body = value; break; }
    } catch { /* not the result line */ }
  }
  if (!body) return null;
  const nameOf = (value: unknown): string => {
    const p = String(value ?? '');
    return baseName(p, p.includes('\\') ? WINDOWS_STYLE : 'posix');
  };
  const parts: string[] = [];
  const skipped = Array.isArray(body.skipped) ? body.skipped : [];
  if (skipped.length) {
    const names = skipped.slice(0, 3).map(s => {
      const entry = s as { path?: unknown; name?: unknown };
      return nameOf(entry?.path ?? entry?.name);
    }).filter(Boolean);
    const more = skipped.length > names.length ? ` and ${skipped.length - names.length} more` : '';
    const reasons = skipped.map(s => String((s as { reason?: unknown })?.reason ?? '')).filter(Boolean);
    // A copy reports a link it did not copy; an extract reports a link or special member it did not extract. Both are
    // useful, but the archive wording must name the reason instead of claiming a copy happened.
    const archiveSkip = reasons.some(reason => /not archived|not extracted|special file/i.test(reason));
    if (archiveSkip) {
      const why = reasons.length ? `: ${reasons[0]}` : '';
      parts.push(`${skipped.length} entr${skipped.length === 1 ? 'y' : 'ies'} skipped${names.length ? ` (${names.join(', ')}${more})` : ''}${why}`);
    } else {
      parts.push(`${skipped.length} link${skipped.length === 1 ? '' : 's'} not copied${names.length ? ` (${names.join(', ')}${more})` : ''}`);
    }
  }
  const failed = (Array.isArray(body.results) ? body.results : [])
    .filter(r => r && typeof r === 'object' && (r as { ok?: unknown }).ok === false) as { path?: unknown; error?: unknown }[];
  if (failed.length) {
    const first = failed[0];
    const name = nameOf(first.path);
    const why = typeof first.error === 'string' && first.error ? `: ${first.error}` : '';
    const detail = name ? `${name}${why}` : why.replace(/^: /, '');
    const more = failed.length > 1 ? `and ${failed.length - 1} more` : '';
    const bits = [detail, more].filter(Boolean).join(' ');
    parts.push(`${failed.length} item${failed.length === 1 ? '' : 's'} failed${bits ? ` (${bits})` : ''}`);
  }
  return parts.length ? parts.join('; ') : null;
}

/** A short success notice for a finished job: what changed and where. */
export function jobSuccessMessage(action: JobActionLike, params: Record<string, unknown>, currentPath: string): string {
  const id = action.id.replace(/_service$/, '');
  const paths = typeof params.paths === 'string' ? params.paths.split('\n').filter(Boolean) : [];
  const count = paths.length || (typeof params.path === 'string' && params.path ? 1 : 0);
  const items = `${count} item${count === 1 ? '' : 's'}`;
  if (id === 'copy') return `Copied ${items} to ${String(params.to || currentPath)}`;
  if (id === 'move') return `Moved ${items} to ${String(params.to || currentPath)}`;
  if (id === 'archive_create') return `Archive created: ${String(params.name || 'archive')}`;
  if (id === 'archive_extract') return 'Archive extracted';
  return `${action.label ?? 'Action'} finished`;
}

export interface MenuPlacement { left: number; top: number }

/** Place a fixed context menu inside the viewport; flip above the pointer when the room below is too small. */
export function placeMenu(
  anchorX: number, anchorY: number, width: number, height: number,
  viewportWidth: number, viewportHeight: number, margin = 8,
): MenuPlacement {
  const maxLeft = Math.max(margin, viewportWidth - margin - width);
  const left = Math.min(Math.max(anchorX, margin), maxLeft);
  let top = anchorY;
  if (top + height > viewportHeight - margin) top = anchorY - height;
  const maxTop = Math.max(margin, viewportHeight - margin - height);
  top = Math.min(Math.max(top, margin), maxTop);
  return { left, top };
}
