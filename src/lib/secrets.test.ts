import { createRequire } from 'module';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const req = createRequire(import.meta.url);
const MODULE = req.resolve('./secrets.js');

let dir: string;
const saved = { ...process.env };

function load() {
  delete req.cache[MODULE];
  return req(MODULE) as { getMasterKey(): string; getAuthSecret(): string };
}
const file = () => path.join(dir, 'bosun', 'secrets.json');
const stored = () => JSON.parse(fs.readFileSync(file(), 'utf8'));

beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bosun-secrets-'));
  process.env.RQLITE_DATA_DIR = dir;
  delete process.env.BOSUN_SECRETS_FILE;
  delete process.env.MASTER_KEY;
  delete process.env.AUTH_SECRET;
  vi.spyOn(process.stderr, 'write').mockImplementation(() => true);
});
afterEach(() => {
  process.env = { ...saved };
  vi.restoreAllMocks();
  fs.rmSync(dir, { recursive: true, force: true });
});

describe('secrets', () => {
  it('generates secrets for a brand-new node', () => {
    const s = load();
    expect(s.getAuthSecret()).toHaveLength(44);
    expect(stored().generated_at).toBeTruthy();
  });

  it('saves environment secrets so a recreated container without them keeps the same values', () => {
    process.env.MASTER_KEY = 'mk-from-env';
    process.env.AUTH_SECRET = 'as-from-env';
    expect(load().getAuthSecret()).toBe('as-from-env');
    expect(stored()).toMatchObject({ master_key: 'mk-from-env', auth_secret: 'as-from-env' });

    delete process.env.MASTER_KEY;
    delete process.env.AUTH_SECRET;
    fs.mkdirSync(path.join(dir, 'raft'));
    fs.writeFileSync(path.join(dir, 'raft', 'raft.db'), '');
    const s = load();
    expect(s.getMasterKey()).toBe('mk-from-env');
    expect(s.getAuthSecret()).toBe('as-from-env');
  });

  it('never generates new secrets for a node that already has a database', () => {
    fs.mkdirSync(path.join(dir, 'raft'));
    fs.writeFileSync(path.join(dir, 'raft', 'raft.db'), '');
    const s = load();
    expect(s.getAuthSecret()).toBe('');
    expect(s.getMasterKey()).toBe('');
    expect(fs.existsSync(file())).toBe(false);
  });

  it('the environment still wins over a different file', () => {
    load().getAuthSecret();
    process.env.AUTH_SECRET = 'override';
    expect(load().getAuthSecret()).toBe('override');
  });
});
