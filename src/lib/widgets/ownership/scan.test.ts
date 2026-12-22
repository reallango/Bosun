import { describe, expect, it } from 'vitest';
import { runScan } from './scan';

const scanner = {
  type: 'docker',
  script: { as: 'service', params: {}, timeoutSec: 60, texts: { linux: '#!/bin/sh\n' } },
  intervalMs: 300000,
  timeoutMs: 60000,
};
const execWith = (stdout: string) => async () => ({ stdout, stderr: '', exitCode: 0, timedOut: false });
const objects = {
  objects: [{
    kind: 'container', docker_id: 'c1', name: 'web', image: 'nginx:1', privileged: false, risky: false,
    label_id: 'a'.repeat(32), owner: 'user:1', instance: 'inst1', stack: '', image_labels: false, tampered: false,
  }],
};

describe('the ownership scan collector', () => {
  it('reads the single JSON document own_scan.sh prints', async () => {
    const r = await runScan(scanner, 'linux', execWith(JSON.stringify(objects)));
    expect(r).toMatchObject({ ok: true, objects: objects.objects });
  });

  it('rejects progress lines before the JSON, as the old script printed them', async () => {
    const r = await runScan(scanner, 'linux', execWith(`[step] Reading containers\n${JSON.stringify(objects)}`));
    expect(r.ok).toBe(false);
    expect(r.error).toMatch(/valid JSON/);
  });
});
