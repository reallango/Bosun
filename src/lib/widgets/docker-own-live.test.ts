import { describe, it, expect } from 'vitest';
import { spawnSync } from 'child_process';
import path from 'path';

// Opt-in: CI has no Docker daemon, so this is skipped unless BOSUN_OWN_LIVE_TEST=1 is set on a host with one.
const enabled = process.env.BOSUN_OWN_LIVE_TEST === '1';

describe.skipIf(!enabled)('docker.own against a real Docker daemon', () => {
  it('runs the live script', () => {
    const script = path.resolve('widgets/docker/scripts/tests/own-live.sh');
    const r = spawnSync('sh', [script], { encoding: 'utf8', env: { ...process.env, BOSUN_OWN_LIVE_TEST: '1' }, timeout: 120_000 });
    expect(r.status, `${r.stdout}\n${r.stderr}`).toBe(0);
  }, 130_000);
});
