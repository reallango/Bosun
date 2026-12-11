import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import fs from 'fs';
import os from 'os';
import path from 'path';

const state = vi.hoisted(() => ({
  platform: 'linux',
  files: {} as Record<string, string>,
  runs: [] as unknown[][],
}));

vi.mock('@/lib/db/rqlite-client', () => ({
  rqlite: {
    query: async (sql: string) => (sql.includes('FROM servers') ? { values: [['s1', state.platform]] } : { values: [] }),
    execute: async () => undefined,
  },
  rowsToObjects: (r: { values?: unknown[][] }) => (r.values ?? []).map(row => Object.fromEntries(row.map((v, i) => [i, v]))),
}));
vi.mock('@/lib/ssh/connection-pool', () => ({
  runOnServerId: async (...args: unknown[]) => {
    state.runs.push(args);
    return { stdout: '', stderr: '', exitCode: 0, timedOut: false };
  },
}));
vi.mock('@/lib/widgets/materialize-db', () => ({
  getPackageFile: async (_packageId: string, file: string) => state.files[file] ?? null,
}));

import { buildScriptInvocation, scriptFileFor } from './script-run';
import { commandFor } from './command';
import { evalCond, validateWidgetSpec } from './spec';
import { validateManifest } from '../package-manifest';
import { runScript } from './execute';
import { clearAdapterCache } from '@/lib/os/registry';
import { clearOsPackagesCache } from '@/lib/os/loader';

const repoOsDir = path.join(process.cwd(), 'os');
const tempDirs: string[] = [];
let previousOsDir: string | undefined;

/** A temporary OS package directory with the built-ins plus a fake posix and a fake powershell package. */
function fakeOsDir(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bosun-widget-platforms-'));
  tempDirs.push(dir);
  const linux = JSON.parse(fs.readFileSync(path.join(repoOsDir, 'linux', 'os.json'), 'utf8'));
  for (const [id, family, name] of [['linux', 'posix', 'Linux'], ['windows', 'powershell', 'Windows'], ['ubuntu', 'posix', 'Ubuntu'], ['win11', 'powershell', 'Windows 11']]) {
    const folder = path.join(dir, id);
    // The whole Linux package folder: its manifest names script files (provision/, collect/, detect) that must exist.
    fs.cpSync(path.join(repoOsDir, 'linux'), folder, { recursive: true });
    fs.writeFileSync(path.join(folder, 'os.json'), JSON.stringify({ ...linux, id, family, name, label: name }));
  }
  // Unraid extends Linux and ships no files of its own: every section and file comes from the parent.
  const unraid = path.join(dir, 'unraid');
  fs.mkdirSync(unraid);
  fs.writeFileSync(path.join(unraid, 'os.json'), JSON.stringify({
    schema: 1, id: 'unraid', name: 'Unraid', version: '1.0.0', requires: { api: 4 }, extends: 'linux',
    family: 'posix', label: 'Unraid', icon: 'terminal',
  }));
  return dir;
}

beforeEach(() => {
  previousOsDir = process.env.BOSUN_OS_DIR;
  process.env.BOSUN_OS_DIR = fakeOsDir();
  clearOsPackagesCache();
  clearAdapterCache();
  state.platform = 'linux';
  state.files = {};
  state.runs = [];
});

afterEach(() => {
  if (previousOsDir === undefined) delete process.env.BOSUN_OS_DIR;
  else process.env.BOSUN_OS_DIR = previousOsDir;
  clearOsPackagesCache();
  clearAdapterCache();
  for (const dir of tempDirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});

const PERMS = ['p.view', 'p.run'];
const script = (files: Record<string, unknown>) => ({ as: 'service', timeoutSec: 30, ...files, params: {} });
const v2 = (scripts: Record<string, unknown>, extra: Record<string, unknown> = {}) => ({
  version: 2,
  data: { source: 'snapshot', section: 'services', permission: 'p.view' },
  view: { type: 'text', text: 'x' },
  actions: [],
  scripts,
  ...extra,
});

describe('script files by platform id', () => {
  it('parses the files map and the old linux/windows aliases into the same spec', () => {
    const aliases = validateWidgetSpec(v2({ run: script({ linux: 'scripts/run.sh', windows: 'scripts/run.ps1' }) }), PERMS);
    const files = validateWidgetSpec(v2({ run: script({ files: { linux: 'scripts/run.sh', windows: 'scripts/run.ps1' } }) }), PERMS);
    if (!aliases.ok) throw new Error(aliases.error);
    if (!files.ok) throw new Error(files.error);
    expect(files.value.scripts!.run).toEqual(aliases.value.scripts!.run);
    expect(files.value.scripts!.run).toMatchObject({ files: { linux: 'scripts/run.sh', windows: 'scripts/run.ps1' }, linux: 'scripts/run.sh', windows: 'scripts/run.ps1' });
  });

  it('refuses a platform given twice with different files', () => {
    const r = validateWidgetSpec(v2({ run: script({ files: { linux: 'scripts/a.sh' }, linux: 'scripts/b.sh' }) }), PERMS);
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.error).toContain('given twice with different values');
  });

  it('accepts .sh or .ps1 for an id with no installed OS package, and checks the extension for an installed one', () => {
    for (const file of ['scripts/run.sh', 'scripts/run.ps1']) {
      const r = validateWidgetSpec(v2({ run: script({ files: { freebsd: file } }) }), PERMS);
      expect(r.ok, file).toBe(true);
    }
    const wrong = validateWidgetSpec(v2({ run: script({ files: { ubuntu: 'scripts/run.ps1' } }) }), PERMS);
    expect(wrong.ok).toBe(false);
    if (!wrong.ok) expect(wrong.error).toContain('.sh');
  });

  it('never treats a linux file as the file for another platform', () => {
    expect(scriptFileFor({ linux: 'scripts/run.sh' }, 'ubuntu')).toBeNull();
    expect(scriptFileFor({ files: { linux: 'scripts/run.sh' } }, 'ubuntu')).toBeNull();
    expect(scriptFileFor({ files: { ubuntu: 'scripts/run.sh' } }, 'ubuntu')).toBe('scripts/run.sh');
  });
});

describe('commands by platform id', () => {
  const action = (fields: Record<string, unknown>) => ({
    id: 'run', label: 'Run', permission: 'p.run', as: 'service', params: { x: { type: 'string', maxLength: 20, pattern: '^[a-z]+$' } }, ...fields,
  });

  it('parses command and commands.linux into the same action, keeping the old field', () => {
    const aliases = validateWidgetSpec(v2({ run: script({ linux: 'scripts/run.sh' }) }, { actions: [action({ command: 'echo {{x}}' })] }), PERMS);
    const commands = validateWidgetSpec(v2({ run: script({ linux: 'scripts/run.sh' }) }, { actions: [action({ commands: { linux: 'echo {{x}}' } })] }), PERMS);
    if (!aliases.ok) throw new Error(aliases.error);
    if (!commands.ok) throw new Error(commands.error);
    expect(commands.value.actions[0]).toEqual(aliases.value.actions[0]);
    expect(commands.value.actions[0]).toMatchObject({ command: 'echo {{x}}', commands: { linux: 'echo {{x}}' } });
    expect(commandFor(commands.value.actions[0], 'linux')).toBe('echo {{x}}');
    expect(commandFor(commands.value.actions[0], 'windows')).toBeNull();
  });

  it('refuses a platform given twice with different commands', () => {
    const r = validateWidgetSpec(v2({ run: script({ linux: 'scripts/run.sh' }) }, { actions: [action({ commands: { linux: 'a' }, command: 'b' })] }), PERMS);
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.error).toContain('given twice with different values');
  });

  it('has no command for a platform the map does not name', () => {
    expect(commandFor({ commands: { windows: 'dir' }, command: '', windowsCommand: 'dir' }, 'linux')).toBeNull();
    expect(commandFor({ commands: { windows: 'dir' }, command: '', windowsCommand: 'dir' }, 'windows')).toBe('dir');
  });
});

describe('manifest supports and level 26', () => {
  const manifest = (widget: Record<string, unknown>, requires?: unknown) => ({
    schema: 1, id: 'test_pkg', name: 'Test', version: '0.0.1', description: 'd', author: 'me',
    ...(requires ? { requires } : {}),
    permissions: [{ id: 'test_pkg.view', label: 'View', description: 'View it', group: 'Test', defaultLevel: 'viewer', risk: 'low', scope: 'server' }],
    widgets: [{
      type: 'test_widget', display_name: 'Test', description: 'x', default_size: { w: 4, h: 3 },
      spec: { version: 1, data: { source: 'snapshot', section: 'services', permission: 'test_pkg.view' }, view: { type: 'text', text: 'x' } },
      ...widget,
    }],
  });

  it('derives supports from the old columns when it names none', () => {
    const r = validateManifest(manifest({ supports_linux: true, supports_windows: false }));
    if (!r.ok) throw new Error(r.error);
    expect(r.value.widgets[0].supports).toEqual(['linux']);
  });

  it('accepts any platform id in supports and requires API level 26 for it', () => {
    expect(validateManifest(manifest({ supports: ['linux', 'ubuntu'] })).ok).toBe(false);
    const r = validateManifest(manifest({ supports: ['linux', 'ubuntu'] }, { api: 26 }));
    if (!r.ok) throw new Error(r.error);
    expect(r.value.widgets[0].supports).toEqual(['linux', 'ubuntu']);
    expect(r.value.widgets[0].columns.supports_linux).toBe(1);
    expect(r.value.widgets[0].columns.supports_windows).toBe(0);
  });

  it('requires API level 26 for files and commands but not for the old aliases', () => {
    const filesSpec = { version: 2, data: { source: 'snapshot', section: 'services', permission: 'test_pkg.view' }, view: { type: 'text', text: 'x' }, actions: [], scripts: { run: script({ files: { linux: 'scripts/run.sh' } }) } };
    const oldSpec = { ...filesSpec, scripts: { run: script({ linux: 'scripts/run.sh' }) } };
    expect(validateManifest(manifest({ spec: filesSpec })).ok).toBe(false);
    expect(validateManifest(manifest({ spec: oldSpec })).ok).toBe(true);
    expect(validateManifest(manifest({ spec: filesSpec }, { api: 26 })).ok).toBe(true);

    const commandsSpec = {
      ...oldSpec,
      actions: [{ id: 'run', label: 'Run', permission: 'test_pkg.view', as: 'service', commands: { linux: 'echo hi' } }],
    };
    expect(validateManifest(manifest({ spec: commandsSpec })).ok).toBe(false);
    expect(validateManifest(manifest({ spec: commandsSpec }, { api: 26 })).ok).toBe(true);
  });
});

describe('server conditions read the platform and family', () => {
  it('compares any platform id and the family with equals and in', () => {
    expect(evalCond({ field: 'server.platform', equals: 'ubuntu' }, { server: { platform: 'ubuntu' } })).toBe(true);
    expect(evalCond({ field: 'server.platform', in: ['ubuntu', 'win11'] }, { server: { platform: 'win11' } })).toBe(true);
    expect(evalCond({ field: 'server.family', equals: 'posix' }, { server: { family: 'posix' } })).toBe(true);
    expect(evalCond({ field: 'server.family', in: ['powershell'] }, { server: { family: 'posix' } })).toBe(false);
  });
});

describe('script transport follows the adapter family', () => {
  const hostile = `a b'c;$(id)`;

  it('quotes parameters for the posix family and sends the script text on stdin', () => {
    const inv = buildScriptInvocation('ubuntu', 'echo hi', { x: hostile });
    expect(inv.command).toContain(`BOSUN_PARAM_x='a b'\\''c;$(id)'`);
    expect(inv.stdin).toBe('echo hi');
  });

  it('quotes parameters for the powershell family in the preamble', () => {
    const inv = buildScriptInvocation('win11', 'Write-Output hi', { x: hostile });
    expect(inv.command).toContain(`$env:BOSUN_PARAM_x = 'a b''c;$(id)'`);
    expect(inv.stdin).toBeUndefined();
  });
});

describe('running a package script', () => {
  const loaded = (files: Record<string, string>) => ({
    type: 'test_widget', packageId: 'test_pkg', network: [], credentials: [],
    spec: { scripts: { run: { as: 'service', timeoutSec: 30, files, params: {} } } },
  }) as never;

  it('runs files.<id> on a posix OS package with environment parameters', async () => {
    state.platform = 'ubuntu';
    state.files['scripts/run.sh'] = 'echo hi';
    const r = await runScript('s1', loaded({ ubuntu: 'scripts/run.sh' }), 'run', {});
    expect(r.success).toBe(true);
    expect(state.runs).toHaveLength(1);
    const [serverId, command, opts] = state.runs[0] as [string, string, { stdin?: string }];
    expect(serverId).toBe('s1');
    expect(command).toContain('BOSUN_PARAMS=');
    expect(opts.stdin).toBe('echo hi');
  });

  it('runs a powershell-family file through the preamble', async () => {
    state.platform = 'win11';
    state.files['scripts/run.ps1'] = 'Write-Output hi';
    const r = await runScript('s1', loaded({ win11: 'scripts/run.ps1' }), 'run', {});
    expect(r.success).toBe(true);
    const [, command, opts] = state.runs[0] as [string, string, { stdin?: string }];
    expect(command).toContain('$env:BOSUN_PARAMS = ');
    expect(opts.stdin).toBeUndefined();
  });

  it('refuses an id with no file, and never runs the linux file there', async () => {
    state.platform = 'ubuntu';
    state.files['scripts/run.sh'] = 'echo hi';
    await expect(runScript('s1', loaded({ linux: 'scripts/run.sh' }), 'run', {})).rejects.toMatchObject({
      status: 409, code: 'PLATFORM_UNSUPPORTED', message: 'This script is not available on Ubuntu hosts',
    });
    expect(state.runs).toEqual([]);
  });

  it('runs the linux file on an unraid host through the platform chain', async () => {
    state.platform = 'unraid';
    state.files['scripts/run.sh'] = 'echo linux';
    const r = await runScript('s1', loaded({ linux: 'scripts/run.sh' }), 'run', {});
    expect(r.success).toBe(true);
    const [, , opts] = state.runs[0] as [string, string, { stdin?: string }];
    expect(opts.stdin).toBe('echo linux');
  });

  it('prefers the unraid file when the widget ships one', async () => {
    state.platform = 'unraid';
    state.files['scripts/run.sh'] = 'echo linux';
    state.files['scripts/unraid.sh'] = 'echo unraid';
    const r = await runScript('s1', loaded({ linux: 'scripts/run.sh', unraid: 'scripts/unraid.sh' }), 'run', {});
    expect(r.success).toBe(true);
    const [, , opts] = state.runs[0] as [string, string, { stdin?: string }];
    expect(opts.stdin).toBe('echo unraid');
  });

  it('still refuses a freebsd-only file on unraid', async () => {
    state.platform = 'unraid';
    state.files['scripts/run.sh'] = 'echo bsd';
    await expect(runScript('s1', loaded({ freebsd: 'scripts/run.sh' }), 'run', {})).rejects.toMatchObject({
      status: 409, code: 'PLATFORM_UNSUPPORTED', message: 'This script is not available on Unraid hosts',
    });
    expect(state.runs).toEqual([]);
  });
});
