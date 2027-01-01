/**
 * The launcher of a long-running stream script (`stopWhenInputEnds`, a camera), exercised with real processes: the
 * script's own end must end the launcher at once with its exit code, and the end of the channel must leave nothing of the
 * script running on the host, under dash, bash and BusyBox sh.
 */
import { spawn, spawnSync } from 'child_process';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { afterAll, describe, expect, it } from 'vitest';
import { buildStreamInvocation } from './script-run';

const shells = ([
  ['dash', ['/usr/bin/dash', '/bin/dash'].find(p => fs.existsSync(p))],
  ['bash', ['/bin/bash', '/usr/bin/bash'].find(p => fs.existsSync(p))],
  ['busybox', ['/usr/bin/busybox', '/bin/busybox'].find(p => fs.existsSync(p))],
] as [string, string | undefined][]).filter(([, p]) => !!p) as [string, string][];

/** A directory whose `sh` is the shell under test, so the launcher's own `sh -c` runs under it. */
const binDirs: string[] = [];
function pathWithShell(name: string, real: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), `bosun-sh-${name}-`));
  binDirs.push(dir);
  // BusyBox picks its applet from argv[0], so it is exec'd with the name `sh`.
  const body = name === 'busybox' ? `exec ${real} sh "$@"\n` : `exec ${real} "$@"\n`;
  fs.writeFileSync(path.join(dir, 'sh'), `#!/bin/sh\n${body}`, { mode: 0o755 });
  return dir;
}

afterAll(() => {
  for (const dir of binDirs) fs.rmSync(dir, { recursive: true, force: true });
});

function commandFor(script: string): string {
  return buildStreamInvocation('linux', script, {}, { jobId: 'camera0001', stopWhenInputEnds: true }).command;
}

function running(pattern: string): boolean {
  return spawnSync('pgrep', ['-f', pattern], { encoding: 'utf8' }).status === 0;
}

async function waitFor(check: () => boolean, ms: number): Promise<boolean> {
  const until = Date.now() + ms;
  while (Date.now() < until) {
    if (check()) return true;
    await new Promise(r => setTimeout(r, 100));
  }
  return check();
}

describe.each(shells)('the launcher of a long-running stream script (%s)', (name, real) => {
  const env = (shellDir: string) => ({ ...process.env, PATH: `${shellDir}:${process.env.PATH ?? ''}` });

  it("ends at once with the script's own exit code, while the channel is still open", async () => {
    const child = spawn('/bin/sh', ['-c', commandFor('echo hello; exit 3')], {
      env: env(pathWithShell(name, real)), stdio: ['pipe', 'pipe', 'pipe'],
    });
    const started = Date.now();
    const code = await new Promise<number | null>((resolve) => {
      // The channel stays open: only the script ends, and the launcher must notice without waiting for the end of input.
      child.on('exit', (c) => resolve(c));
      setTimeout(() => resolve(null), 8000);
    });
    expect(code).toBe(3);
    expect(Date.now() - started).toBeLessThan(5000);
    child.stdin.end();
  }, 20_000);

  it('leaves nothing the script started when the channel closes', async () => {
    const marker = `bosun-tree-${name}-${process.pid}`;
    const script = [
      // A grandchild that ignores TERM: only the KILL after two seconds stops it, and only a walk of the whole tree
      // finds it at all.
      `sh -c "sh -c 'trap \"\" TERM; while :; do sleep 0.1; done' ${marker}"`,
      'sleep 77322 &',
      'sleep 0.3',
      'while :; do sleep 0.2; done',
    ].join('\n');
    const child = spawn('/bin/sh', ['-c', commandFor(script)], {
      env: env(pathWithShell(name, real)), stdio: ['pipe', 'pipe', 'pipe'],
    });
    expect(await waitFor(() => running(marker) && running('sleep 77322'), 10_000)).toBe(true);
    const exited = new Promise<number | null>(resolve => child.on('exit', c => resolve(c)));
    // Closing the channel is what Bosun's death looks like to the host.
    child.stdin.end();
    expect(await waitFor(() => !running(marker) && !running('sleep 77322'), 15_000)).toBe(true);
    await exited;
  }, 40_000);
});
