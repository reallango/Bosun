import { describe, expect, it } from 'vitest';
import { runScan, scannersFrom } from './scan';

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

describe('scanner config from widgets.config', () => {
  const row = (config: unknown) => [{
    type: 'docker_containers', config,
    spec: {
      scripts: {
        scan: { as: 'service', linux: 'scan.sh' },
        remove: { as: 'service', linux: 'remove.sh', params: { kind: { type: 'string' } } },
      },
      ownership: { scan: 'scan', remove: 'remove', intervalSec: 300 },
    },
    files: { 'scan.sh': '#!/bin/sh\n', 'remove.sh': '#!/bin/sh\n' },
  }];
  const configOf = (config: unknown) => scannersFrom(row(config))[0].config;

  it('accepts an object, JSON text and double-encoded JSON text', () => {
    const expected = { orphan_policy: 'remove', grace_hours: 0 };
    expect(configOf(expected)).toEqual(expected);
    expect(configOf(JSON.stringify(expected))).toEqual(expected);
    expect(configOf(JSON.stringify(JSON.stringify(expected)))).toEqual(expected);
  });

  it('accepts camelCase keys and string numbers as saved by a client', () => {
    expect(configOf(JSON.stringify({ orphanPolicy: 'remove', graceHours: '0' })))
      .toEqual({ orphanPolicy: 'remove', graceHours: '0' });
  });

  it('falls back to an empty object for an array or invalid JSON', () => {
    expect(configOf([1, 2])).toEqual({});
    expect(configOf('{')).toEqual({});
  });
});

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
