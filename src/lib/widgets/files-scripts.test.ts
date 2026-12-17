import { describe, expect, it } from 'vitest';
import path from 'path';
import fs from 'fs';
import os from 'os';
import { spawnSync } from 'child_process';

const script = path.join(process.cwd(), 'test/widgets/files/run.sh');

function run(command: string, args: string[], sh: string) {
  return spawnSync(command, args, {
    encoding: 'utf8',
    timeout: 180_000,
    env: { ...process.env, SH: sh },
  });
}

function report(label: string, r: ReturnType<typeof run>) {
  if (r.status === 0) return;
  console.error(`\n=== File Manager harness failed under ${label} (exit ${r.status}) ===`);
  if (r.stdout) console.error(`--- stdout\n${r.stdout}`);
  if (r.stderr) console.error(`--- stderr\n${r.stderr}`);
}

describe('the File Manager shell harness', () => {
  it('passes under sh', () => {
    const r = run('sh', [script], 'sh');
    report('sh', r);
    expect(r.status, `${r.stdout}\n${r.stderr}`).toBe(0);
  });

  it('passes under BusyBox sh when BusyBox is installed', () => {
    const has = spawnSync('busybox', ['sh', '-c', 'exit 0']);
    if (has.status !== 0) return;
    const r = run('busybox', ['sh', script], 'busybox sh');
    report('busybox sh', r);
    expect(r.status, `${r.stdout}\n${r.stderr}`).toBe(0);
  });

  it('passes with BusyBox applets only, like Alpine', () => {
    const has = spawnSync('busybox', ['sh', '-c', 'exit 0']);
    if (has.status !== 0) return;
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bosun-bb-'));
    try {
      const installed = spawnSync('busybox', ['--install', '-s', dir]);
      if (installed.status !== 0) return;
      // `--install` links the applets but not busybox itself; the harness calls busybox by name with PATH=dir.
      const bb = spawnSync('busybox', ['sh', '-c', 'command -v busybox'], { encoding: 'utf8' }).stdout?.trim();
      if (bb) fs.symlinkSync(bb, path.join(dir, 'busybox'));
      const r = spawnSync('busybox', ['sh', script], {
        encoding: 'utf8',
        timeout: 180_000,
        env: { ...process.env, PATH: dir, NODE: process.execPath, SH: 'busybox sh' },
      });
      report('busybox applets only', r);
      expect(r.status, `${r.stdout}\n${r.stderr}`).toBe(0);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});
