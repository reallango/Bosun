import { describe, it, expect } from 'vitest';
import {
  archiveFormatAvailable, archiveFormatForName, archiveFormatOptions, availableFileActions, baseName, breadcrumbs, conflictingNames, createFilesState, defaultArchiveFormat, deleteConfirmation, isArchiveName, isTypingTarget, dropDirectory, dropProblem, filesActionParams, filesReducer, formatBytes, formatLimit, isSameOrInside, oversizeNotice, oversizeRowMessage, splitUploadsBySize, uploadFailureMessage, joinPath, jobResultSummary, jobSuccessMessage,
  gridIndex, normalizePath, parentPath, pathFromSearch, pdfFrameLooksBlank, pdfPreviewMode, pdfPreviewStart, searchFilterArgs, shouldCloseOnKey, shouldReclaimFocus, selectedItems, setPathInSearch, sortItems, unraidPathKind, visibleItems,
  type FileItem,
} from './files';
import {
  attributeBadges, attributesText, driveKindLabel, DRIVES_PATH, fileExtension, isDriveRootPath, isDrivesPath, isFolderRoot, isInside, linkBadge,
  listingSpace, nameProblem, parentPathInRoots, pathProblem, readResultTextInfo, resolveLinkTarget, rootUsage, sensitivePath,
} from './files';
import { validateWidgetSpec } from './spec';
import { WINDOWS_READ_RESULT } from '../../../../test/fixtures/files-windows';

const items: FileItem[] = [
  { name: 'b.txt', kind: 'file', size: 20, modified: 200 },
  { name: 'a', kind: 'dir', size: 0, modified: 100 },
  { name: '.hidden', kind: 'file', size: 1 },
  { name: 'c10', kind: 'file', size: 5 },
  { name: 'c2', kind: 'file', size: 50 },
  { name: 'link', kind: 'link', target: '/a', size: 0 },
];

describe('paths', () => {
  it('normalizes absolute and relative paths', () => {
    expect(normalizePath('/')).toBe('/');
    expect(normalizePath('/a/b/')).toBe('/a/b');
    expect(normalizePath('a//b/../c')).toBe('/a/c');
    expect(normalizePath('/../../x')).toBe('/x');
    expect(parentPath('/')).toBe('/');
    expect(parentPath('/a/b')).toBe('/a');
    expect(joinPath('/', 'x')).toBe('/x');
    expect(joinPath('/a/', 'x')).toBe('/a/x');
    expect(baseName('/a/b')).toBe('b');
    expect(baseName('/')).toBe('');
  });

  it('builds breadcrumbs from the root', () => {
    expect(breadcrumbs('/a/b')).toEqual([{ name: '/', path: '/' }, { name: 'a', path: '/a' }, { name: 'b', path: '/a/b' }]);
    expect(breadcrumbs('/')).toEqual([{ name: '/', path: '/' }]);
  });

  it('knows when a destination is inside a source', () => {
    expect(isSameOrInside('/a', '/a')).toBe(true);
    expect(isSameOrInside('/a/b', '/a')).toBe(true);
    expect(isSameOrInside('/ab', '/a')).toBe(false);
    expect(isSameOrInside('/a', '/a/b')).toBe(false);
    expect(isSameOrInside('/x', '/')).toBe(true);
  });

  it('reads and writes the path in a page query string', () => {
    expect(pathFromSearch('?path=%2Fetc%2Fnginx&x=1')).toBe('/etc/nginx');
    expect(pathFromSearch('?x=1')).toBeNull();
    expect(setPathInSearch('?x=1', '/etc/nginx')).toBe('?x=1&path=%2Fetc%2Fnginx');
    expect(setPathInSearch('?path=%2Fa', '/')).toBe('?path=%2F');
    expect(setPathInSearch('?path=%2Fa', '/', true)).toBe('');
  });
});

describe('archive names', () => {
  it('recognises the extensions the menu extracts', () => {
    expect(isArchiveName('a.zip')).toBe(true);
    expect(isArchiveName('a.tar')).toBe(true);
    expect(isArchiveName('a.tar.gz')).toBe(true);
    expect(isArchiveName('a.TGZ')).toBe(true);
    expect(isArchiveName('a.tar.xz')).toBe(true);
    expect(isArchiveName('a.txt')).toBe(false);
    expect(isArchiveName('archive')).toBe(false);
  });

  it('maps archive names to the format the Windows scripts read', () => {
    expect(archiveFormatForName('a.zip')).toBe('zip');
    expect(archiveFormatForName('a.tar')).toBe('tar');
    expect(archiveFormatForName('a.tar.gz')).toBe('tar.gz');
    expect(archiveFormatForName('a.TGZ')).toBe('tar.gz');
    expect(archiveFormatForName('a.gz')).toBeNull();
    expect(archiveFormatForName('a.tar.xz')).toBeNull();
    expect(archiveFormatForName('a.txt')).toBeNull();
  });
});
describe('paste conflicts', () => {
  it('reports only names already in the folder, exactly', () => {
    expect(conflictingNames(['a', 'b.txt', 'missing'], items)).toEqual(['a', 'b.txt']);
    expect(conflictingNames(['A'], items)).toEqual([]);
    expect(conflictingNames([], items)).toEqual([]);
  });
});

describe('listing order', () => {
  const base = { filter: '', showHidden: false, sort: 'name' as const, direction: 'asc' as const, foldersFirst: true };

  it('hides dotfiles unless asked, and filters by name', () => {
    expect(visibleItems(items, base).map(i => i.name)).toEqual(['a', 'link', 'b.txt', 'c2', 'c10']);
    expect(visibleItems(items, { ...base, showHidden: true }).map(i => i.name)).toContain('.hidden');
    expect(visibleItems(items, { ...base, filter: 'C' }).map(i => i.name)).toEqual(['c2', 'c10']);
  });

  it('keeps folders first and sorts names naturally', () => {
    expect(sortItems(items, { sort: 'name', direction: 'asc', foldersFirst: true }).map(i => i.name))
      .toEqual(['a', 'link', '.hidden', 'b.txt', 'c2', 'c10']);
    expect(sortItems(items, { sort: 'name', direction: 'desc', foldersFirst: true }).map(i => i.name))
      .toEqual(['a', 'link', 'c10', 'c2', 'b.txt', '.hidden']);
  });

  it('sorts by size, modified and type', () => {
    expect(sortItems(items, { sort: 'size', direction: 'asc', foldersFirst: false }).map(i => i.size))
      .toEqual([0, 0, 1, 5, 20, 50]);
    expect(sortItems(items, { sort: 'modified', direction: 'desc', foldersFirst: false }).map(i => i.name).slice(0, 2))
      .toEqual(['b.txt', 'a']);
    expect(sortItems(items, { sort: 'type', direction: 'asc', foldersFirst: false }).map(i => i.kind))
      .toEqual(['dir', 'file', 'file', 'file', 'file', 'link']);
  });
});

describe('the browser reducer', () => {
  it('navigates, goes back and forward, and drops the forward trail after a new turn', () => {
    let s = createFilesState({ path: '/a' });
    s = filesReducer(s, { type: 'navigate', path: '/a/b' });
    s = filesReducer(s, { type: 'navigate', path: '/a/c' });
    expect(s.history).toEqual(['/a', '/a/b', '/a/c']);
    s = filesReducer(s, { type: 'back' });
    expect(s.path).toBe('/a/b');
    s = filesReducer(s, { type: 'forward' });
    expect(s.path).toBe('/a/c');
    s = filesReducer(s, { type: 'back' });
    s = filesReducer(s, { type: 'navigate', path: '/a/d' });
    expect(s.history).toEqual(['/a', '/a/b', '/a/d']);
    expect(filesReducer(s, { type: 'forward' })).toBe(s);
  });

  it('selects one, toggles with meta and extends a range with shift', () => {
    let s = createFilesState({ path: '/' });
    const order = ['a', 'b', 'c', 'd'];
    s = filesReducer(s, { type: 'click', name: 'b', order });
    expect(s.selection).toEqual(['b']);
    s = filesReducer(s, { type: 'click', name: 'd', order, shift: true });
    expect(s.selection).toEqual(['b', 'c', 'd']);
    s = filesReducer(s, { type: 'click', name: 'c', order, meta: true });
    expect(s.selection).toEqual(['b', 'd']);
    s = filesReducer(s, { type: 'click', name: 'b', order, meta: true });
    expect(s.selection).toEqual(['d']);
    s = filesReducer(s, { type: 'selectAll', order });
    expect(s.selection).toEqual(order);
    s = filesReducer(s, { type: 'clearSelection' });
    expect(s.selection).toEqual([]);
  });

  it('clears the selection when the folder changes and keeps the clipboard', () => {
    let s = createFilesState({ path: '/a' });
    s = filesReducer(s, { type: 'click', name: 'x', order: ['x'] });
    s = filesReducer(s, { type: 'setClipboard', names: ['x'], source: '/a', mode: 'cut' });
    s = filesReducer(s, { type: 'navigate', path: '/b' });
    expect(s.selection).toEqual([]);
    expect(s.clipboard).toEqual({ names: ['x'], source: '/a', mode: 'cut' });
    s = filesReducer(s, { type: 'clearClipboard' });
    expect(s.clipboard).toBeNull();
  });

  it('toggles the direction only when the same column is chosen', () => {
    let s = createFilesState();
    s = filesReducer(s, { type: 'sort', sort: 'name' });
    expect(s.direction).toBe('desc');
    s = filesReducer(s, { type: 'sort', sort: 'size' });
    expect(s).toMatchObject({ sort: 'size', direction: 'asc' });
  });

  it('reports the selected items in listing order', () => {
    expect(selectedItems(items, ['c2', 'a']).map(i => i.name)).toEqual(['a', 'c2']);
  });

  it('drops selected names that are no longer in the reloaded listing', () => {
    let s = createFilesState({ path: '/' });
    s = filesReducer(s, { type: 'selectAll', order: ['a', 'b', 'c'] });
    s = filesReducer(s, { type: 'reconcileSelection', names: ['b', 'c', 'd'] });
    expect(s.selection).toEqual(['b', 'c']);
    expect(s.anchor).toBe('b');
    s = filesReducer(s, { type: 'reconcileSelection', names: ['d'] });
    expect(s.selection).toEqual([]);
    expect(s.anchor).toBeNull();
  });
});

describe('delete confirmation', () => {
  it('lists the count and up to five names, with a known total size', () => {
    const c = deleteConfirmation(items.slice(0, 5));
    expect(c.title).toBe('Delete 5 items?');
    expect(c.text).toContain('“b.txt”, “a”, “.hidden”, “c10”, “c2”');
    expect(c.text).toContain('Known file size 76 B');
    expect(c.text).toContain('permanent; Bosun has no trash');
    expect(c.text).toContain('includes a folder');
  });

  it('uses a folder title and stronger service-account wording', () => {
    const c = deleteConfirmation([{ name: 'dir', kind: 'dir' }], { elevated: true });
    expect(c.title).toBe('Delete folder “dir”?');
    expect(c.text).toContain('everything inside it is deleted');
    expect(c.text).toContain('service account with elevated permissions');
    expect(formatBytes(1536)).toBe('1.5 KB');
  });
});

describe('drag targets', () => {
  it('drops into a folder row, or into the current folder for empty space', () => {
    expect(dropDirectory({ path: '/a' }, { name: 'b', kind: 'dir' })).toBe('/a/b');
    expect(dropDirectory({ path: '/a' }, { name: 'b', kind: 'file' })).toBe('/a');
    expect(dropDirectory({ path: '/a' }, null)).toBe('/a');
  });

  it('refuses a folder into itself or into its own child', () => {
    const state = { path: '/a', selection: ['b'] };
    expect(dropProblem(state, null)).toMatch(/Drop onto a folder/);
    expect(dropProblem(state, { name: 'b', kind: 'dir' })).toMatch(/cannot be moved into itself/);
    expect(dropProblem({ path: '/a', selection: ['b'] }, { name: 'c', kind: 'dir' })).toBeNull();
  });
});

describe('the files layout block', () => {
  function spec(block: Record<string, unknown>) {
    return validateWidgetSpec({
      version: 2,
      data: { source: 'command', as: 'shell', parse: 'json', script: 'info', permission: 'files.view' },
      view: { type: 'layout', blocks: [block] },
      scripts: {
        info: { as: 'shell', files: { linux: 'scripts/info.sh' }, params: {} },
        list: { as: 'shell', files: { linux: 'scripts/list.sh' }, params: { path: { type: 'string', maxLength: 4096, pattern: '^[^\\x00]*$', default: '/' } } },
        act: { as: 'shell', files: { linux: 'scripts/act.sh' }, params: { path: { type: 'string', maxLength: 4096, pattern: '^[^\\x00]*$' } } },
      },
      datasets: { list: { script: 'list', permission: 'files.view' }, arch: { script: 'list', permission: 'files.view' }, caps: { script: 'list', permission: 'files.view' } },
      actions: [{ id: 'act', label: 'Act', permission: 'files.write', kind: 'script', variants: [{ script: 'act' }], params: { path: { type: 'string', maxLength: 4096, pattern: '^[^\\x00]*$' } }, script: 'act' }],
    }, ['files.view', 'files.write']);
  }

  it('accepts a files block with action slots and settings', () => {
    const r = spec({ type: 'files', dataset: 'list', pathParam: 'path', startPath: '/srv', upload: 'act', open: 'act', preview: 'act', previewStream: 'act', terminal: 'act', archiveList: 'arch', capabilities: 'caps', edit: 'act', download: 'act', rename: 'act', copy: 'act', move: 'act', delete: 'act', newFolder: 'act', newFile: 'act', actions: ['act'], elevated: { act: 'act' }, settings: { showHidden: 'showHidden', sort: 'defaultSort', look: 'look' } });
    expect(r.ok, r.ok ? '' : r.error).toBe(true);
    if (!r.ok) return;
    expect(r.value.view).toMatchObject({ type: 'layout', blocks: [{ type: 'files', dataset: 'list', upload: 'act', previewStream: 'act', terminal: 'act', archiveList: 'arch', capabilities: 'caps', elevated: { act: 'act' }, settings: { showHidden: 'showHidden' } }] });
  });

  it('refuses an unknown action, dataset or setting', () => {
    expect(spec({ type: 'files', dataset: 'list', upload: 'nope' }).ok).toBe(false);
    expect(spec({ type: 'files', dataset: 'bad name' }).ok).toBe(false);
    expect(spec({ type: 'files', dataset: 'list', settings: { sort: 'not a key' } }).ok).toBe(false);
    expect(spec({ type: 'files', dataset: 'list', actions: [] }).ok).toBe(false);
    expect(spec({ type: 'files', dataset: 'list', archiveList: 'bad name' }).ok).toBe(false);
    expect(spec({ type: 'files', dataset: 'list', capabilities: 'bad name' }).ok).toBe(false);
    expect(spec({ type: 'files', dataset: 'list', elevated: { act: 'nope' } }).ok).toBe(false);
  });
});


describe('the parameters the block sends an action', () => {
  const action = { params: { path: {}, name: {}, paths: {}, to: {}, dir: {}, recursive: {}, overwrite: {} } };
  it('fills a row action from the target and a bulk action from the selection', () => {
    expect(filesActionParams(action, { path: '/srv', selected: [], target: { name: 'a.txt', kind: 'file' } }))
      .toMatchObject({ path: '/srv/a.txt', name: 'a.txt', paths: '/srv/a.txt', to: '/srv', dir: '/srv', recursive: false, overwrite: false });
    expect(filesActionParams(action, { path: '/srv', selected: items.slice(0, 2) }))
      .toMatchObject({ path: '/srv', name: 'b.txt', paths: '/srv/b.txt\n/srv/a', to: '/srv', dir: '/srv' });
  });
  it('lets the caller override a convention and skip one with an explicit undefined', () => {
    expect(filesActionParams(action, { path: '/srv', selected: [], target: { name: 'a.txt', kind: 'file' }, extra: { to: '/srv/sub', paths: undefined } }))
      .toEqual({ path: '/srv/a.txt', name: 'a.txt', to: '/srv/sub', dir: '/srv', recursive: false, overwrite: false });
    expect(filesActionParams({ params: { group: {} } }, { path: '/srv', selected: [], extra: { group: '' } })).toEqual({ group: '' });
  });
  it('takes an argument from the instance setting when one is mapped', () => {
    expect(filesActionParams({ params: { jail: {} } }, { path: '/srv', selected: [], argMap: { jail: 'root' }, config: { root: '/data' } })).toEqual({ jail: '/data' });
  });
  it('sends a 20-item paste or bulk action as one paths value, not one request per item', () => {
    const many = Array.from({ length: 20 }, (_, i) => ({ name: `file ${i}`, kind: 'file' as const }));
    const params = filesActionParams({ params: { paths: {}, to: {}, dir: {} } }, { path: '/srv', selected: many, extra: { to: '/srv/dest' } });
    expect(String(params.paths).split('\n')).toHaveLength(20);
    expect(params).toMatchObject({ to: '/srv/dest', dir: '/srv' });
  });
});


describe('search filters and keyboard targets', () => {
  it('sends no size or age filter when the boxes are blank or neutral', () => {
    expect(searchFilterArgs({ query: '', kind: 'any', minKb: '', maxKb: '', days: '' })).toEqual({});
    expect(searchFilterArgs({ query: 'log', kind: 'any', minKb: '', maxKb: '', days: '' })).toEqual({ query: 'log' });
  });

  it('sends only the positive filters and keeps the script neutral values out', () => {
    expect(searchFilterArgs({ query: 'x', kind: 'file', minKb: '2', maxKb: '', days: '7', now: 1_700_000_000_000 })).toEqual({
      query: 'x', kind: 'file', min_size: '2048', modified_since: '1699395200',
    });
    expect(searchFilterArgs({ minKb: '0', maxKb: '-1', days: 'nope' })).toEqual({});
  });

  it('ignores list shortcuts inside a text field, select or contenteditable', () => {
    expect(isTypingTarget({ tagName: 'INPUT' })).toBe(true);
    expect(isTypingTarget({ tagName: 'textarea' })).toBe(true);
    expect(isTypingTarget({ tagName: 'SELECT' })).toBe(true);
    expect(isTypingTarget({ tagName: 'DIV', isContentEditable: true })).toBe(true);
    expect(isTypingTarget({ tagName: 'DIV' })).toBe(false);
    expect(isTypingTarget(null)).toBe(false);
  });
});


describe('archive tools and job notices', () => {
  it('annotates and disables formats the host does not have', () => {
    const options = archiveFormatOptions({ zip: false, tar: true, gzip: true });
    expect(options.find(o => o.value === 'zip')).toMatchObject({ available: false, label: 'zip (not installed on this host)' });
    expect(options.find(o => o.value === 'tar.gz')?.available).toBe(true);
    expect(archiveFormatAvailable({ zip: false }, 'zip')).toBe(false);
    expect(defaultArchiveFormat({ zip: false })).toBe('tar.gz');
    expect(defaultArchiveFormat({ tar: false, gzip: false, zip: true })).toBe('zip');
    expect(defaultArchiveFormat(null)).toBe('tar.gz');
  });

  it('describes a finished copy, move or archive with its count and destination', () => {
    expect(jobSuccessMessage({ id: 'copy' }, { paths: '/a\n/b\n/c', to: '/dest' }, '/tmp')).toBe('Copied 3 items to /dest');
    expect(jobSuccessMessage({ id: 'move_service' }, { path: '/a', to: '/dest' }, '/tmp')).toBe('Moved 1 item to /dest');
    expect(jobSuccessMessage({ id: 'archive_create' }, { name: 'backup.tar.gz' }, '/tmp')).toBe('Archive created: backup.tar.gz');
    expect(jobSuccessMessage({ id: 'other', label: 'Scan' }, {}, '/tmp')).toBe('Scan finished');
  });
});

describe('grid keyboard movement', () => {
  it('moves by one cell and wraps only at the edges', () => {
    expect(gridIndex(4, 'ArrowLeft', 7, 3)).toBe(3);
    expect(gridIndex(4, 'ArrowRight', 7, 3)).toBe(5);
    expect(gridIndex(0, 'ArrowLeft', 7, 3)).toBe(0);
    expect(gridIndex(6, 'ArrowRight', 7, 3)).toBe(6);
  });

  it('moves by a row and clamps a partial last row', () => {
    expect(gridIndex(4, 'ArrowUp', 7, 3)).toBe(1);
    expect(gridIndex(1, 'ArrowDown', 7, 3)).toBe(4);
    expect(gridIndex(4, 'ArrowDown', 7, 3)).toBe(6);
    expect(gridIndex(6, 'ArrowDown', 7, 3)).toBe(6);
    expect(gridIndex(1, 'ArrowUp', 7, 3)).toBe(0);
  });

  it('handles one column, Home/End, empty lists and an unset cursor', () => {
    expect(gridIndex(3, 'ArrowDown', 7, 1)).toBe(4);
    expect(gridIndex(3, 'ArrowUp', 7, 1)).toBe(2);
    expect(gridIndex(4, 'Home', 7, 3)).toBe(0);
    expect(gridIndex(4, 'End', 7, 3)).toBe(6);
    expect(gridIndex(-1, 'ArrowDown', 7, 3)).toBe(0);
    expect(gridIndex(0, 'ArrowDown', 0, 3)).toBe(-1);
    expect(gridIndex(0, 'ArrowDown', 7, 0)).toBe(1);
  });
});

describe('PDF preview mode', () => {
  it('uses the inline viewer only when the browser reports one', () => {
    expect(pdfPreviewMode({ pdfViewerEnabled: true })).toBe('inline');
    expect(pdfPreviewMode({ pdfViewerEnabled: false })).toBe('fallback');
    expect(pdfPreviewMode({})).toBe('fallback');
    expect(pdfPreviewMode(null)).toBe('fallback');
  });

  it('starts a preview without the previous file state', () => {
    expect(pdfPreviewStart({ pdfViewerEnabled: true })).toEqual({ mode: 'inline', error: false, loaded: false });
    expect(pdfPreviewStart({ pdfViewerEnabled: false })).toEqual({ mode: 'fallback', error: false, loaded: false });
    expect(pdfPreviewStart(null)).toEqual({ mode: 'fallback', error: false, loaded: false });
  });

  it('closes a preview only on Escape', () => {
    expect(shouldCloseOnKey('Escape')).toBe(true);
    expect(shouldCloseOnKey('Esc')).toBe(false);
    expect(shouldCloseOnKey('Enter')).toBe(false);
  });

  it('reclaims focus from the PDF frame only briefly and before the person uses it', () => {
    expect(shouldReclaimFocus({ activeIsFrame: true, msSinceOpen: 700, windowMs: 2_000, userInteracted: false })).toBe(true);
    expect(shouldReclaimFocus({ activeIsFrame: true, msSinceOpen: 2_000, windowMs: 2_000, userInteracted: false })).toBe(true);
    expect(shouldReclaimFocus({ activeIsFrame: true, msSinceOpen: 2_001, windowMs: 2_000, userInteracted: false })).toBe(false);
    expect(shouldReclaimFocus({ activeIsFrame: true, msSinceOpen: 700, windowMs: 2_000, userInteracted: true })).toBe(false);
    expect(shouldReclaimFocus({ activeIsFrame: false, msSinceOpen: 700, windowMs: 2_000, userInteracted: false })).toBe(false);
    expect(shouldReclaimFocus({ activeIsFrame: true, msSinceOpen: -1, windowMs: 2_000, userInteracted: false })).toBe(false);
  });

  it('still reclaims when the pointer only entered the frame and did not press', () => {
    // Pointer entry/hover must not set userInteracted; only a real press does.
    expect(shouldReclaimFocus({ activeIsFrame: true, msSinceOpen: 700, windowMs: 2_000, userInteracted: false })).toBe(true);
  });

  it('recognises the empty HTML shell WebKit shows when it has no PDF viewer', () => {
    expect(pdfFrameLooksBlank({ contentType: 'text/html', bodyChildCount: 0, hasEmbed: false })).toBe(true);
    expect(pdfFrameLooksBlank({ contentType: 'text/html; charset=utf-8', bodyChildCount: 0 })).toBe(true);
    expect(pdfFrameLooksBlank({ contentType: 'text/html', bodyChildCount: 1, hasEmbed: false })).toBe(false);
    expect(pdfFrameLooksBlank({ contentType: 'text/html', bodyChildCount: 0, hasEmbed: true })).toBe(false);
    expect(pdfFrameLooksBlank({ contentType: 'application/pdf', bodyChildCount: 0, hasEmbed: false })).toBe(false);
    expect(pdfFrameLooksBlank({})).toBe(false);
  });
});

describe('available file actions', () => {
  const choices = [
    { key: 'open', actionId: 'open' },
    { key: 'download', actionId: 'download' },
    { key: 'upload', actionId: 'upload' },
    { key: 'delete', actionId: 'delete' },
    { key: 'chmod', actionId: 'chmod' },
    { key: 'delete_service', actionId: 'delete_service' },
    { key: 'upload_service', actionId: 'upload_service' },
  ];
  const all = new Set(choices.map(c => c.actionId!));
  const operator = new Set(['open', 'download', 'upload', 'chmod', 'delete_service', 'upload_service']);
  const viewer = new Set(['open', 'download']);
  const serviceWithoutElevated = new Set(['open', 'download', 'upload', 'delete', 'chmod']);

  it('shows every configured action to an admin', () => {
    expect(Array.from(availableFileActions(choices, all))).toEqual(['open', 'download', 'upload', 'delete', 'chmod', 'delete_service', 'upload_service']);
  });

  it('hides delete and elevated entries from an operator without those grants', () => {
    const allowed = availableFileActions(choices, operator);
    expect(allowed.has('delete')).toBe(false);
    expect(allowed.has('chmod')).toBe(true);
    expect(allowed.has('delete_service')).toBe(true);
    expect(allowed.has('upload_service')).toBe(true);
  });

  it('hides every write action from a viewer', () => {
    expect(Array.from(availableFileActions(choices, viewer))).toEqual(['open', 'download']);
  });

  it('hides a service action when its own permission was not granted', () => {
    const allowed = availableFileActions(choices, serviceWithoutElevated);
    expect(allowed.has('delete')).toBe(true);
    expect(allowed.has('delete_service')).toBe(false);
    expect(allowed.has('upload_service')).toBe(false);
  });
});

describe('Unraid path kinds', () => {
  it('tells the user views, array disks and pools apart', () => {
    expect(unraidPathKind('/mnt/user')).toBe('user');
    expect(unraidPathKind('/mnt/user/appdata')).toBe('user');
    expect(unraidPathKind('/mnt/user0/media')).toBe('user');
    expect(unraidPathKind('/mnt/disk1')).toBe('array');
    expect(unraidPathKind('/mnt/disk12/share/file')).toBe('array');
    expect(unraidPathKind('/mnt/cache/appdata')).toBe('array');
    expect(unraidPathKind('/mnt')).toBe('other');
    expect(unraidPathKind('/mnt/disks/unassigned')).toBe('other');
    expect(unraidPathKind('/mnt/remotes/server')).toBe('other');
  });

  it('recognises the flash drive and ignores trailing slashes', () => {
    expect(unraidPathKind('/boot')).toBe('boot');
    expect(unraidPathKind('/boot/config/')).toBe('boot');
    expect(unraidPathKind('/mnt/user/')).toBe('user');
    expect(unraidPathKind('/mnt/disk1/')).toBe('array');
    expect(unraidPathKind('/home')).toBe('other');
    expect(unraidPathKind('/')).toBe('other');
  });
});

describe('upload size limit', () => {
  const GiB = 1024 ** 3;
  it('writes a limit without a trailing .0', () => {
    expect(formatLimit(2 * GiB)).toBe('2 GB');
    expect(formatLimit(256 * 1024 * 1024)).toBe('256 MB');
    expect(formatLimit(1.5 * GiB)).toBe('1.5 GB');
  });
  it('accepts a file of exactly the limit and skips anything over it', () => {
    const files = [{ name: 'a', size: 5 }, { name: 'b', size: 2 * GiB }, { name: 'c', size: 2 * GiB + 1 }];
    const r = splitUploadsBySize(files, 2 * GiB);
    expect(r.accepted.map(f => f.name)).toEqual(['a', 'b']);
    expect(r.tooLarge.map(f => f.name)).toEqual(['c']);
  });
  it('does not check when the action declares no limit', () => {
    const files = [{ name: 'huge', size: 10 * GiB }];
    expect(splitUploadsBySize(files, undefined)).toEqual({ accepted: files, tooLarge: [] });
    expect(splitUploadsBySize(files, 0)).toEqual({ accepted: files, tooLarge: [] });
  });
  it('names the file, its size and the limit', () => {
    expect(oversizeRowMessage({ size: 2.1 * GiB }, 2 * GiB)).toBe('Not uploaded: 2.1 GB is over the 2 GB limit');
    expect(oversizeNotice([{ name: 'x.iso', size: 3 * GiB }], 2 * GiB)).toBe('"x.iso" was not uploaded: it is 3.0 GB, and uploads are limited to 2 GB per file.');
  });
  it('summarises several skipped files', () => {
    const f = (n: string) => ({ name: n, size: 3 * GiB });
    expect(oversizeNotice([f('a'), f('b')], 2 * GiB)).toBe('2 files were not uploaded because uploads are limited to 2 GB per file: "a", "b".');
    expect(oversizeNotice([f('a'), f('b'), f('c'), f('d'), f('e')], 2 * GiB)).toContain('"a", "b", "c", and 2 more');
  });
});

describe('upload failure message', () => {
  const GiB = 1024 ** 3;
  it("uses Bosun's own message when the response is JSON", () => {
    expect(uploadFailureMessage(409, '{"error":{"message":"The destination exists"}}', 2 * GiB)).toBe('The destination exists');
    expect(uploadFailureMessage(413, '{"error":{"message":"The file is larger than the 2 GB a stream action accepts here."}}', 2 * GiB)).toBe('The file is larger than the 2 GB a stream action accepts here.');
  });
  it('explains a 413 that did not come from Bosun', () => {
    const html = '<html><head><title>413 Payload Too Large</title></head><body>cloudflare</body></html>';
    const m = uploadFailureMessage(413, html, 2 * GiB);
    expect(m).toContain('HTTP 413');
    expect(m).toContain('in front of Bosun');
    expect(m).toContain('2 GB');
    expect(m).toContain('100 MB');
    expect(uploadFailureMessage(413, '', undefined)).toBe('Refused as too large (HTTP 413) by something in front of Bosun.');
  });
  it('keeps the plain status for other non-JSON failures', () => {
    expect(uploadFailureMessage(502, '<html>Bad gateway</html>', 2 * GiB)).toBe('HTTP 502');
    expect(uploadFailureMessage(500, '{"error":{}}', 2 * GiB)).toBe('HTTP 500');
  });
});

describe('windows paths', () => {
  const W = 'windows' as const;

  it('normalizes drive and UNC paths with mixed separators', () => {
    expect(normalizePath('C:\\', W)).toBe('C:\\');
    expect(normalizePath('c:/Users//me/', W)).toBe('C:\\Users\\me');
    expect(normalizePath('C:\\Users\\..\\..\\Windows', W)).toBe('C:\\Windows');
    expect(normalizePath('C:\\..\\..', W)).toBe('C:\\');
    expect(normalizePath('C:\\Users\\me\\', W)).toBe('C:\\Users\\me');
    expect(normalizePath('\\\\server\\share\\dir\\..\\x', W)).toBe('\\\\server\\share\\x');
    expect(normalizePath('\\\\server\\share\\..\\..', W)).toBe('\\\\server\\share');
    expect(normalizePath('\\\\?\\C:\\Users\\me', W)).toBe('C:\\Users\\me');
    expect(normalizePath('\\\\?\\UNC\\server\\share\\x', W)).toBe('\\\\server\\share\\x');
    const long = `C:\\${'a'.repeat(300)}`;
    expect(normalizePath(long, W)).toBe(long);
  });

  it('refuses drive-relative, relative and incomplete UNC paths', () => {
    expect(normalizePath('C:foo', W)).toBe(DRIVES_PATH);
    expect(normalizePath('C:', W)).toBe(DRIVES_PATH);
    expect(normalizePath('foo\\bar', W)).toBe(DRIVES_PATH);
    expect(normalizePath('\\\\server', W)).toBe(DRIVES_PATH);
    expect(normalizePath('', W)).toBe(DRIVES_PATH);
    expect(isDrivesPath('')).toBe(true);
    expect(isDrivesPath('/')).toBe(false);
  });

  it('walks up without leaving the drive or share', () => {
    expect(parentPath('C:\\Users\\me', W)).toBe('C:\\Users');
    expect(parentPath('C:\\Users', W)).toBe('C:\\');
    expect(parentPath('C:\\', W)).toBe(DRIVES_PATH);
    expect(parentPath(DRIVES_PATH, W)).toBe(DRIVES_PATH);
    expect(parentPath('\\\\server\\share\\dir', W)).toBe('\\\\server\\share');
    expect(parentPath('\\\\server\\share', W)).toBe(DRIVES_PATH);
  });

  it('joins paths and reads base names', () => {
    expect(joinPath('C:\\', 'Users', W)).toBe('C:\\Users');
    expect(joinPath('C:\\Users', 'me', W)).toBe('C:\\Users\\me');
    expect(joinPath('\\\\server\\share', 'x', W)).toBe('\\\\server\\share\\x');
    expect(baseName('C:\\Users\\me', W)).toBe('me');
    expect(baseName('C:\\', W)).toBe('C:');
    expect(baseName(DRIVES_PATH, W)).toBe('');
    expect(baseName('\\\\server\\share', W)).toBe('share');
  });

  it('builds breadcrumbs from This PC', () => {
    expect(breadcrumbs(DRIVES_PATH, W)).toEqual([{ name: 'This PC', path: DRIVES_PATH }]);
    expect(breadcrumbs('C:\\Users\\me', W)).toEqual([
      { name: 'This PC', path: '' },
      { name: 'C:', path: 'C:\\' },
      { name: 'Users', path: 'C:\\Users' },
      { name: 'me', path: 'C:\\Users\\me' },
    ]);
    expect(breadcrumbs('\\\\server\\share\\dir', W)).toEqual([
      { name: 'This PC', path: '' },
      { name: '\\\\server\\share', path: '\\\\server\\share' },
      { name: 'dir', path: '\\\\server\\share\\dir' },
    ]);
  });

  it('stops Up and breadcrumbs at a folder root', () => {
    const jail = [{ path: 'C:\\bosun-sweep-scratch' }];
    expect(isFolderRoot(jail[0], W)).toBe(true);
    expect(isFolderRoot({ path: 'C:\\' }, W)).toBe(false);
    expect(isDriveRootPath('C:\\', W)).toBe(true);
    expect(isDriveRootPath('\\\\server\\share', W)).toBe(true);
    expect(parentPathInRoots('C:\\bosun-sweep-scratch\\sub', jail, W)).toBe('C:\\bosun-sweep-scratch');
    expect(parentPathInRoots('C:\\bosun-sweep-scratch', jail, W)).toBe(DRIVES_PATH);
    expect(parentPathInRoots('C:\\Users', jail, W)).toBe('C:\\');
    expect(parentPathInRoots('C:\\Users', [{ path: 'C:\\' }], W)).toBe('C:\\');
    expect(parentPathInRoots('C:\\', [{ path: 'C:\\' }], W)).toBe(DRIVES_PATH);
    expect(breadcrumbs('C:\\bosun-sweep-scratch\\sub', W, jail)).toEqual([
      { name: 'This PC', path: DRIVES_PATH },
      { name: 'bosun-sweep-scratch', path: 'C:\\bosun-sweep-scratch' },
      { name: 'sub', path: 'C:\\bosun-sweep-scratch\\sub' },
    ]);
    expect(breadcrumbs('C:\\Users\\me', W, [{ path: 'C:\\' }])).toHaveLength(4);
  });

  it('compares case-insensitively with a separator boundary', () => {
    expect(isSameOrInside('c:\\users\\ME', 'C:\\Users', W)).toBe(true);
    expect(isSameOrInside('C:\\Users2', 'C:\\Users', W)).toBe(false);
    expect(isInside('C:\\Users', 'C:\\Users', W)).toBe(false);
    expect(isInside('C:\\Users\\me', 'C:\\Users', W)).toBe(true);
    expect(isSameOrInside('C:\\anything', DRIVES_PATH, W)).toBe(true);
    expect(isSameOrInside('\\\\SERVER\\Share\\x', '\\\\server\\share', W)).toBe(true);
  });

  it('rejects names Windows cannot store', () => {
    expect(nameProblem('notes.txt', W)).toBeNull();
    expect(nameProblem('a:b.txt', W)).toContain('cannot contain');
    expect(nameProblem('a<b', W)).toContain('cannot contain');
    expect(nameProblem('trailing.', W)).toContain('dot or a space');
    expect(nameProblem('trailing ', W)).toContain('dot or a space');
    expect(nameProblem('CON', W)).toContain('reserved');
    expect(nameProblem('con.txt', W)).toContain('reserved');
    expect(nameProblem('LPT9', W)).toContain('reserved');
    expect(nameProblem('CONSOLE', W)).toBeNull();
    expect(nameProblem('', W)).toContain('required');
    expect(nameProblem('a:b', 'posix')).toBeNull();
  });

  it('validates path input', () => {
    expect(pathProblem('C:\\Users', W)).toBeNull();
    expect(pathProblem('c:/Users', W)).toBeNull();
    expect(pathProblem('\\\\server\\share', W)).toBeNull();
    expect(pathProblem('C:foo', W)).toContain('backslash');
    expect(pathProblem('Users', W)).toContain('drive letter');
    expect(pathProblem('\\\\server', W)).toContain('server and a share');
    expect(pathProblem('anything', 'posix')).toBeNull();
    expect(pathProblem('/srv/backups', 'posix')).toBeNull();
    expect(pathProblem('C:\\Users', 'posix')).toContain('POSIX');
    expect(pathProblem('\\\\server\\share', 'posix')).toContain('POSIX');
  });

  it('reads extensions from Windows names', () => {
    expect(fileExtension('C:\\x\\archive.TAR.GZ')).toBe('gz');
    expect(fileExtension('README')).toBe('');
    expect(isArchiveName('setup.zip')).toBe(true);
    expect(isArchiveName('C:\\setup.ZIP')).toBe(true);
  });

  it('resolves link targets, including relative ones', () => {
    expect(resolveLinkTarget('C:\\Users\\me', 'C:\\Windows', W)).toBe('C:\\Windows');
    expect(resolveLinkTarget('C:\\Users\\me', '..\\you', W)).toBe('C:\\Users\\you');
    expect(resolveLinkTarget('C:\\Users\\me', 'docs', W)).toBe('C:\\Users\\me\\docs');
    expect(resolveLinkTarget('/a', '../b')).toBe('/b');
  });

  it('sorts Windows names case-insensitively', () => {
    const state = { sort: 'name' as const, direction: 'asc' as const, foldersFirst: true };
    const names = sortItems([
      { name: 'beta', kind: 'file' },
      { name: 'Alpha', kind: 'file' },
      { name: 'alpha2', kind: 'file' },
    ], state, W).map(item => item.name);
    expect(names).toEqual(['Alpha', 'alpha2', 'beta']);
  });

  it('hides system files unless hidden entries are shown', () => {
    const list: FileItem[] = [{ name: 'Windows', kind: 'dir', system: true, hidden: true }, { name: 'Users', kind: 'dir' }];
    const base = { filter: '', sort: 'name' as const, direction: 'asc' as const, foldersFirst: true };
    expect(visibleItems(list, { ...base, showHidden: false }, W).map(item => item.name)).toEqual(['Users']);
    expect(visibleItems(list, { ...base, showHidden: true }, W).map(item => item.name)).toEqual(['Users', 'Windows']);
  });

  it('builds Windows action parameters', () => {
    const action = { params: { path: {}, name: {}, paths: {}, to: {}, dir: {} } };
    expect(filesActionParams(action, {
      path: 'C:\\Users', selected: [{ name: 'a.txt', kind: 'file' }], target: { name: 'b.txt', kind: 'file' }, style: W,
    })).toEqual({ path: 'C:\\Users\\b.txt', name: 'b.txt', paths: 'C:\\Users\\b.txt', to: 'C:\\Users', dir: 'C:\\Users' });
  });

  it('starts at the drives level, navigates and goes up', () => {
    let state = createFilesState({ style: W });
    expect(state.path).toBe(DRIVES_PATH);
    state = filesReducer(state, { type: 'navigate', path: 'c:/Users/me' });
    expect(state.path).toBe('C:\\Users\\me');
    state = filesReducer(state, { type: 'up' });
    expect(state.path).toBe('C:\\Users');
    state = filesReducer(state, { type: 'setClipboard', names: ['x'], source: 'c:/Users', mode: 'copy' });
    expect(state.clipboard?.source).toBe('C:\\Users');
    state = filesReducer(state, { type: 'setStyle', style: 'posix', path: '/' });
    expect(state.style).toBe('posix');
    expect(state.path).toBe('/');
  });

  it('keeps query paths in their style', () => {
    expect(pathFromSearch('?path=C%3A%5CUsers', W)).toBe('C:\\Users');
    expect(setPathInSearch('', DRIVES_PATH, true, W)).toBe('');
    expect(setPathInSearch('', 'C:\\Users', false, W)).toContain('path=C%3A%5CUsers');
  });
});

describe('windows metadata', () => {
  const W = 'windows' as const;

  it('labels drives and reports their usage', () => {
    expect(driveKindLabel('fixed')).toBe('Local disk');
    expect(driveKindLabel('removable')).toBe('Removable disk');
    expect(driveKindLabel('network')).toBe('Network drive');
    expect(driveKindLabel('cdrom')).toBe('CD/DVD drive');
    expect(driveKindLabel('ram')).toBe('RAM disk');
    expect(driveKindLabel(undefined)).toBe('Drive');
    expect(rootUsage({ free: 50, total: 100 })).toEqual({ percent: 50, text: '50 B free of 100 B' });
    expect(rootUsage({ free: 0, total: 0 })).toBeNull();
    expect(rootUsage({})).toBeNull();
  });

  it('badges links and blocks the ones that cannot open', () => {
    expect(linkBadge({ link: 'junction', target: 'C:\\x' })).toMatchObject({ text: 'junction', usable: true });
    expect(linkBadge({ link: 'mount' })?.text).toBe('mount point');
    expect(linkBadge({ link: 'symlink' })?.text).toBe('link');
    const outside = linkBadge({ link: 'symlink', target: 'D:\\x', outside: true })!;
    expect(outside.usable).toBe(false);
    expect(outside.reason).toContain('outside');
    expect(outside.title).toContain('won’t open');
    expect(linkBadge({ link: 'symlink', broken: true })?.reason).toContain('does not exist');
    expect(linkBadge({ link: 'symlink', invalid: true })?.usable).toBe(false);
    expect(linkBadge({})).toBeNull();
  });

  it('shows the Windows attribute letters', () => {
    expect(attributesText({ readonly: true, hidden: true, system: true })).toBe('R H S');
    expect(attributeBadges({ hidden: true })).toEqual([{ key: 'H', title: 'Hidden' }]);
    expect(attributesText({})).toBe('');
  });

  it('recognises sensitive Windows paths without changing POSIX', () => {
    expect(sensitivePath('C:\\Users\\me\\.ssh\\id_rsa', W)).toBe(true);
    expect(sensitivePath('C:\\Users\\me\\id_rsa', W)).toBe(true);
    expect(sensitivePath('C:\\Windows\\System32\\config\\SAM', W)).toBe(true);
    expect(sensitivePath('C:\\Windows\\System32\\config\\SAM.bak', W)).toBe(true);
    expect(sensitivePath('C:\\certs\\site.pfx', W)).toBe(true);
    expect(sensitivePath('C:\\Users\\me\\NTUSER.DAT', W)).toBe(true);
    expect(sensitivePath('C:\\Users\\me\\notes.txt', W)).toBe(false);
    expect(sensitivePath('/etc/shadow')).toBe(true);
    expect(sensitivePath('/home/me/notes.txt')).toBe(false);
  });

  it('plumbs the read result encoding and newlines through', () => {
    expect(readResultTextInfo({ encoding: 'utf16le', newlines: 'crlf' })).toEqual({ encoding: 'utf16le', newline: 'crlf' });
    expect(readResultTextInfo({ encoding: 'utf8-bom', newlines: 'lf', newline: 'crlf' })).toEqual({ encoding: 'utf8-bom', newline: 'lf' });
    expect(readResultTextInfo(WINDOWS_READ_RESULT)).toEqual({ encoding: 'utf8-bom', newline: 'crlf' });
    expect(readResultTextInfo({ encoding: 'utf8', newline: 'crlf' })).toEqual({ encoding: 'utf8', newline: 'crlf' });
    expect(readResultTextInfo({ encoding: 'other' })).toEqual({ encoding: 'other' });
    expect(readResultTextInfo(null)).toEqual({});
  });

  it('accepts the dataset fs_total spelling', () => {
    expect(listingSpace({ free: 5, fs_total: 10 })).toEqual({ free: 5, total: 10 });
    expect(listingSpace({ free: 5, fsTotal: 10 })).toEqual({ free: 5, total: 10 });
    expect(listingSpace(null)).toEqual({ free: undefined, total: undefined });
  });

  it('summarizes the links and failures a Windows copy reported', () => {
    const line = (body: Record<string, unknown>) => JSON.stringify(body);
    const log = [
      'Copied 2 items; 1 link not copied',
      line({ ok: true, count: 2, touched: ['C:\\x'], skipped: [{ path: 'C:\\x\\docs-link', reason: 'link (not copied)' }] }),
    ].join('\n');
    expect(jobResultSummary(log)).toBe('1 link not copied (docs-link)');
    expect(jobResultSummary(line({ ok: true, touched: ['C:\\x'], skipped: [{ name: 'docs/link', reason: 'link (not extracted)' }] }))).toBe('1 entry skipped (link): link (not extracted)');
    expect(jobResultSummary(line({ ok: false, count: 1, results: [{ path: 'C:\\x\\locked.txt', ok: false, error: 'file is in use by another process' }] })))
      .toBe('1 item failed (locked.txt: file is in use by another process)');
    const both = line({
      ok: false, count: 0,
      skipped: [{ path: 'C:\\x\\a-link', reason: 'link (not copied)' }, { path: 'C:\\x\\b-link', reason: 'link (not copied)' }],
      results: [{ path: 'C:\\x\\c.txt', ok: false, error: 'permission denied' }, { path: 'C:\\x\\d.txt', ok: false, error: 'permission denied' }],
    });
    expect(jobResultSummary(both)).toBe('2 links not copied (a-link, b-link); 2 items failed (c.txt: permission denied and 1 more)');
    // A POSIX path is named with POSIX rules, and an ordinary job reports nothing extra.
    expect(jobResultSummary(line({ results: [{ path: '/home/me/x.txt', ok: false, error: 'permission denied' }] })))
      .toBe('1 item failed (x.txt: permission denied)');
    expect(jobResultSummary('DONE Copied 2 items')).toBeNull();
    expect(jobResultSummary(line({ error: 'exists' }))).toBeNull();
    expect(jobResultSummary('')).toBeNull();
  });
});
