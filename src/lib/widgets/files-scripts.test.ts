import { describe, expect, it } from 'vitest';
import path from 'path';
import { spawnSync } from 'child_process';

const script = path.join(process.cwd(), 'test/widgets/files/run.sh');

describe('the File Manager shell harness', () => {
  it('passes under sh', () => {
    const r = spawnSync('sh', [script], { encoding: 'utf8', timeout: 120_000 });
    expect(r.status, `${r.stdout}\n${r.stderr}`).toBe(0);
  });

  it('passes under BusyBox sh when BusyBox is installed', () => {
    const has = spawnSync('busybox', ['sh', '-c', 'exit 0']);
    if (has.status !== 0) return;
    const r = spawnSync('busybox', ['sh', script], { encoding: 'utf8', timeout: 120_000 });
    expect(r.status, `${r.stdout}\n${r.stderr}`).toBe(0);
  });
});
