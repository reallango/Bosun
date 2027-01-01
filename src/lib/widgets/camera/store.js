'use strict';

/**
 * Where a widget camera's pictures live (level 36): files under Bosun's own data volume, next to the `bosun` folder
 * that holds the secrets and the cluster file.
 *
 *   <data dir>/bosun/camera/<camera key>/latest.<ext>          the newest picture (written atomically)
 *   <data dir>/bosun/camera/<camera key>/<time>-<id>.<ext>     kept pictures, newest last
 *
 * Every name is made by Bosun: a camera key (a hash), a time in milliseconds and a random id. Nothing a host said, and
 * no path a caller sent, ever becomes part of a name, so a picture can neither overwrite nor read anything else. Not in
 * the database, so a database export does not carry the pictures (the docs say so).
 *
 * Clean-up is by age and by size, oldest first, and never removes the newest picture. History stops being kept when the
 * volume is nearly full (less than 1 GB or 5% free), and the reason is reported to whoever asks.
 *
 * Plain CommonJS, no database and no host: the recorder, the routes and the tests share it.
 */

const nodeFs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { imageTypeOf, extensionOf } = require('./frames');

/** History stops being kept below this much free space, and below this share of the volume. */
const MIN_FREE_BYTES = 1024 * 1024 * 1024;
const MIN_FREE_SHARE = 0.05;

const EXTENSIONS = ['jpg', 'png', 'webp'];
/** A history picture's id, as Bosun makes it: a time in milliseconds, a dash and random hex. */
const PICTURE_ID_RE = /^\d{10,16}-[a-z0-9]{4,32}$/;
const CAMERA_KEY_RE = /^c[a-f0-9]{16,64}$/;

/** The folder pictures are kept in: `bosun/camera` under the data volume (overridable for tests). */
function defaultRoot() {
  if (process.env.BOSUN_CAMERA_DIR) return process.env.BOSUN_CAMERA_DIR;
  const data = process.env.RQLITE_DATA_DIR || '/data/rqlite';
  return path.join(data, 'bosun', 'camera');
}

/** A Bosun-made history id for a picture taken at `at`. */
function pictureId(at) {
  return `${Math.floor(at)}-${crypto.randomBytes(4).toString('hex')}`;
}

class PictureStore {
  /** @param {{ root?: string, fs?: typeof nodeFs, dataDir?: string }} [opts] */
  constructor(opts = {}) {
    this.fs = opts.fs || nodeFs;
    this.root = opts.root || defaultRoot();
    this._free = null;
  }

  /** The folder of one camera: `<root>/<key>`, or null when the key is not a Bosun-made key. */
  cameraDir(key) {
    if (typeof key !== 'string' || !CAMERA_KEY_RE.test(key)) return null;
    return path.join(this.root, key);
  }

  /** Create the camera's folder (0700) and the root's (0700) when they do not exist. */
  ensureCamera(key) {
    const dir = this.cameraDir(key);
    if (!dir) throw new Error('invalid camera key');
    this.fs.mkdirSync(this.root, { recursive: true, mode: 0o700 });
    this.fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    return dir;
  }

  /** Write one file atomically with mode 0600 (a reader never sees a half-written picture). */
  writeAtomic(file, bytes) {
    const tmp = `${file}.${process.pid}.${crypto.randomBytes(4).toString('hex')}.tmp`;
    this.fs.writeFileSync(tmp, bytes, { mode: 0o600 });
    this.fs.renameSync(tmp, file);
    try { this.fs.chmodSync(file, 0o600); } catch { /* the write mode already applied */ }
    return file;
  }

  /**
   * Keep `frame` as the newest picture of this camera. Only a real JPEG, PNG or WebP picture is written.
   * @param {string} key
   * @param {{ bytes: Buffer, type: string }} frame
   * @returns {{ at: number, type: string, bytes: number }}
   */
  writeLatest(key, frame, at = Date.now()) {
    const type = imageTypeOf(frame && frame.bytes);
    const ext = extensionOf(type);
    if (!ext || type !== frame.type) throw new Error('not a picture');
    const dir = this.ensureCamera(key);
    this.writeAtomic(path.join(dir, `latest.${ext}`), frame.bytes);
    for (const other of EXTENSIONS) {
      if (other === ext) continue;
      try { this.fs.unlinkSync(path.join(dir, `latest.${other}`)); } catch { /* not there */ }
    }
    return { at, type, bytes: frame.bytes.length };
  }

  /**
   * Add one kept picture. Returns null when nothing was written (a full volume is reported by `status`, history just
   * stops growing).
   * @param {string} key
   * @param {{ bytes: Buffer, type: string }} frame
   * @returns {{ id: string, at: number, type: string, size: number } | null}
   */
  writeHistory(key, frame, at = Date.now()) {
    const type = imageTypeOf(frame && frame.bytes);
    const ext = extensionOf(type);
    if (!ext || type !== frame.type) throw new Error('not a picture');
    const dir = this.ensureCamera(key);
    const id = pictureId(at);
    this.writeAtomic(path.join(dir, `${id}.${ext}`), frame.bytes);
    return { id, at: Math.floor(at), type, size: frame.bytes.length };
  }

  /** The newest picture, or null when there is none yet. */
  readLatest(key) {
    const dir = this.cameraDir(key);
    if (!dir) return null;
    for (const ext of EXTENSIONS) {
      const file = path.join(dir, `latest.${ext}`);
      try {
        const bytes = this.fs.readFileSync(file);
        const type = imageTypeOf(bytes);
        if (!type) return null;
        const st = this.fs.statSync(file);
        return { bytes, type, at: Math.floor(st.mtimeMs) };
      } catch { /* try the next extension */ }
    }
    return null;
  }

  /** One kept picture by id, or null (an id that is not Bosun's shape never reaches the file system). */
  readHistory(key, id) {
    const dir = this.cameraDir(key);
    if (!dir || typeof id !== 'string' || !PICTURE_ID_RE.test(id)) return null;
    for (const ext of EXTENSIONS) {
      const file = path.join(dir, `${id}.${ext}`);
      try {
        const bytes = this.fs.readFileSync(file);
        const type = imageTypeOf(bytes);
        if (!type) return null;
        const st = this.fs.statSync(file);
        return { bytes, type, at: Number(id.split('-')[0]), id, size: st.size };
      } catch { /* try the next extension */ }
    }
    return null;
  }

  /** The kept pictures of one camera, oldest first. */
  listHistory(key) {
    const dir = this.cameraDir(key);
    if (!dir) return [];
    let names;
    try { names = this.fs.readdirSync(dir); } catch { return []; }
    const out = [];
    for (const name of names) {
      const dot = name.lastIndexOf('.');
      if (dot < 0) continue;
      const id = name.slice(0, dot);
      const ext = name.slice(dot + 1);
      if (!EXTENSIONS.includes(ext) || !PICTURE_ID_RE.test(id)) continue;
      try {
        const st = this.fs.statSync(path.join(dir, name));
        out.push({ id, at: Number(id.split('-')[0]), size: st.size, type: ext === 'jpg' ? 'image/jpeg' : `image/${ext}` });
      } catch { /* vanished while listing */ }
    }
    out.sort((a, b) => a.at - b.at || (a.id < b.id ? -1 : 1));
    return out;
  }

  /** Everything this camera holds (latest + history). */
  usage(key) {
    const dir = this.cameraDir(key);
    if (!dir) return { bytes: 0, pictures: 0 };
    let names;
    try { names = this.fs.readdirSync(dir); } catch { return { bytes: 0, pictures: 0 }; }
    let bytes = 0;
    let pictures = 0;
    for (const name of names) {
      try {
        const st = this.fs.statSync(path.join(dir, name));
        if (!st.isFile()) continue;
        bytes += st.size;
        if (!name.startsWith('latest.')) pictures += /\.[a-z0-9]+$/.test(name) && !name.endsWith('.tmp') ? 1 : 0;
      } catch { /* vanished */ }
    }
    return { bytes, pictures };
  }

  /**
   * Clean one camera up: pictures older than `keepDays`, then (if still over `maxMb`) the oldest ones. The newest
   * picture is never removed.
   * @param {string} key
   * @param {{ keepDays: number, maxMb: number, now?: number }} opts
   * @returns {{ removed: number, bytes: number, pictures: number }}
   */
  cleanup(key, opts) {
    const now = opts.now === undefined ? Date.now() : opts.now;
    const dir = this.cameraDir(key);
    if (!dir) return { removed: 0, bytes: 0, pictures: 0 };
    const keepMs = Math.max(1, opts.keepDays) * 24 * 3600 * 1000;
    const maxBytes = Math.max(1, opts.maxMb) * 1024 * 1024;
    let pictures = this.listHistory(key);
    let removed = 0;
    const drop = (item) => {
      for (const ext of EXTENSIONS) {
        try { this.fs.unlinkSync(path.join(dir, `${item.id}.${ext}`)); } catch { /* another extension */ }
      }
      removed += 1;
    };
    // Age first, oldest first.
    for (const item of pictures) {
      if (now - item.at <= keepMs) continue;
      drop(item);
    }
    pictures = this.listHistory(key);
    // Then size: the whole folder (the newest picture counts towards the budget).
    const latest = this.readLatest(key);
    let total = pictures.reduce((n, p) => n + p.size, 0) + (latest ? latest.bytes.length : 0);
    for (const item of pictures) {
      if (total <= maxBytes) break;
      drop(item);
      total -= item.size;
    }
    const usage = this.usage(key);
    return { removed, bytes: usage.bytes, pictures: usage.pictures };
  }

  /** When anything was last written to a camera's folder (its own or a picture's modification time), or null. */
  touchedAt(name) {
    const dir = path.join(this.root, name);
    let newest = null;
    const see = (file, time) => { if (typeof time === 'number' && (newest === null || time > newest)) newest = time; };
    try {
      see(dir, this.fs.statSync(dir).mtimeMs);
      for (const entry of this.fs.readdirSync(dir)) {
        try { see(entry, this.fs.statSync(path.join(dir, entry)).mtimeMs); } catch { /* removed meanwhile */ }
      }
    } catch { return null; }
    return newest;
  }

  /**
   * Remove the folders of cameras that no longer exist (a deleted server, widget or setting). Only keys Bosun's own
   * shape are looked at, and only folders are removed — and only once nothing has been written to them for `minAgeMs`
   * (a day by default), so a list that was read badly, or a Bosun that just started, can never delete pictures that are
   * still being recorded.
   * @param {string[]} keep the camera keys that still exist
   * @param {{ now?: number, minAgeMs?: number }} [opts]
   * @returns {string[]} the removed keys
   */
  sweep(keep, opts = {}) {
    const alive = new Set(keep);
    const now = Number.isFinite(opts.now) ? opts.now : Date.now();
    const minAgeMs = Number.isFinite(opts.minAgeMs) ? opts.minAgeMs : 24 * 60 * 60 * 1000;
    let names;
    try { names = this.fs.readdirSync(this.root); } catch { return []; }
    const removed = [];
    for (const name of names) {
      if (alive.has(name) || !CAMERA_KEY_RE.test(name)) continue;
      const touched = this.touchedAt(name);
      // A folder whose time cannot be read is left alone: an unknown age is not proof that it is old.
      if (touched !== null && now - touched < minAgeMs) continue;
      try {
        this.fs.rmSync(path.join(this.root, name), { recursive: true, force: true });
        removed.push(name);
      } catch { /* try again next time */ }
    }
    return removed;
  }

  /**
   * Free space on the volume the pictures are on: `{ free, total }` in bytes, or null when it cannot be read (an
   * unknown volume never stops history).
   */
  freeSpace() {
    const statfs = this.fs.statfsSync || nodeFs.statfsSync;
    if (typeof statfs !== 'function') return null;
    try {
      const st = statfs(this.root);
      const free = Number(st.bavail ?? st.bfree) * Number(st.bsize);
      const total = Number(st.blocks) * Number(st.bsize);
      if (!Number.isFinite(free) || !Number.isFinite(total) || total <= 0) return null;
      return { free, total };
    } catch {
      return null;
    }
  }

  /**
   * Why history cannot be kept right now, or null when it can. The store is the only place that decides this, so the
   * recorder, the route and the MCP answer all say the same thing.
   */
  historyProblem() {
    const space = this.freeSpace();
    if (!space) return null;
    if (space.free < MIN_FREE_BYTES) {
      return `Keeping history stopped: the disk has ${Math.round(space.free / (1024 * 1024))} MB free (Bosun needs 1 GB).`;
    }
    if (space.free / space.total < MIN_FREE_SHARE) {
      return `Keeping history stopped: only ${Math.round((space.free / space.total) * 100)}% of the disk is free (Bosun needs 5%).`;
    }
    return null;
  }
}

module.exports = {
  PictureStore, defaultRoot, pictureId, PICTURE_ID_RE, CAMERA_KEY_RE, EXTENSIONS,
  MIN_FREE_BYTES, MIN_FREE_SHARE,
};
