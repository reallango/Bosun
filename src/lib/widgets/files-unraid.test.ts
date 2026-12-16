import { afterAll, describe, expect, it } from 'vitest';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { spawnSync } from 'child_process';
import { validateManifest } from './package-manifest';
import { visible } from './runtime/layout';
import { composeScript, includePathsFor } from './runtime/script-compose';
import { buildScriptInvocation } from './runtime/script-run';

const pkg = path.join(process.cwd(), 'widgets', 'files');
const manifest = JSON.parse(fs.readFileSync(path.join(pkg, 'manifest.json'), 'utf8'));
const parsed = validateManifest(manifest);
if (!parsed.ok) throw new Error(parsed.error);
const spec = parsed.value.widgets[0].spec!;
const scripts = spec.scripts ?? {};
const defaultRoots = '/,/home,/srv,/var/log,/tmp';

function scriptText(id: string): string {
  const script = scripts[id];
  const file = script.files?.linux;
  if (!file) throw new Error(`no Linux file for ${id}`);
  const fragments = includePathsFor(script, 'linux').map(p => fs.readFileSync(path.join(pkg, p), 'utf8'));
  return composeScript(fs.readFileSync(path.join(pkg, file), 'utf8'), fragments);
}

function run(id: string, params: Record<string, string>, env: Record<string, string | undefined>) {
  const script = scripts[id];
  const inv = buildScriptInvocation('linux', scriptText(id), params, { account: script.as });
  return spawnSync('sh', ['-c', inv.command], {
    input: inv.stdin,
    encoding: 'utf8',
    timeout: 60_000,
    env: { ...process.env, ...env },
  });
}

interface FakeUnraid {
  root: string;
  mnt: string;
  state: string;
  version: string;
  env: Record<string, string | undefined>;
}

function fakeUnraid(base: string, state = 'mdState="STARTED"\nfsState="Started"\n'): FakeUnraid {
  const root = fs.mkdtempSync(path.join(base, 'unraid-'));
  const mnt = path.join(root, 'mnt');
  const stateDir = path.join(root, 'state');
  const version = path.join(root, 'unraid-version');
  fs.mkdirSync(mnt);
  fs.mkdirSync(stateDir);
  fs.writeFileSync(version, '7.4.1\n');
  fs.writeFileSync(path.join(stateDir, 'var.ini'), state);
  const env: Record<string, string | undefined> = {
    BOSUN_UNRAID_VERSION_FILE: version,
    BOSUN_UNRAID_MNT: mnt,
    BOSUN_UNRAID_STATE_DIR: stateDir,
  };
  return { root, mnt, state: stateDir, version, env };
}

function parse(r: ReturnType<typeof run>) {
  return JSON.parse(r.stdout.split('\n').filter(line => line && !line.startsWith('DONE ')).join('\n')) as Record<string, unknown>;
}

const base = fs.mkdtempSync(path.join(os.tmpdir(), 'bosun-files-unraid-'));
afterAll(() => fs.rmSync(base, { recursive: true, force: true }));

describe('the File Manager on Unraid', () => {
  it('replaces the default places with the array, its disks and its pools', () => {
    const u = fakeUnraid(base);
    fs.mkdirSync(path.join(u.mnt, 'user'));
    fs.mkdirSync(path.join(u.mnt, 'disk1'));
    fs.mkdirSync(path.join(u.mnt, 'disk2'));
    fs.mkdirSync(path.join(u.mnt, 'disk10'));
    fs.mkdirSync(path.join(u.mnt, 'cache'));
    fs.mkdirSync(path.join(u.mnt, 'disks'));
    fs.mkdirSync(path.join(u.mnt, 'disks', 'unassigned'));
    const env = { ...u.env, BOSUN_UNRAID_MOUNTS: path.join(u.mnt, 'cache') };
    const r = run('roots', { roots: defaultRoots, jail: '/' }, env);
    expect(r.status, r.stderr).toBe(0);
    const roots = parse(r).roots as { name: string; path: string }[];
    expect(roots.map(x => x.name)).toEqual(['user', 'disk1', 'disk2', 'disk10', 'cache', 'home', 'log', 'tmp']);
    expect(roots.map(x => x.path)).toContain(path.join(u.mnt, 'disk10'));
    expect(roots.map(x => x.path)).not.toContain(path.join(u.mnt, 'disks'));
  });

  it('leaves a customised roots value exactly as it is', () => {
    const u = fakeUnraid(base);
    fs.mkdirSync(path.join(u.mnt, 'disk1'));
    fs.mkdirSync(path.join(u.mnt, 'cache'));
    const custom = `${u.mnt}/disk1,${u.mnt}/cache`;
    const r = run('roots', { roots: custom, jail: '/' }, { ...u.env, BOSUN_UNRAID_MOUNTS: path.join(u.mnt, 'cache') });
    expect(r.status, r.stderr).toBe(0);
    expect((parse(r).roots as { name: string }[]).map(x => x.name)).toEqual(['disk1', 'cache']);
  });

  it('shows no /mnt/user or array disks while the array is stopped', () => {
    const u = fakeUnraid(base, 'mdState="STOPPED"\nfsState="Stopped"\n');
    const r = run('roots', { roots: defaultRoots, jail: '/' }, u.env);
    expect(r.status, r.stderr).toBe(0);
    const names = (parse(r).roots as { name: string }[]).map(x => x.name);
    expect(names).not.toContain('user');
    expect(names.some(name => name.startsWith('disk'))).toBe(false);
    expect(names).toContain('home');
  });

  it('reports the Unraid host and array state in capabilities and info', () => {
    const started = fakeUnraid(base);
    let r = run('capabilities', {}, started.env);
    expect(r.status, r.stderr).toBe(0);
    expect(parse(r)).toMatchObject({ unraid: true, unraid_array: 'started' });
    r = run('info', {}, started.env);
    expect(parse(r)).toMatchObject({ ok: true, unraid: true, unraid_array: 'started' });

    const stopped = fakeUnraid(base, 'mdState="ERROR:22"\nfsState="Stopped"\n');
    expect(parse(run('capabilities', {}, stopped.env))).toMatchObject({ unraid: true, unraid_array: 'stopped' });

    const unknown = fakeUnraid(base);
    fs.rmSync(path.join(unknown.state, 'var.ini'));
    expect(parse(run('capabilities', {}, unknown.env))).toMatchObject({ unraid: true, unraid_array: 'unknown' });
  });

  it('shows the stopped-array notice only when the array is stopped', () => {
    type When = Parameters<typeof visible>[0]['when'];
    const block = (spec.view as { blocks: { type: string; when?: When }[] }).blocks.find(b => b.type === 'notice');
    expect(block).toBeTruthy();
    const ctx = (data: unknown) => ({ data } as unknown as Parameters<typeof visible>[1]);
    expect(visible(block!, ctx({ unraid: true, unraid_array: 'stopped' }))).toBe(true);
    expect(visible(block!, ctx({ unraid: true, unraid_array: 'started' }))).toBe(false);
    expect(visible(block!, ctx({}))).toBe(false);
  });

  it('prints exactly the old capabilities JSON on a non-Unraid host', () => {
    const r = run('capabilities', {}, { BOSUN_UNRAID_VERSION_FILE: path.join(base, 'missing') });
    expect(r.status, r.stderr).toBe(0);
    const data = parse(r);
    expect(Object.keys(data)).toEqual(['ok', 'zip', 'tar', 'gzip', 'unzip']);
    expect(data).not.toHaveProperty('unraid');
  });

  it('refuses a copy or move that mixes /mnt/user and /mnt/diskN', () => {
    const u = fakeUnraid(base);
    fs.mkdirSync(path.join(u.mnt, 'user', 'share'), { recursive: true });
    fs.mkdirSync(path.join(u.mnt, 'disk1', 'share'), { recursive: true });
    fs.writeFileSync(path.join(u.mnt, 'user', 'share', 'mix'), 'mix\n');
    fs.writeFileSync(path.join(u.mnt, 'disk1', 'share', 'mix2'), 'mix2\n');

    let r = run('copy', { paths: path.join(u.mnt, 'user', 'share', 'mix'), to: path.join(u.mnt, 'disk1', 'share'), jail: u.mnt }, u.env);
    expect(r.status).toBe(1);
    expect(r.stderr).toContain('Do not mix /mnt/user and /mnt/diskN');
    expect(fs.existsSync(path.join(u.mnt, 'disk1', 'share', 'mix'))).toBe(false);

    r = run('move', { paths: path.join(u.mnt, 'disk1', 'share', 'mix2'), to: path.join(u.mnt, 'user', 'share'), jail: u.mnt }, u.env);
    expect(r.status).toBe(1);
    expect(r.stderr).toContain('Do not mix /mnt/user and /mnt/diskN');
    expect(fs.existsSync(path.join(u.mnt, 'disk1', 'share', 'mix2'))).toBe(true);

    // Without the Unraid marker the same copy is allowed.
    const linuxEnv = { ...u.env, BOSUN_UNRAID_VERSION_FILE: path.join(u.root, 'missing') };
    r = run('copy', { paths: path.join(u.mnt, 'user', 'share', 'mix'), to: path.join(u.mnt, 'disk1', 'share'), jail: u.mnt }, linuxEnv);
    expect(r.status, r.stderr).toBe(0);
    expect(fs.existsSync(path.join(u.mnt, 'disk1', 'share', 'mix'))).toBe(true);
  });
});
