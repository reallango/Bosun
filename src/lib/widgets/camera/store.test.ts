import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { PictureStore, defaultRoot, PICTURE_ID_RE, MIN_FREE_BYTES } from './store';
import { imageTypeOf } from './frames';

const JPEG = Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0, 0x10]), Buffer.from('JFIF'), Buffer.from([0, 1]), Buffer.from([0xff, 0xd9])]);
const BIG = Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe0]), Buffer.alloc(3 * 1024 * 1024, 7), Buffer.from([0xff, 0xd9])]);
const frame = (bytes: Buffer = JPEG) => ({ bytes, type: 'image/jpeg' });
const KEY = 'c0123456789abcdef0123456789abcdef';

let root: string;
let store: PictureStore;

beforeEach(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'bosun-camera-'));
  store = new PictureStore({ root });
});

afterEach(() => {
  fs.rmSync(root, { recursive: true, force: true });
});

describe('camera store: where the pictures go', () => {
  it('keeps them under bosun/camera in the data volume, next to the secrets file', () => {
    const previous = process.env.RQLITE_DATA_DIR;
    const previousDir = process.env.BOSUN_CAMERA_DIR;
    delete process.env.BOSUN_CAMERA_DIR;
    process.env.RQLITE_DATA_DIR = '/data/rqlite';
    try {
      expect(defaultRoot()).toBe('/data/rqlite/bosun/camera');
      process.env.BOSUN_CAMERA_DIR = '/elsewhere/cameras';
      expect(defaultRoot()).toBe('/elsewhere/cameras');
    } finally {
      if (previous === undefined) delete process.env.RQLITE_DATA_DIR; else process.env.RQLITE_DATA_DIR = previous;
      if (previousDir === undefined) delete process.env.BOSUN_CAMERA_DIR; else process.env.BOSUN_CAMERA_DIR = previousDir;
    }
  });

  it('makes folders only readable by Bosun, and files only readable by Bosun', () => {
    store.writeLatest(KEY, frame());
    store.writeHistory(KEY, frame());
    const dir = store.cameraDir(KEY)!;
    expect(fs.statSync(dir).mode & 0o777).toBe(0o700);
    for (const name of fs.readdirSync(dir)) {
      if (name.endsWith('.tmp')) continue;
      expect(fs.statSync(path.join(dir, name)).mode & 0o777, name).toBe(0o600);
    }
  });

  it('writes the newest picture atomically, so a reader never sees half a file', () => {
    const dir = store.ensureCamera(KEY);
    store.writeLatest(KEY, frame());
    // No temporary file is left behind, and the file parses as a whole picture.
    expect(fs.readdirSync(dir).filter(n => n.endsWith('.tmp'))).toEqual([]);
    const read = store.readLatest(KEY)!;
    expect(imageTypeOf(read.bytes)).toBe('image/jpeg');
    expect(read.type).toBe('image/jpeg');
  });

  it('replaces the newest picture whatever type the new one has', () => {
    store.writeLatest(KEY, frame());
    const png = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.alloc(12), Buffer.from('IEND'), Buffer.from([0xae, 0x42, 0x60, 0x82])]);
    store.writeLatest(KEY, { bytes: png, type: 'image/png' });
    const dir = store.cameraDir(KEY)!;
    const latest = fs.readdirSync(dir).filter(n => n.startsWith('latest.'));
    expect(latest).toEqual(['latest.png']);
    expect(store.readLatest(KEY)!.type).toBe('image/png');
  });

  it('refuses bytes that are not a whole picture', () => {
    expect(() => store.writeLatest(KEY, { bytes: Buffer.from('<html>'), type: 'image/jpeg' })).toThrow();
    expect(() => store.writeHistory(KEY, { bytes: JPEG, type: 'image/png' })).toThrow();
  });
});

describe('camera store: names are Bosun\'s own', () => {
  it('names a kept picture with a time and an id, never host text', () => {
    const item = store.writeHistory(KEY, frame(), 1_700_000_000_000)!;
    expect(item.id).toMatch(PICTURE_ID_RE);
    const dir = store.cameraDir(KEY)!;
    expect(fs.readdirSync(dir)).toEqual([`${item.id}.jpg`]);
  });

  it('never lets an id reach another file: a path stays a path', () => {
    const item = store.writeHistory(KEY, frame())!;
    for (const bad of ['../secrets.json', '../../bosun/secrets.json', 'latest', '1-x', `${item.id}/../${item.id}`, '/etc/passwd', '']) {
      expect(store.readHistory(KEY, bad)).toBeNull();
    }
    expect(store.readHistory(KEY, item.id)!.bytes.equals(JPEG)).toBe(true);
    // A key that is not Bosun's shape can read nothing either.
    expect(store.cameraDir('../../etc')).toBeNull();
    expect(store.readLatest('../../etc')).toBeNull();
    expect(store.listHistory('../..')).toEqual([]);
  });
});

describe('camera store: keeping and cleaning', () => {
  const at = (ms: number) => 1_700_000_000_000 + ms;

  it('lists the kept pictures oldest first', () => {
    store.writeHistory(KEY, frame(), at(3000));
    store.writeHistory(KEY, frame(), at(1000));
    store.writeHistory(KEY, frame(), at(2000));
    expect(store.listHistory(KEY).map(p => p.at)).toEqual([at(1000), at(2000), at(3000)]);
  });

  it('removes pictures by age, oldest first, and keeps the newest one', () => {
    const now = at(40 * 24 * 3600 * 1000);
    store.writeHistory(KEY, frame(), now - 30 * 24 * 3600 * 1000);
    store.writeHistory(KEY, frame(), now - 20 * 24 * 3600 * 1000);
    store.writeHistory(KEY, frame(), now - 3600 * 1000);
    store.writeLatest(KEY, frame(), now);
    const r = store.cleanup(KEY, { keepDays: 7, maxMb: 500, now });
    expect(r.removed).toBe(2);
    expect(store.listHistory(KEY).map(p => p.at)).toEqual([now - 3600 * 1000]);
    expect(store.readLatest(KEY)).not.toBeNull();
  });

  it('removes pictures by size, oldest first, and never the newest one', () => {
    for (let i = 0; i < 5; i++) store.writeHistory(KEY, frame(BIG), at(i * 1000));
    store.writeLatest(KEY, frame(BIG));
    const total = store.usage(KEY).bytes;
    const r = store.cleanup(KEY, { keepDays: 30, maxMb: 10, now: at(5000) });
    expect(r.removed).toBeGreaterThan(0);
    expect(store.usage(KEY).bytes).toBeLessThanOrEqual(10 * 1024 * 1024);
    expect(store.usage(KEY).bytes).toBeLessThan(total);
    expect(store.readLatest(KEY)).not.toBeNull();
    // What is left is the newest end of the history.
    const left = store.listHistory(KEY);
    expect(left[left.length - 1].at).toBe(at(4000));
  });

  it('removes the folder of a camera that no longer exists, and nothing else', () => {
    const other = 'cfedcba9876543210fedcba9876543210';
    store.writeLatest(KEY, frame());
    store.writeLatest(other, frame());
    // A day later: the folder of the camera that is gone is removed, the one that still exists is not.
    const tomorrow = Date.now() + 25 * 60 * 60 * 1000;
    expect(store.sweep([KEY], { now: tomorrow })).toEqual([other]);
    expect(store.readLatest(KEY)).not.toBeNull();
    expect(fs.existsSync(store.cameraDir(other)!)).toBe(false);
    // A file that is not a camera folder is never touched.
    fs.writeFileSync(path.join(root, 'notes.txt'), 'keep me');
    store.sweep([], { now: tomorrow });
    expect(fs.existsSync(path.join(root, 'notes.txt'))).toBe(true);
  });

  it('leaves a folder that was written to in the last day alone, even when its camera is gone from the list', () => {
    const other = 'cfedcba9876543210fedcba9876543210';
    store.writeLatest(other, frame());
    // A restart sweeps before anything is known again, and a list that is read badly looks like "no cameras": neither
    // may cost anyone the pictures of the last day.
    expect(store.sweep([], { now: Date.now() })).toEqual([]);
    expect(store.readLatest(other)).not.toBeNull();
    expect(store.sweep([], { now: Date.now() + 60 * 60 * 1000 })).toEqual([]);
    expect(store.readLatest(other)).not.toBeNull();
    // A day without a write, and the folder goes.
    expect(store.sweep([], { now: Date.now() + 25 * 60 * 60 * 1000 })).toEqual([other]);
    expect(fs.existsSync(store.cameraDir(other)!)).toBe(false);
  });
});

describe('camera store: a nearly full disk', () => {
  it('says why history stops, and stops at the documented limits', () => {
    expect(MIN_FREE_BYTES).toBe(1024 * 1024 * 1024);
    const tight = new PictureStore({ root });
    (tight as unknown as { freeSpace: () => { free: number; total: number } }).freeSpace = () => ({ free: 512 * 1024 * 1024, total: 100 * 1024 * 1024 * 1024 });
    expect(tight.historyProblem()).toContain('1 GB');
    (tight as unknown as { freeSpace: () => { free: number; total: number } }).freeSpace = () => ({ free: 4 * 1024 * 1024 * 1024, total: 100 * 1024 * 1024 * 1024 });
    expect(tight.historyProblem()).toContain('5%');
    (tight as unknown as { freeSpace: () => { free: number; total: number } }).freeSpace = () => ({ free: 60 * 1024 * 1024 * 1024, total: 100 * 1024 * 1024 * 1024 });
    expect(tight.historyProblem()).toBeNull();
  });

  it('does not stop history when the volume cannot be read at all', () => {
    const unknown = new PictureStore({ root });
    (unknown as unknown as { freeSpace: () => null }).freeSpace = () => null;
    expect(unknown.historyProblem()).toBeNull();
  });

  it('reads the real volume', () => {
    const space = store.freeSpace();
    expect(space).not.toBeNull();
    expect(space!.free).toBeGreaterThan(0);
    expect(space!.total).toBeGreaterThanOrEqual(space!.free);
  });
});
