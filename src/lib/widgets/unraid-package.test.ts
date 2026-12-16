import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { spawnSync } from 'child_process';
import { validateFiles, validateManifest, validateScriptFiles } from './package-manifest';
import { buildScriptInvocation } from './runtime/script-run';
import { composeScript, includePathsFor } from './runtime/script-compose';
import { evalCond, getPath } from './runtime/spec';
import type { Block } from './runtime/spec-v2';
import { WIDGET_API_LEVEL } from './api-level';
import { supportsPlatform } from '@/components/widgets/registry-loader';
import type { WidgetDefinition } from '@/types/widget';

const pkg = path.join(process.cwd(), 'widgets', 'unraid');
const fixtures = path.join(process.cwd(), 'src/lib/widgets/__fixtures__/unraid');
const raw = JSON.parse(fs.readFileSync(path.join(pkg, 'manifest.json'), 'utf8'));
const hasSh = spawnSync('sh', ['-c', 'exit 0']).status === 0;

function filesIn(folder: string, base = folder): Record<string, string> {
  const out: Record<string, string> = {};
  for (const name of fs.readdirSync(folder)) {
    const p = path.join(folder, name);
    const rel = path.relative(base, p).split(path.sep).join('/');
    if (fs.statSync(p).isDirectory()) Object.assign(out, filesIn(p, base));
    else out[rel] = fs.readFileSync(p, 'utf8');
  }
  return out;
}

const scriptSpec = (id: string) => raw.widgets[0].spec.scripts[id] as { files: Record<string, string>; include?: Record<string, string[]> };

/** A script as the host receives it: the package file with its included fragments. */
function composed(id: string): string {
  const spec = scriptSpec(id);
  const fragments = includePathsFor(spec as never, 'unraid').map(p => fs.readFileSync(path.join(pkg, p), 'utf8'));
  return composeScript(fs.readFileSync(path.join(pkg, spec.files.unraid), 'utf8'), fragments);
}

function runScript(id: string, env: Record<string, string>) {
  const inv = buildScriptInvocation('unraid', composed(id), {}, { account: 'service' });
  return spawnSync('sh', ['-c', inv.command], { input: inv.stdin, encoding: 'utf8', env: { ...process.env, ...env } });
}

let dir = '';
beforeEach(() => { dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bosun-unraid-')); });
afterEach(() => { fs.rmSync(dir, { recursive: true, force: true }); });

interface Setup {
  varIni?: string;
  varIniText?: string;
  disksIni?: string;
  shares?: boolean;
  history?: boolean | string;
  upsRunning?: boolean;
}

/** A fake Unraid host: the state dir, the flash folder, apcaccess and the APC init script. */
function setup(opts: Setup = {}) {
  const state = path.join(dir, 'state');
  const boot = path.join(dir, 'boot');
  const bin = path.join(dir, 'bin');
  fs.mkdirSync(state, { recursive: true });
  fs.mkdirSync(path.join(boot, 'config'), { recursive: true });
  fs.mkdirSync(bin, { recursive: true });
  fs.copyFileSync(path.join(fixtures, opts.varIni ?? 'var.ini'), path.join(state, 'var.ini'));
  if (opts.varIniText !== undefined) fs.writeFileSync(path.join(state, 'var.ini'), opts.varIniText);
  fs.copyFileSync(path.join(fixtures, opts.disksIni ?? 'disks.ini'), path.join(state, 'disks.ini'));
  if (opts.shares !== false) fs.copyFileSync(path.join(fixtures, 'shares.ini'), path.join(state, 'shares.ini'));
  if (opts.history !== false) {
    const source = typeof opts.history === 'string'
      ? (path.isAbsolute(opts.history) ? opts.history : path.join(fixtures, opts.history))
      : path.join(fixtures, 'parity-checks.log');
    fs.copyFileSync(source, path.join(boot, 'config', 'parity-checks.log'));
  }
  const called = path.join(dir, 'apcaccess-called');
  fs.writeFileSync(path.join(bin, 'apcaccess'), `#!/bin/sh\necho called > '${called}'\ncat '${path.join(fixtures, 'apcaccess.txt')}'\n`, { mode: 0o755 });
  const rc = path.join(dir, 'rc.apcupsd');
  fs.writeFileSync(rc, opts.upsRunning === false
    ? '#!/bin/sh\necho "APC-UPS Power Management is not running."\n'
    : '#!/bin/sh\necho "APC-UPS Power Management is running."\n', { mode: 0o755 });
  return {
    env: {
      BOSUN_UNRAID_STATE_DIR: state,
      BOSUN_UNRAID_BOOT_DIR: boot,
      BOSUN_UNRAID_APCUPSD_RC: rc,
      PATH: `${bin}${path.delimiter}${process.env.PATH}`,
    },
    called,
  };
}

const overview = (env: Record<string, string>) => {
  const r = runScript('overview', env);
  expect(r.status, r.stderr).toBe(0);
  return JSON.parse(r.stdout) as Record<string, any>;
};

const summary = (env: Record<string, string>) => {
  const r = runScript('summary', env);
  expect(r.status, r.stderr).toBe(0);
  return JSON.parse(r.stdout) as Record<string, any>;
};

describe('the Unraid package', () => {
  const m = validateManifest(raw);
  const widget = raw.widgets[0];

  it('is a valid package at widget API level 26, the lowest level its keys need', () => {
    expect(m.ok, m.ok ? '' : m.error).toBe(true);
    if (!m.ok) return;
    expect(m.value.id).toBe('unraid');
    expect(m.value.name).toBe('Unraid');
    expect(m.value.requires?.api).toBe(26);
    expect(m.value.requires?.api).toBeLessThanOrEqual(WIDGET_API_LEVEL);
  });

  it('ships every script and fragment it names', () => {
    if (!m.ok) return;
    const files = validateFiles(filesIn(pkg));
    expect(files.ok, files.ok ? '' : files.error).toBe(true);
    if (!files.ok) return;
    const scripts = validateScriptFiles(m.value, files.value);
    expect(scripts.ok, scripts.ok ? '' : scripts.error).toBe(true);
  });

  it('is offered on Unraid hosts only, never on plain Linux or another platform', () => {
    expect(m.ok).toBe(true);
    if (!m.ok) return;
    const validated = m.value.widgets[0];
    expect(validated.supports).toEqual(['unraid']);
    const def = { type: validated.type, supports: validated.supports } as WidgetDefinition;
    expect(supportsPlatform(def, 'unraid')).toBe(true);
    expect(supportsPlatform(def, 'linux')).toBe(false);
    expect(supportsPlatform(def, 'windows')).toBe(false);
    expect(supportsPlatform(def, 'freebsd')).toBe(false);
  });

  it('has one viewer-level permission, used for the data and the dataset', () => {
    expect(m.ok).toBe(true);
    if (!m.ok) return;
    expect(m.value.permissions.map(p => p.id)).toEqual(['unraid.view']);
    const perm = m.value.permissions[0];
    expect(perm.defaultLevel).toBe('viewer');
    expect(perm.risk).toBe('low');
    expect(perm.scope).toBe('server');
    expect(m.value.widgets[0].spec?.data.permission).toBe('unraid.view');
    expect(m.value.widgets[0].spec?.datasets?.summary.permission).toBe('unraid.view');
  });

  it('is read-only: no actions, every script runs as the service account', () => {
    expect(widget.spec.actions ?? []).toEqual([]);
    for (const [id, script] of Object.entries(widget.spec.scripts as Record<string, { as?: string; files: Record<string, string> }>)) {
      expect(script.as, id).toBe('service');
      expect(Object.keys(script.files), id).toEqual(['unraid']);
      expect(script.files.unraid.endsWith('.sh'), id).toBe(true);
    }
  });

  it('refreshes no faster than a minute (these are RAM reads)', () => {
    expect(widget.refresh_interval).toBeGreaterThanOrEqual(60);
  });
});

describe.skipIf(!hasSh)('the Unraid scripts on a fake host', () => {
  it('reads the live sample: array, disks, shares, parity history and UPS', () => {
    const { env, called } = setup();
    const d = overview(env);
    expect(d.available).toBe(true);
    expect(d.notice).toBe('');
    expect(d.state).toBe('STARTED');
    expect(d.stateLabel).toBe('Started');
    expect(d.started).toBe(true);
    expect(d.version).toBe('7.4.1');
    expect(d.name).toBe('Tower');
    expect(d.array).toMatchObject({
      mdNumDisks: 2, mdNumDisabled: 2, mdNumInvalid: 2, mdNumMissing: 0,
      dataDisks: 1, parityDisks: 0, poolDisks: 0, presentDisks: 1,
      shareCount: 7, moverActive: false, sbClean: true, sbSyncErrs: 0,
    });
    expect(d.parity).toMatchObject({ present: false, status: 'none', valid: null, running: false, syncErrors: 0 });
    expect(d.parity.history).toHaveLength(5);
    expect(d.parity.history.map((h: { date: string }) => h.date)).toEqual([
      '2026 Aug 01 03:00:00', '2026 Jul 01 03:00:00', '2026 Jun 01 03:00:00', '2026 May 01 03:00:00', '2026 Mar 02 03:00:00',
    ]);
    expect(d.parity.history[3]).toMatchObject({ durationSec: 13000, speed: '135.0 MB/s', errors: 1 });

    const disk1 = d.disks.find((x: { name: string }) => x.name === 'disk1');
    expect(disk1).toMatchObject({
      present: true, status: 'DISK_OK', statusLabel: 'ok', sizeBytes: 5242848 * 1024,
      usedPercent: 87.6, tempC: null, spunDown: false, spinLabel: 'active', errors: 0, fsType: 'xfs', fsStatus: 'Mounted',
    });
    const parity = d.disks.find((x: { name: string }) => x.name === 'parity');
    expect(parity).toMatchObject({ present: false, statusLabel: 'no disk', sizeBytes: 0 });

    expect(d.shares).toHaveLength(2);
    expect(d.shares[0]).toMatchObject({ name: 'appdata', cache: 'prefer', cacheLabel: 'Cache preferred', usedPercent: 25, exclusive: false });
    expect(d.shares[1]).toMatchObject({ name: 'media', cache: 'yes', cacheLabel: 'Cache', exclusive: true });

    expect(d.ups).toMatchObject({
      service: 'running', available: true, status: 'ONLINE', batteryPercent: 100, runtimeSec: 1800,
      loadPercent: 12, model: 'Back-UPS RS 1500MS2', lineVoltage: 230, nominalPower: 300,
    });
    expect(fs.existsSync(called)).toBe(true);
    expect(d.summary).toEqual({ state: 'Started', started: true, disks: 1, parity: 'none', errors: 0, shares: 7, ups: 'running' });
  });

  it('reports a running parity check: progress, speed, ETA and the correcting flag', () => {
    const d = overview(setup({ varIni: 'var-parity-running.ini', disksIni: 'disks-pool.ini' }).env);
    expect(d.parity).toMatchObject({
      present: true, status: 'invalid', valid: false, running: true, action: 'check', actionLabel: 'Checking parity',
      progressPercent: 42.5, speedBytesPerSec: 20971520, etaSec: 28076, correcting: true,
    });
    expect(d.summary.parity).toBe('checking');
  });

  it('shows a clear notice and no shares when the array is stopped', () => {
    const d = overview(setup({ varIni: 'var-stopped.ini', disksIni: 'disks-stopped.ini' }).env);
    expect(d.started).toBe(false);
    expect(d.state).toBe('STOPPED');
    expect(d.stateLabel).toBe('Stopped');
    expect(d.notice).toContain('The Unraid array is stopped');
    expect(d.shares).toEqual([]);
    expect(d.summary).toMatchObject({ state: 'Stopped', started: false, shares: 0 });
    const disk1 = d.disks.find((x: { name: string }) => x.name === 'disk1');
    expect(disk1).toMatchObject({ present: true, usedPercent: null, usedBytes: null, freeBytes: null, tempC: null, spinLabel: 'spun down' });
  });

  it('shows a degraded array per disk and sums the errors instead of trusting the slot counters', () => {
    const d = overview(setup({ disksIni: 'disks-degraded.ini' }).env);
    const disk2 = d.disks.find((x: { name: string }) => x.name === 'disk2');
    expect(disk2).toMatchObject({ present: true, status: 'DISK_INVALID', statusLabel: 'invalid', errors: 3, spunDown: true, spinLabel: 'spun down' });
    const disk3 = d.disks.find((x: { name: string }) => x.name === 'disk3');
    expect(disk3).toMatchObject({ present: false, status: 'DISK_DSBL', statusLabel: 'disabled', errors: 1 });
    expect(d.summary.errors).toBe(4);
    expect(d.parity.present).toBe(true);
  });

  it('lists a cache pool disk with its filesystem', () => {
    const d = overview(setup({ disksIni: 'disks-pool.ini' }).env);
    const cache = d.disks.find((x: { name: string }) => x.name === 'cache');
    expect(cache).toMatchObject({ type: 'Cache', present: true, statusLabel: 'ok', tempC: 41, fsType: 'btrfs', usedPercent: 48.8 });
    expect(d.array).toMatchObject({ dataDisks: 1, parityDisks: 1, poolDisks: 1, presentDisks: 3 });
  });

  it('reads an errored array as an error that needs its disk assignments fixed, not as a plain stop', () => {
    const d = overview(setup({ varIni: 'var-error.ini', disksIni: 'disks-degraded.ini' }).env);
    expect(d.started).toBe(false);
    expect(d.state).toBe('ERROR:TOO_MANY_MISSING_DISKS');
    expect(d.stateLabel).toBe('Error: too many missing disks');
    expect(d.notice).toContain('The Unraid array is in an error state');
    expect(d.notice).toContain('disk assignments');
    expect(d.notice).not.toContain('The Unraid array is stopped');
    expect(d.shares).toEqual([]);
    expect(d.summary).toMatchObject({ state: 'Error: too many missing disks', started: false });

    const compact = summary(setup({ varIni: 'var-error.ini', disksIni: 'disks-degraded.ini' }).env);
    expect(compact).toMatchObject({
      state: 'ERROR:TOO_MANY_MISSING_DISKS', stateLabel: 'Error: too many missing disks', started: false,
      notice: expect.stringContaining('disk assignments'),
    });
  });

  it('turns every ERROR:* state into a readable label', () => {
    const base = fs.readFileSync(path.join(fixtures, 'var.ini'), 'utf8');
    const cases: [string, string][] = [
      ['ERROR:NO_DEVICES', 'Error: no devices'],
      ['ERROR:INVALID_EXPANSION', 'Error: invalid expansion'],
      ['ERROR:NEW_DISK_PRESENT', 'Error: new disk present'],
      ['ERROR:WRONG_DISK', 'Error: wrong disk'],
    ];
    for (const [state, label] of cases) {
      const d = overview(setup({ varIniText: base.replace('mdState="STARTED"', `mdState="${state}"`) }).env);
      expect(d.stateLabel, state).toBe(label);
      expect(d.started, state).toBe(false);
      expect(d.notice, state).toContain('error state');
    }
  });

  it('does not call apcaccess when the APC service is not running', () => {
    const { env, called } = setup({ upsRunning: false });
    const d = overview(env);
    expect(d.ups).toEqual({ service: 'not running', available: false });
    expect(fs.existsSync(called)).toBe(false);
  });

  it('returns an empty history when the flash log is missing, and skips garbage lines', () => {
    expect(overview(setup({ history: false }).env).parity.history).toEqual([]);
    const garbage = path.join(dir, 'garbage.log');
    fs.writeFileSync(garbage, 'not a record\n\nheader|duration|speed|errors\n2026 Jan 01|oops|1 MB/s|0\n');
    expect(overview(setup({ history: garbage }).env).parity.history).toEqual([]);
  });

  it('says so when the Unraid state files are not there, instead of failing', () => {
    const r = runScript('overview', {
      BOSUN_UNRAID_STATE_DIR: path.join(dir, 'missing'),
      BOSUN_UNRAID_BOOT_DIR: path.join(dir, 'boot'),
      BOSUN_UNRAID_APCUPSD_RC: path.join(dir, 'rc.apcupsd'),
    });
    expect(r.status, r.stderr).toBe(0);
    const d = JSON.parse(r.stdout);
    expect(d.available).toBe(false);
    expect(d.notice).toContain('not found');
  });

  it('the summary dataset is compact and matches the full data', () => {
    const env = setup().env;
    const full = overview(env);
    const compact = summary(env);
    expect(compact).toEqual({
      available: true, notice: '', state: 'STARTED', stateLabel: 'Started', started: true,
      disks: full.summary.disks, parity: full.summary.parity, errors: full.summary.errors,
      shares: full.summary.shares, ups: full.summary.ups,
    });
    expect(Array.isArray(compact.disks)).toBe(false);
  });
});

describe.skipIf(!hasSh)('the Unraid spec renders from the real data', () => {
  const validated = validateManifest(raw);
  if (!validated.ok) throw new Error(validated.error);
  const spec = validated.value.widgets[0].spec;
  const view = spec?.view;
  if (!view) throw new Error('the Unraid spec has no view');
  const blocks = (view.blocks ?? []) as Block[];
  const looks = ['array', 'disks', 'parity', 'shares', 'ups'];
  const CONTEXT_PATH_RE = /^(datasets|context|config|state|server|lookups|collect)\./;
  const pathIn = (ctx: { data?: unknown; config?: Record<string, unknown> }, p: string) =>
    CONTEXT_PATH_RE.test(p) ? getPath(ctx, p) : getPath(ctx.data, p);

  const cases: { name: string; opts: Setup; emptyTables?: string[] }[] = [
    { name: 'live', opts: {} },
    { name: 'degraded', opts: { disksIni: 'disks-degraded.ini' } },
    { name: 'pool', opts: { disksIni: 'disks-pool.ini' } },
    { name: 'stopped', opts: { varIni: 'var-stopped.ini', disksIni: 'disks-stopped.ini' }, emptyTables: ['shares'] },
    { name: 'parity running', opts: { varIni: 'var-parity-running.ini', disksIni: 'disks-pool.ini' } },
  ];

  for (const c of cases) {
    it(`resolves every visible path and fills the tables (${c.name})`, () => {
      const data = overview(setup(c.opts).env);
      for (const look of looks) {
        const ctx = { data, config: { look } };
        let tables = 0;
        for (const block of blocks) {
          if (block.when && !evalCond(block.when, ctx)) continue;
          const p = (block as { path?: unknown }).path;
          if (typeof p === 'string') {
            expect(pathIn(ctx, p), `${c.name}/${look}: ${block.type} path ${p}`).not.toBeUndefined();
          }
          if (block.type === 'view' && block.view.type === 'table') {
            tables += 1;
            const rows = pathIn(ctx, (block as { path: string }).path);
            expect(Array.isArray(rows), `${c.name}/${look}: table path`).toBe(true);
            if (c.emptyTables?.includes(look)) expect(rows).toEqual([]);
            else expect((rows as unknown[]).length, `${c.name}/${look}: table rows`).toBeGreaterThan(0);
          }
        }
        if (look !== 'ups') expect(tables, `${c.name}/${look}: table blocks`).toBeGreaterThan(0);
      }
    });
  }
});

describe('the Unraid scripts are read-only', () => {
  /** The scripts without their comments: what actually runs. */
  const code = (id: string) => composed(id).split('\n').filter(l => !/^\s*#/.test(l)).join('\n');

  it('never runs smartctl, du, ls or find, and never touches an array path', () => {
    for (const id of ['overview', 'summary']) {
      const text = code(id);
      for (const command of ['smartctl', 'du', 'ls', 'find']) {
        expect(text, `${id}: ${command}`).not.toMatch(new RegExp(`(^|[;&|(]\\s*|\\s)${command}(\\s|$)`));
      }
      expect(text, id).not.toContain('/mnt/');
    }
  });

  it('reads only the state files and the flash parity log', () => {
    for (const id of ['overview', 'summary']) {
      const text = composed(id);
      expect(text).toContain('var.ini');
      expect(text).toContain('disks.ini');
      expect(text).toContain('parity-checks.log');
    }
  });
});
