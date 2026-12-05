/**
 * Widget packages on a third-party OS: a script file keyed by the FreeBSD platform id runs through the POSIX
 * runner with environment parameters, while a widget that only ships a `linux` file is refused cleanly.
 */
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

import { runScript } from '@/lib/widgets/runtime/execute';
import { clearAdapterCache } from '@/lib/os/registry';
import { clearOsPackagesCache } from '@/lib/os/loader';

const repoOsDir = path.join(process.cwd(), 'os');
const exampleDir = path.join(process.cwd(), 'docs', 'examples', 'os_freebsd');
const tempDirs: string[] = [];
let previousOsDir: string | undefined;

/** A temporary OS package directory with the built-ins plus the FreeBSD example. */
function tempOsDir(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bosun-widget-freebsd-'));
  tempDirs.push(dir);
  fs.cpSync(path.join(repoOsDir, 'linux'), path.join(dir, 'linux'), { recursive: true });
  fs.cpSync(path.join(repoOsDir, 'windows'), path.join(dir, 'windows'), { recursive: true });
  fs.cpSync(exampleDir, path.join(dir, 'freebsd'), { recursive: true });
  return dir;
}

beforeEach(() => {
  previousOsDir = process.env.BOSUN_OS_DIR;
  process.env.BOSUN_OS_DIR = tempOsDir();
  clearOsPackagesCache();
  clearAdapterCache();
  state.platform = 'freebsd';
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

const loaded = (files: Record<string, string>, params: Record<string, unknown> = {}) => ({
  type: 'test_widget', packageId: 'test_pkg', network: [], credentials: [],
  spec: { scripts: { run: { as: 'service', timeoutSec: 30, files, params } } },
}) as never;

describe('widget scripts on FreeBSD', () => {
  it('runs a files.freebsd script through the POSIX runner with environment parameters', async () => {
    state.files['scripts/run.sh'] = 'echo hi';
    const result = await runScript(
      's1', loaded({ freebsd: 'scripts/run.sh' }, { message: { type: 'text' } }), 'run', { message: 'hello freebsd' },
    );
    expect(result.success).toBe(true);
    expect(state.runs).toHaveLength(1);
    const [serverId, command, opts] = state.runs[0] as [string, string, { stdin?: string }];
    expect(serverId).toBe('s1');
    expect(command).toContain('BOSUN_PARAMS=');
    expect(opts.stdin).toContain("BOSUN_PARAM_message='hello freebsd'");
    expect(opts.stdin).toContain('echo hi');
  });

  it('refuses a widget with only a linux file on a FreeBSD server', async () => {
    state.files['scripts/run.sh'] = 'echo hi';
    await expect(runScript('s1', loaded({ linux: 'scripts/run.sh' }), 'run', {})).rejects.toMatchObject({
      status: 409, code: 'PLATFORM_UNSUPPORTED', message: 'This script is not available on FreeBSD hosts',
    });
    expect(state.runs).toEqual([]);
  });
});
