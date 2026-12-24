/**
 * An in-memory `TransferPort` for the engine tests. It has no SSH, no File Manager and no real disk: a tree lives in a
 * Map, and each operation can be told to fail at a chosen point so every safety rule can be exercised.
 */
import { createHash } from 'crypto';
import { Readable, Writable } from 'stream';
import { uniqueName } from '../names';
import { TransferFatalError, type TransferConflict, type TransferDeleteOptions, type TransferDeleteResult, type TransferDownloadSession, type TransferEntryKind, type TransferFileRef, type TransferManifest,
  TransferManifestEntry, TransferPort, TransferUploadSession,
} from '../types';

export interface Deferred<T = void> {
  promise: Promise<T>;
  resolve: (value: T) => void;
  reject: (error: Error) => void;
}

export function deferred<T = void>(): Deferred<T> {
  let resolve!: (value: T) => void;
  let reject!: (error: Error) => void;
  const promise = new Promise<T>((res, rej) => { resolve = res; reject = rej; });
  promise.catch(() => undefined);
  return { promise, resolve, reject };
}

export interface FakeNode {
  kind: TransferEntryKind;
  data: Buffer;
  modified: number;
  target?: string;
}

export type FakeInitial = string | Buffer | { kind?: TransferEntryKind; data?: string | Buffer; modified?: number; target?: string };

export interface FakePortOptions {
  serverId?: string;
  platform?: string;
  family?: 'posix' | 'powershell';
  separator?: '/' | '\\';
  caseInsensitive?: boolean;
  maxPathLength?: number;
  free?: number;
  truncated?: boolean;
  chunkSize?: number;
  downloadDelayMs?: number;
  initial?: Record<string, FakeInitial>;
  fail?: Partial<Record<'tree' | 'download' | 'upload' | 'hash' | 'mkdir' | 'rename' | 'stat' | 'freeSpace' | 'delete', string[] | boolean>>;
  fatal?: Partial<Record<'download' | 'upload' | 'hash', string[] | boolean>>;
  downloadErrorAt?: Record<string, number>;
  uploadErrorAt?: Record<string, number>;
  uploadError?: Record<string, string>;
  corruptUpload?: string[];
  truncateUpload?: string[];
  changeSourceAfterDownload?: string[];
  deleteMismatch?: string[];
  deletePartialFail?: string[];
  noSetMtime?: boolean;
  /** Rows appended to every manifest, for a listing no real host produces (a duplicate name, a case clash). */
  extraEntries?: TransferManifestEntry[];
  /** Stop the tree after this many entries and set truncated, like the real script's cap. */
  treeLimit?: number;
  /** Folder rels the tree lists with unreadable:true and does not descend into. */
  unreadableDirs?: string[];
  /** Absolute folder paths that `list` refuses, like a folder the account cannot enter. */
  unlistableDirs?: string[];
  gates?: Partial<Record<'openDownload' | 'openUpload' | 'hash' | 'deleteVerified' | 'rename' | 'mkdir', Deferred>>;
  /** A tree shared with another port: two server entries that reach one storage. */
  store?: Map<string, FakeNode>;
  /** A rename that takes effect and then reports an error, like a lost answer after the host replaced the file. */
  renameAfterApplyError?: string[] | boolean;
}

function toKey(path: string): string {
  let p = String(path ?? '').replace(/\\/g, '/');
  if (/^[A-Za-z]:\/?$/.test(p)) return `${p[0].toUpperCase()}:`;
  p = p.replace(/\/+/g, '/');
  if (!p.startsWith('/') && !/^[A-Za-z]:\//.test(p)) p = `/${p}`;
  if (p.length > 1 && p.endsWith('/')) p = p.slice(0, -1);
  return p;
}

function keyParts(key: string): string[] {
  return key.split('/').filter(Boolean);
}

export class FakePort implements TransferPort {
  readonly serverId: string;
  readonly platform: string;
  readonly family: 'posix' | 'powershell';
  readonly caseInsensitive: boolean;
  readonly separator: '/' | '\\';
  readonly maxPathLength: number;
  readonly nodes: Map<string, FakeNode>;
  readonly calls = {
    tree: 0, openDownload: 0, openUpload: 0, hash: 0, mkdir: 0, rename: 0, stat: 0, list: 0, freeSpace: 0, deleteVerified: 0, setMtime: 0,
  };
  readonly downloads: string[] = [];
  readonly uploads: Array<{ dir: string; name: string; conflict: TransferConflict }> = [];
  readonly hashes: string[] = [];
  readonly deletes: Array<{ base: string; files: TransferFileRef[]; dirs: string[] }> = [];
  /** The account each verified delete ran as, in call order. */
  readonly deleteAccounts: Array<'widget' | 'service'> = [];
  readonly renames: Array<{ from: string; to: string }> = [];
  readonly aborts: string[] = [];
  opts: FakePortOptions;

  constructor(opts: FakePortOptions = {}) {
    this.opts = opts;
    this.serverId = opts.serverId ?? 'fake';
    this.platform = opts.platform ?? (opts.family === 'powershell' ? 'windows' : 'linux');
    this.family = opts.family ?? 'posix';
    this.caseInsensitive = opts.caseInsensitive ?? this.family === 'powershell';
    this.separator = opts.separator ?? (this.family === 'powershell' ? '\\' : '/');
    this.maxPathLength = opts.maxPathLength ?? (this.family === 'powershell' ? 260 : 4096);
    this.nodes = opts.store ?? new Map<string, FakeNode>();
    for (const [path, value] of Object.entries(opts.initial ?? {})) {
      if (typeof value === 'string' || Buffer.isBuffer(value)) this.addFile(path, value);
      else if (value.kind === 'dir') this.addDir(path, value.modified);
      else if (value.kind === 'link') this.addLink(path, value.target ?? '', value.modified);
      else if (value.kind === 'other') this.addOther(path, value.modified);
      else this.addFile(path, value.data ?? '', value.modified);
    }
  }

  /** Replace the programmable failure sets in a running test. */
  setOptions(patch: Partial<FakePortOptions>): void {
    this.opts = { ...this.opts, ...patch };
  }

  addDir(path: string, modified = 1000): void {
    const key = toKey(path);
    this.ensureParents(key);
    this.nodes.set(key, { kind: 'dir', data: Buffer.alloc(0), modified });
  }

  addFile(path: string, data: string | Buffer = '', modified = 1000): void {
    const key = toKey(path);
    this.ensureParents(key);
    this.nodes.set(key, { kind: 'file', data: Buffer.isBuffer(data) ? data : Buffer.from(data), modified });
  }

  addLink(path: string, target: string, modified = 1000): void {
    const key = toKey(path);
    this.ensureParents(key);
    this.nodes.set(key, { kind: 'link', data: Buffer.alloc(0), modified, target });
  }

  addOther(path: string, modified = 1000): void {
    const key = toKey(path);
    this.ensureParents(key);
    this.nodes.set(key, { kind: 'other', data: Buffer.alloc(0), modified });
  }

  private ensureParents(key: string): void {
    const parts = keyParts(key);
    const drive = /^[A-Za-z]:$/.test(parts[0] ?? '') ? parts.shift()! : null;
    let current = drive ? `${drive}:` : '/';
    if (drive) this.nodes.set(`${drive}:`, { kind: 'dir', data: Buffer.alloc(0), modified: 1000 });
    else this.nodes.set('/', { kind: 'dir', data: Buffer.alloc(0), modified: 1000 });
    for (const part of parts.slice(0, -1)) {
      current = current === '/' ? `/${part}` : `${current}/${part}`;
      if (!this.nodes.has(current)) this.nodes.set(current, { kind: 'dir', data: Buffer.alloc(0), modified: 1000 });
    }
  }

  private findKey(path: string): string | null {
    const key = toKey(path);
    if (this.nodes.has(key)) return key;
    if (!this.caseInsensitive) return null;
    const lower = key.toLowerCase();
    for (const candidate of Array.from(this.nodes.keys())) {
      if (candidate.toLowerCase() === lower) return candidate;
    }
    return null;
  }

  private children(key: string): Array<{ key: string; node: FakeNode }> {
    const prefix = key === '/' ? '/' : `${key}/`;
    const out: Array<{ key: string; node: FakeNode }> = [];
    for (const [candidate, node] of Array.from(this.nodes.entries())) {
      if (candidate === key || !candidate.startsWith(prefix)) continue;
      const rest = candidate.slice(prefix.length);
      if (!rest || rest.includes('/')) continue;
      out.push({ key: candidate, node });
    }
    return out;
  }

  private relOf(key: string, root: string): string {
    if (key === root) return '';
    const prefix = root === '/' ? '/' : `${root}/`;
    return key.slice(prefix.length);
  }

  private fail(kind: keyof NonNullable<FakePortOptions['fail']>, path: string): boolean {
    const value = this.opts.fail?.[kind];
    if (value === true) return true;
    if (!Array.isArray(value)) return false;
    const key = toKey(path);
    return value.includes(key) || value.includes(key.split('/').pop() ?? '');
  }

  private fatalAt(kind: keyof NonNullable<FakePortOptions['fatal']>, path: string): boolean {
    const value = this.opts.fatal?.[kind];
    if (value === true) return true;
    if (!Array.isArray(value)) return false;
    const key = toKey(path);
    return value.includes(key) || value.includes(key.split('/').pop() ?? '');
  }

  private async gate(name: keyof NonNullable<FakePortOptions['gates']>): Promise<void> {
    const gate = this.opts.gates?.[name];
    if (gate) await gate.promise;
  }

  async tree(path: string): Promise<TransferManifest> {
    this.calls.tree += 1;
    if (this.opts.fail?.tree === true) throw new Error('tree failed');
    const root = this.findKey(path);
    if (!root) throw new Error('not found');
    const node = this.nodes.get(root)!;
    const entries: TransferManifestEntry[] = [];
    let files = 0;
    let bytes = 0;
    let truncated = this.opts.truncated === true;
    const limit = this.opts.treeLimit ?? Infinity;
    const push = (entry: TransferManifestEntry): boolean => {
      if (entries.length >= limit) { truncated = true; return false; }
      entries.push(entry);
      return true;
    };
    if (node.kind === 'file') {
      push({ rel: '', kind: 'file', size: node.data.length, modified: node.modified });
      files = 1;
      bytes = node.data.length;
    } else if (node.kind === 'link' || node.kind === 'other') {
      push({ rel: '', kind: node.kind, size: 0, modified: node.modified });
    } else if (node.kind === 'dir') {
      const walk = (key: string) => {
        for (const child of this.children(key)) {
          const rel = this.relOf(child.key, root);
          if (entries.length >= limit) { truncated = true; return; }
          const unreadable = child.node.kind === 'dir' && this.opts.unreadableDirs?.includes(rel) === true;
          const size = child.node.kind === 'file' ? child.node.data.length : 0;
          if (!push({ rel, kind: child.node.kind, size, modified: child.node.modified, ...(unreadable ? { unreadable: true } : {}) })) return;
          if (child.node.kind === 'file') { files += 1; bytes += size; }
          if (child.node.kind === 'dir' && !unreadable) walk(child.key);
        }
      };
      walk(root);
    }
    entries.sort((a, b) => a.rel.localeCompare(b.rel));
    if (this.opts.extraEntries?.length) entries.push(...this.opts.extraEntries.map(e => ({ ...e })));
    return { root: this.native(root), kind: node.kind === 'file' ? 'file' : 'dir', entries, files, bytes, truncated };
  }

  async openDownload(path: string): Promise<TransferDownloadSession> {
    this.calls.openDownload += 1;
    await this.gate('openDownload');
    const key = this.findKey(path);
    if (!key) throw new Error('not found');
    if (this.fail('download', key)) throw new Error('download failed');
    if (this.fatalAt('download', key)) throw new TransferFatalError('the SSH connection was lost');
    const node = this.nodes.get(key)!;
    if (node.kind !== 'file') throw new Error('not a file');
    this.downloads.push(key);
    const chunkSize = this.opts.chunkSize ?? 64 * 1024;
    const delayMs = this.opts.downloadDelayMs ?? 0;
    const errorAt = this.opts.downloadErrorAt?.[key];
    const mutate = this.opts.changeSourceAfterDownload?.includes(key) === true;
    const stream = Readable.from((async function* () {
      let sent = 0;
      while (sent < node.data.length) {
        const size = Math.min(chunkSize, node.data.length - sent);
        if (errorAt !== undefined && sent + size > errorAt) {
          const partial = Math.max(0, errorAt - sent);
          if (partial) yield node.data.subarray(sent, sent + partial);
          throw new Error('the download failed mid-file');
        }
        yield node.data.subarray(sent, sent + size);
        sent += size;
        if (delayMs) await new Promise(resolve => setTimeout(resolve, delayMs));
      }
      if (errorAt !== undefined) throw new Error('the download failed at the end of the file');
      if (mutate) {
        node.data = Buffer.concat([node.data, Buffer.from('changed')]);
        node.modified += 1;
      }
    })());
    let resolveDone!: () => void;
    let rejectDone!: (error: Error) => void;
    const done = new Promise<void>((resolve, reject) => { resolveDone = resolve; rejectDone = reject; });
    done.catch(() => undefined);
    stream.once('end', () => resolveDone());
    stream.once('error', (error: Error) => rejectDone(error));
    stream.once('close', () => resolveDone());
    return {
      stream,
      size: node.data.length,
      name: key.split('/').pop() ?? 'file',
      abort: async () => { this.aborts.push(`download:${key}`); stream.destroy(); resolveDone(); },
      done,
    };
  }

  async openUpload(dir: string, name: string, declaredSize: number, conflict: TransferConflict): Promise<TransferUploadSession> {
    this.calls.openUpload += 1;
    await this.gate('openUpload');
    const dirKey = this.findKey(dir);
    if (!dirKey || this.nodes.get(dirKey)?.kind !== 'dir') throw new Error('the destination folder does not exist');
    if (this.fail('upload', `${dirKey}/${name}`)) throw new Error('upload failed');
    if (this.fatalAt('upload', `${dirKey}/${name}`) || this.fatalAt('upload', name)) throw new TransferFatalError('the SSH connection was lost');
    this.uploads.push({ dir: dirKey, name, conflict });
    let finalName = name;
    const existing = this.findKey(`${dirKey}/${name}`);
    if (existing) {
      if (conflict === 'skip') {
        const discard = new Writable({ write(_chunk, _enc, cb) { cb(); } });
        return {
          stream: discard,
          finalPath: this.native(existing),
          done: async () => { discard.end(); return { ok: true, skipped: true, finalPath: this.native(existing) }; },
          abort: async () => { discard.destroy(); },
        };
      }
      if (conflict === 'rename') {
        finalName = await uniqueName(name, false, async candidate => this.findKey(`${dirKey}/${candidate}`) !== null);
      }
    }
    const finalKey = `${dirKey}/${finalName}`;
    const chunks: Buffer[] = [];
    let received = 0;
    const errorAt = this.opts.uploadErrorAt?.[finalKey] ?? this.opts.uploadErrorAt?.[name];
    const errorMessage = this.opts.uploadError?.[finalKey] ?? this.opts.uploadError?.[name];
    let settled = false;
    let settle!: (value: { ok: boolean; error?: string; finalPath?: string }) => void;
    const finished = new Promise<{ ok: boolean; error?: string; finalPath?: string }>(resolve => { settle = resolve; });
    const complete = (value: { ok: boolean; error?: string; finalPath?: string }) => {
      if (settled) return;
      settled = true;
      settle(value);
    };
    const stream = new Writable({
      write: (chunk: Buffer, _enc, cb) => {
        if (errorAt !== undefined && received + chunk.length > errorAt) {
          complete({ ok: false, error: errorMessage ?? 'the upload failed mid-file' });
          cb(new Error(errorMessage ?? 'the upload failed mid-file'));
          return;
        }
        chunks.push(chunk);
        received += chunk.length;
        cb();
      },
      final: (cb) => {
        if (this.opts.free !== undefined && this.opts.free < received) {
          complete({ ok: false, error: 'no space left on device' });
          cb();
          return;
        }
        let data = Buffer.concat(chunks);
        if (this.opts.truncateUpload?.includes(finalKey) || this.opts.truncateUpload?.includes(name)) {
          data = data.subarray(0, Math.max(0, data.length - 1));
        }
        if (this.opts.corruptUpload?.includes(finalKey) || this.opts.corruptUpload?.includes(name)) {
          data = Buffer.from(data);
          if (data.length) data[0] = data[0] ^ 0xff;
        }
        if (this.opts.fail?.upload === true) {
          complete({ ok: false, error: 'the destination refused the upload' });
          cb();
          return;
        }
        this.nodes.set(finalKey, { kind: 'file', data, modified: Math.floor(Date.now() / 1000) });
        complete({ ok: true, finalPath: this.native(finalKey) });
        cb();
      },
    });
    stream.once('error', (error: Error) => complete({ ok: false, error: error.message }));
    return {
      stream,
      finalPath: this.native(finalKey),
      done: async () => {
        if (!stream.writableEnded) stream.end();
        return finished;
      },
      abort: async () => { this.aborts.push(`upload:${finalKey}`); stream.destroy(); complete({ ok: false, error: 'aborted' }); },
    };
  }

  async hash(path: string): Promise<{ size: number; sha256: string; modified: number }> {
    this.calls.hash += 1;
    await this.gate('hash');
    const key = this.findKey(path);
    if (!key) throw new Error('the path does not exist');
    if (this.fail('hash', key)) throw new Error('hash failed');
    if (this.fatalAt('hash', key)) throw new TransferFatalError('the SSH connection was lost');
    this.hashes.push(key);
    const node = this.nodes.get(key)!;
    return { size: node.data.length, sha256: createHash('sha256').update(node.data).digest('hex'), modified: node.modified };
  }

  async mkdir(path: string): Promise<void> {
    this.calls.mkdir += 1;
    await this.gate('mkdir');
    const key = toKey(path);
    if (this.fail('mkdir', key)) throw new Error('mkdir failed');
    if (this.findKey(key)) throw new Error('already exists');
    this.ensureParents(key);
    this.nodes.set(key, { kind: 'dir', data: Buffer.alloc(0), modified: Math.floor(Date.now() / 1000) });
  }

  async rename(from: string, to: string, _jail?: string, opts?: { replace?: boolean }): Promise<void> {
    this.calls.rename += 1;
    await this.gate('rename');
    const fromKey = this.findKey(from);
    if (!fromKey) throw new Error('not found');
    if (this.fail('rename', fromKey)) throw new Error('rename failed');
    const toKeyValue = toKey(to);
    const existing = this.findKey(toKeyValue);
    if (existing) {
      if (!opts?.replace) throw new Error('the destination already exists');
      if (this.nodes.get(existing)!.kind !== 'file') throw new Error('only a regular file can be replaced');
      this.nodes.delete(existing);
    }
    const node = this.nodes.get(fromKey)!;
    this.nodes.delete(fromKey);
    this.nodes.set(toKeyValue, node);
    if (node.kind === 'dir') {
      const prefix = `${fromKey}/`;
      for (const key of Array.from(this.nodes.keys())) {
        if (!key.startsWith(prefix)) continue;
        const moved = `${toKeyValue}/${key.slice(prefix.length)}`;
        this.nodes.set(moved, this.nodes.get(key)!);
        this.nodes.delete(key);
      }
    }
    this.renames.push({ from: fromKey, to: toKeyValue });
    const lost = this.opts.renameAfterApplyError;
    if (lost === true || (Array.isArray(lost) && (lost.includes(fromKey) || lost.includes(fromKey.split('/').pop() ?? '')))) {
      throw new Error('the rename answer was lost');
    }
  }

  async list(path: string): Promise<void> {
    this.calls.list += 1;
    const key = this.findKey(path);
    if (!key) throw new Error('the folder does not exist');
    if (this.nodes.get(key)!.kind !== 'dir') throw new Error('not a folder');
    if (this.opts.unlistableDirs?.includes(key)) throw new Error('the folder could not be read');
  }

  async stat(path: string): Promise<{ kind: TransferEntryKind; size: number; modified: number } | null> {
    this.calls.stat += 1;
    if (this.fail('stat', path)) throw new Error('stat failed');
    const key = this.findKey(path);
    if (!key) return null;
    const node = this.nodes.get(key)!;
    return { kind: node.kind, size: node.kind === 'file' ? node.data.length : 0, modified: node.modified };
  }

  async freeSpace(): Promise<number> {
    this.calls.freeSpace += 1;
    if (this.opts.fail?.freeSpace === true) throw new Error('free space failed');
    return this.opts.free ?? 1024 * 1024 * 1024;
  }

  async deleteVerified(base: string, files: TransferFileRef[], dirs: string[], _jail?: string, opts?: TransferDeleteOptions): Promise<TransferDeleteResult> {
    this.calls.deleteVerified += 1;
    await this.gate('deleteVerified');
    if (this.opts.fail?.delete === true) throw new Error('delete failed');
    this.deletes.push({ base, files, dirs });
    this.deleteAccounts.push(opts?.account ?? 'widget');
    const result: TransferDeleteResult = { deleted: [], skipped: [], failed: [] };
    const baseKey = toKey(base);
    for (const file of files) {
      const key = file.rel === '' ? baseKey : toKey(this.join(base, file.rel));
      const found = this.findKey(key);
      if (!found) { result.skipped.push({ rel: file.rel, reason: 'already gone' }); continue; }
      if (this.opts.deleteMismatch?.includes(file.rel) || this.opts.deleteMismatch?.includes(found)) {
        result.skipped.push({ rel: file.rel, reason: 'changed since the copy' });
        continue;
      }
      if (this.opts.deletePartialFail?.includes(file.rel) || this.opts.deletePartialFail?.includes(found)) {
        result.failed.push({ rel: file.rel, reason: 'permission denied' });
        continue;
      }
      const node = this.nodes.get(found)!;
      if (node.kind !== 'file') { result.skipped.push({ rel: file.rel, reason: 'not a regular file' }); continue; }
      // The real delete_verified refuses a file without the verified content hash; the fake port must do the same.
      if (!file.sha256) { result.skipped.push({ rel: file.rel, reason: 'no content hash' }); continue; }
      const current = createHash('sha256').update(node.data).digest('hex');
      if (node.data.length !== file.size || node.modified !== file.modified || current !== file.sha256) {
        result.skipped.push({ rel: file.rel, reason: 'changed since the copy' });
        continue;
      }
      this.nodes.delete(found);
      result.deleted.push(file.rel);
    }
    // The real scripts remove folders in the order they are given, so the caller must send the deepest first; a folder
    // attempted before its children is refused as "not empty".
    for (const rel of dirs) {
      const key = rel === '' ? baseKey : toKey(this.join(base, rel));
      const found = this.findKey(key);
      if (!found) { result.skipped.push({ rel, reason: 'not found' }); continue; }
      const node = this.nodes.get(found)!;
      if (node.kind !== 'dir') { result.skipped.push({ rel, reason: 'not a folder' }); continue; }
      if (this.children(found).length) { result.skipped.push({ rel, reason: 'not empty' }); continue; }
      this.nodes.delete(found);
      result.deleted.push(rel);
    }
    return result;
  }

  async setMtime(path: string, modified: number): Promise<void> {
    this.calls.setMtime += 1;
    if (this.opts.noSetMtime) throw new Error('setting the modified time is not supported');
    const key = this.findKey(path);
    if (!key) throw new Error('not found');
    this.nodes.get(key)!.modified = modified;
  }

  join(dir: string, rel: string): string {
    if (!rel) return dir;
    const parts = rel.split('/').filter(Boolean);
    const base = dir.endsWith(this.separator) || dir.endsWith('/') ? dir : `${dir}${this.separator}`;
    return base + parts.join(this.separator);
  }

  baseName(path: string): string {
    const key = toKey(path);
    if (key === '/' || /^[A-Za-z]:$/.test(key)) return '';
    return key.split('/').pop() ?? '';
  }

  dirName(path: string): string {
    const key = toKey(path);
    if (key === '/' || /^[A-Za-z]:$/.test(key)) return this.native(key);
    const parent = key.slice(0, key.lastIndexOf('/')) || '/';
    return this.native(parent);
  }

  native(key: string): string {
    if (this.separator === '/') return key;
    if (key === '/') return '\\';
    return key.replace(/\//g, '\\');
  }

  /** A stable view of the tree for assertions: native path -> kind, size, modified. */
  snapshot(): Record<string, { kind: TransferEntryKind; size: number; modified: number }> {
    return Object.fromEntries(Array.from(this.nodes.entries()).map(([key, node]) => [key, {
      kind: node.kind, size: node.data.length, modified: node.modified,
    }]));
  }
}
