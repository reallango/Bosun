import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { spawnSync } from 'child_process';
import { DOCKER } from '@/lib/docker/cli';

const hasSh = (process.platform !== 'win32' || !!process.env.BOSUN_TEST_SH) && spawnSync('sh', ['-c', 'exit 0']).status === 0;

const db = vi.hoisted(() => ({ rows: [] as unknown[][], calls: 0, fail: null as null | Error }));
vi.mock('@/lib/db/rqlite-client', () => ({
  rqlite: {
    query: async () => {
      db.calls += 1;
      if (db.fail) throw db.fail;
      return { columns: [], types: [], values: db.rows };
    },
  },
}));

interface SshCall { serverId: string; command: string; timeoutMs: number | undefined; fresh: boolean | undefined }
interface ExecResult { exitCode: number; stdout: string; stderr: string }
const ssh = vi.hoisted(() => ({
  calls: [] as SshCall[],
  run: null as null | ((serverId: string, command: string, opts: { fresh?: boolean }) => Promise<ExecResult>),
}));
vi.mock('@/lib/ssh/connection-pool', () => ({
  runOnServerId: async (serverId: string, command: string, opts: { timeoutMs?: number; fresh?: boolean } = {}) => {
    ssh.calls.push({ serverId, command, timeoutMs: opts.timeoutMs, fresh: opts.fresh });
    if (!ssh.run) throw new Error('SSH connection lost');
    return { ...(await ssh.run(serverId, command, opts)), platform: 'linux' };
  },
}));

const FULL = 'a'.repeat(12) + 'b'.repeat(52);
const SHORT = FULL.slice(0, 12);
const OTHER_FULL = 'c'.repeat(64);

let bin = '';
/** The only executables a probe may see: `sh` and `grep` (Docker is faked per server, so a real one never answers). */
let tools = '';
const SH = spawnSync('sh', ['-c', 'command -v sh'], { encoding: 'utf8' }).stdout.trim() || '/bin/sh';

/** A fake docker on one server: `mode` says who may use it, as the real daemon would. */
function fakeServer(serverId: string, mode: 'ok' | 'sudo' | 'none' | 'daemon' | 'other' | 'nodocker', full = FULL): void {
  const dir = path.join(bin, serverId);
  fs.mkdirSync(dir, { recursive: true });
  if (mode === 'nodocker') return;
  fs.writeFileSync(path.join(dir, 'docker'), `#!/bin/sh
MODE=${mode}
FULL=${full}
SHORT=${SHORT}
if [ "$MODE" = none ]; then
  echo 'permission denied while trying to connect to the Docker daemon socket at unix:///var/run/docker.sock' >&2; exit 1
fi
if [ "$MODE" = sudo ] && [ "$FAKE_SUDO" != 1 ]; then
  echo 'permission denied while trying to connect to the Docker daemon socket at unix:///var/run/docker.sock' >&2; exit 1
fi
if [ "$MODE" = daemon ]; then
  echo 'Cannot connect to the Docker daemon at unix:///var/run/docker.sock. Is the docker daemon running?' >&2; exit 1
fi
case "$1" in
  ps) exit 0 ;;
  inspect) [ "$MODE" = other ] && { echo 'Error: No such object' >&2; exit 1; }
            [ "$4" = "$SHORT" ] && { printf '%s\\n' "$FULL"; exit 0; }
            echo 'Error: No such object' >&2; exit 1 ;;
esac
exit 0
`, { mode: 0o755 });
  // `sudo -n docker …` runs the same fake docker, marked so it can tell how it was reached.
  fs.writeFileSync(path.join(dir, 'sudo'), `#!/bin/sh
[ "$1" = "-n" ] && shift
FAKE_SUDO=1 exec "$@"
`, { mode: 0o755 });
}

beforeEach(() => {
  bin = fs.mkdtempSync(path.join(os.tmpdir(), 'bosun-node-host-'));
  tools = path.join(bin, 'tools');
  fs.mkdirSync(tools);
  for (const tool of ['grep']) {
    const found = spawnSync('sh', ['-c', `command -v ${tool}`], { encoding: 'utf8' }).stdout.trim();
    if (found) fs.symlinkSync(found, path.join(tools, tool));
  }
  db.rows = [];
  db.calls = 0;
  db.fail = null;
  ssh.calls = [];
  // The command really runs, with the fake docker and sudo of that server first on PATH (and no real Docker at all).
  ssh.run = async (serverId, command) => {
    const r = spawnSync(SH, ['-c', command], {
      encoding: 'utf8',
      env: { ...process.env, PATH: `${path.join(bin, serverId)}${path.delimiter}${tools}` },
    });
    return { exitCode: r.status ?? 1, stdout: r.stdout, stderr: r.stderr };
  };
});
afterEach(async () => {
  const { forgetDetectedNodeHost } = await import('./node-host');
  forgetDetectedNodeHost();
  ssh.run = null;
  try { fs.rmSync(bin, { recursive: true, force: true }); } catch { /* temp folder */ }
});

/** One candidate server in the database. */
const server = (id: string, name: string) => [id, name, 'linux'];

describe('matchInspectOutput', () => {
  const full = 'a'.repeat(12) + 'b'.repeat(52);
  it('accepts the full id of one of our containers and nothing else', async () => {
    const { matchInspectOutput } = await import('./node-host');
    expect(matchInspectOutput(['a'.repeat(12)], full + '\n')).toBe(true);
    expect(matchInspectOutput(['a'.repeat(64)], full)).toBe(true);
    expect(matchInspectOutput(['c'.repeat(12)], full)).toBe(false);
    expect(matchInspectOutput(['a'.repeat(12)], '')).toBe(false);
    expect(matchInspectOutput(['a'.repeat(12)], 'Error: No such object')).toBe(false);
    expect(matchInspectOutput(['a'.repeat(12)], 'a'.repeat(12))).toBe(false);   // a short id is not proof
    expect(matchInspectOutput([], full)).toBe(false);
  });
});

describe('finding the server this container runs on', () => {
  const find = async (ids: string[] = [FULL]) => {
    const { findNodeHost } = await import('./node-host');
    return await findNodeHost(ids);
  };

  it.skipIf(!hasSh)('finds the host with plain docker', async () => {
    db.rows = [server('s1', 'node0')];
    fakeServer('s1', 'ok');
    expect(await find()).toEqual({ serverId: 's1', reason: null });
    expect(ssh.calls).toHaveLength(1);
    expect(ssh.calls[0].command.startsWith(DOCKER)).toBe(true);
    expect(ssh.calls[0].timeoutMs).toBe(8000);
  });

  it.skipIf(!hasSh)('probes once when two callers ask at the same time (repeated "Check again" clicks)', async () => {
    const { forgetDetectedNodeHost, findNodeHost } = await import('./node-host');
    forgetDetectedNodeHost();
    db.rows = [server('s1', 'node0')];
    fakeServer('s1', 'ok');
    const realRun = ssh.run!;
    let release!: () => void;
    const held = new Promise<void>(resolve => { release = resolve; });
    ssh.run = async (serverId, command) => { await held; return realRun(serverId, command, {}); };
    const first = findNodeHost([FULL]);
    const second = findNodeHost([FULL]);
    while (ssh.calls.length === 0) await new Promise(resolve => setTimeout(resolve, 1));
    expect(ssh.calls).toHaveLength(1);
    release();
    expect(await first).toEqual({ serverId: 's1', reason: null });
    expect(await second).toEqual({ serverId: 's1', reason: null });
    expect(ssh.calls).toHaveLength(1);
  });

  it.skipIf(!hasSh)('runs one more lookup after the one in progress when a re-check asks, and shares that one', async () => {
    const { forgetDetectedNodeHost, findNodeHost } = await import('./node-host');
    forgetDetectedNodeHost();
    db.rows = [server('s1', 'node0')];
    fakeServer('s1', 'ok');
    const realRun = ssh.run!;
    let release!: () => void;
    const held = new Promise<void>(resolve => { release = resolve; });
    let calls = 0;
    ssh.run = async (serverId, command, opts) => {
      calls += 1;
      if (calls === 1) await held;
      return realRun(serverId, command, opts);
    };
    const first = findNodeHost([FULL]);
    while (ssh.calls.length === 0) await new Promise(resolve => setTimeout(resolve, 1));
    const second = findNodeHost([FULL], { queue: true });
    const third = findNodeHost([FULL], { queue: true });
    release();
    expect(await first).toEqual({ serverId: 's1', reason: null });
    expect(await second).toEqual({ serverId: 's1', reason: null });
    expect(await third).toEqual({ serverId: 's1', reason: null });
    // One lookup was in progress, one was queued; the third click shared the queued one.
    expect(ssh.calls).toHaveLength(2);
  });

  it.skipIf(!hasSh)('a fresh re-check sees a group fix that the old sign-in did not', async () => {
    const { forgetDetectedNodeHost, findNodeHost } = await import('./node-host');
    forgetDetectedNodeHost();
    db.rows = [server('s1', 'node0')];
    fakeServer('s1', 'ok');
    let fixed = false;
    ssh.run = async (_serverId, _command, opts) => {
      if (opts?.fresh && fixed) return { exitCode: 0, stdout: `${FULL}\n`, stderr: '' };
      return { exitCode: 4, stdout: '', stderr: 'permission denied' };
    };
    expect(await findNodeHost([FULL])).toEqual({ serverId: null, reason: { no_access: ['node0'] } });
    forgetDetectedNodeHost();
    fixed = true;
    expect(await findNodeHost([FULL], { fresh: true })).toEqual({ serverId: 's1', reason: null });
    expect(ssh.calls[1].fresh).toBe(true);
  });

  it.skipIf(!hasSh)('finds the host when only sudo may use Docker (the update would work there)', async () => {
    db.rows = [server('s1', 'node0')];
    fakeServer('s1', 'sudo');
    expect(await find()).toEqual({ serverId: 's1', reason: null });
  });

  it.skipIf(!hasSh)('names the servers whose SSH account may not use Docker', async () => {
    db.rows = [server('s1', 'node0'), server('s2', 'node1')];
    fakeServer('s1', 'none');
    fakeServer('s2', 'none');
    expect(await find()).toEqual({ serverId: null, reason: { no_access: ['node0', 'node1'] } });
  });

  it.skipIf(!hasSh)('names the servers that could not be asked at all', async () => {
    db.rows = [server('s1', 'node0')];
    ssh.run = async () => { throw new Error('Timed out while waiting for handshake'); };
    expect(await find()).toEqual({ serverId: null, reason: { unreachable: ['node0'] } });
  });

  it.skipIf(!hasSh)('says there was nothing to ask when no server has an SSH key', async () => {
    db.rows = [];
    expect(await find()).toEqual({ serverId: null, reason: { no_candidates: true } });
    expect(ssh.calls).toHaveLength(0);
  });

  it.skipIf(!hasSh)('counts the servers it asked when none runs this container', async () => {
    db.rows = [server('s1', 'node0'), server('s2', 'node1')];
    fakeServer('s1', 'other');
    fakeServer('s2', 'other');
    expect(await find()).toEqual({ serverId: null, reason: { asked: 2 } });
  });

  it.skipIf(!hasSh)('never matches a server that runs another container', async () => {
    db.rows = [server('s1', 'node0')];
    fakeServer('s1', 'ok', OTHER_FULL);
    expect(await find()).toEqual({ serverId: null, reason: { asked: 1 } });
  });

  it.skipIf(!hasSh)('does not blame a host without Docker', async () => {
    db.rows = [server('s1', 'node0')];
    fakeServer('s1', 'nodocker');
    expect(await find()).toEqual({ serverId: null, reason: { no_docker: 1 } });
  });

  it.skipIf(!hasSh)('does not blame the account when Docker is installed but its daemon is down', async () => {
    db.rows = [server('s1', 'node0')];
    fakeServer('s1', 'daemon');
    expect(await find()).toEqual({ serverId: null, reason: { asked: 1 } });
  });

  it.skipIf(!hasSh)('reports the access problem and the servers that do not run it together', async () => {
    db.rows = [server('s1', 'node0'), server('s2', 'node1')];
    fakeServer('s1', 'none');
    fakeServer('s2', 'other');
    expect(await find()).toEqual({ serverId: null, reason: { no_access: ['node0'], asked: 1 } });
  });

  it.skipIf(!hasSh)('remembers a miss for a while instead of asking again at once', async () => {
    db.rows = [server('s1', 'node0')];
    fakeServer('s1', 'other');
    await find();
    const calls = ssh.calls.length;
    expect(await find()).toEqual({ serverId: null, reason: { asked: 1 } });
    expect(ssh.calls).toHaveLength(calls);
  });

  it('says it could not tell which container it runs in when there is no id to look for', async () => {
    db.rows = [server('s1', 'node0')];
    fakeServer('s1', 'ok');
    expect(await find(['not-a-container-id'])).toEqual({ serverId: null, reason: { no_container: true } });
    expect(await find([])).toEqual({ serverId: null, reason: { no_container: true } });
    expect(ssh.calls).toHaveLength(0);
    expect(db.calls).toBe(0);   // nothing to look up, so the server list is not read either
  });

  it('records that the lookup failed, warns, and tries again next time', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    try {
      db.fail = new Error('rqlite query failed: no leader');
      expect(await find()).toEqual({ serverId: null, reason: { lookup_failed: true } });
      expect(ssh.calls).toHaveLength(0);
      expect(warn).toHaveBeenCalled();
      expect(String(warn.mock.calls[0].join(' '))).toContain('no leader');
      // Not remembered: the next check asks the database again.
      expect(await find()).toEqual({ serverId: null, reason: { lookup_failed: true } });
      expect(db.calls).toBe(2);
    } finally {
      warn.mockRestore();
    }
  });

  it('says it is not in a container when it has no container id at all', async () => {
    const read = fs.readFileSync;
    const fsSpy = vi.spyOn(fs, 'readFileSync').mockImplementation(((file: fs.PathOrFileDescriptor, ...rest: unknown[]) => {
      if (String(file).startsWith('/proc/')) throw new Error('not in a container');
      return (read as unknown as (...args: unknown[]) => unknown)(file, ...rest);
    }) as typeof fs.readFileSync);
    const hostSpy = vi.spyOn(os, 'hostname').mockReturnValue('my-host');
    try {
      const { detectNodeHostWithReason, detectNodeHost } = await import('./node-host');
      expect(await detectNodeHostWithReason()).toEqual({ serverId: null, reason: { no_container: true } });
      expect(await detectNodeHost()).toBe(null);   // Wake-on-LAN keeps its old answer, without throwing
      expect(ssh.calls).toHaveLength(0);
    } finally {
      fsSpy.mockRestore();
      hostSpy.mockRestore();
    }
  });

  it.skipIf(!hasSh)('keeps detectNodeHost() answering the same as before (Wake-on-LAN uses it)', async () => {
    db.rows = [server('s1', 'node0')];
    fakeServer('s1', 'ok');
    const { detectNodeHost, detectNodeHostWithReason } = await import('./node-host');
    const lookup = await detectNodeHostWithReason();
    expect(await detectNodeHost()).toBe(lookup.serverId);
  });
});
