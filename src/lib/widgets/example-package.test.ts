import { describe, it, expect } from 'vitest';
import fs from 'fs';
import path from 'path';
import { spawnSync } from 'child_process';
import crypto from 'crypto';
import { validateManifest, validateFiles, validateScriptFiles } from './package-manifest';
import { reviewPackage } from './runtime/review';
import { reservedPackageNames } from './system-packages';
import { buildScriptInvocation, buildStreamInvocation } from './runtime/script-run';

// The worked example of docs/create-your-own-widget.md. It is not shipped (not in widgets/bundled.json); it stays here as a
// fixture so the guide cannot drift from what Bosun accepts, and as proof that a package needs nothing from Bosun's own code.
const dir = path.join(process.cwd(), 'docs', 'examples', 'hello_host');
const hasSh = process.platform !== 'win32' && spawnSync('sh', ['-c', 'exit 0']).status === 0;

const load = () => {
  const raw = JSON.parse(fs.readFileSync(path.join(dir, 'manifest.json'), 'utf8'));
  const { types, ids } = reservedPackageNames();
  const r = validateManifest(raw, { reservedTypes: types, reservedIds: ids });
  if (!r.ok) throw new Error(r.error);
  const files: Record<string, string> = {};
  for (const f of ['scripts/hello.sh', 'scripts/hello.ps1']) files[f] = fs.readFileSync(path.join(dir, f), 'utf8');
  return { manifest: r.value, files };
};

describe('the Hello Host example package', () => {
  it('is a valid package with every script it names', () => {
    const { manifest, files } = load();
    expect(manifest.id).toBe('hello_host');
    expect(validateFiles(files).ok).toBe(true);
    const ok = validateScriptFiles(manifest, files);
    if (!ok.ok) throw new Error(ok.error);
    expect(reviewPackage(manifest, files).commandCount).toBeGreaterThan(0);
  });

  it('is not installed by default', () => {
    const bundled: string[] = JSON.parse(fs.readFileSync(path.join(process.cwd(), 'widgets', 'bundled.json'), 'utf8'));
    expect(JSON.stringify(bundled)).not.toContain('hello_host');
  });

  it.skipIf(!hasSh)('its Linux script prints the JSON the view reads', () => {
    const { files } = load();
    const inv = buildScriptInvocation('linux', files['scripts/hello.sh'], { greeting: 'Hi there' });
    const r = spawnSync('sh', ['-c', inv.command], { input: inv.stdin, encoding: 'utf8' });
    const out = JSON.parse(r.stdout.trim().split('\n').pop() as string);
    expect(out.message).toMatch(/^Hi there, /);
    expect(typeof out.uptime).toBe('string');
  });
});

// The stream transport example: a download of deterministic bytes and an upload that is hashed and discarded.
const streamDir = path.join(process.cwd(), 'docs', 'examples', 'stream_probe');
const streamScriptFiles = [
  'scripts/info.sh', 'scripts/info.ps1', 'scripts/probe_down.sh', 'scripts/probe_down.ps1', 'scripts/probe_up.sh', 'scripts/probe_up.ps1',
];
const loadStreamProbe = () => {
  const raw = JSON.parse(fs.readFileSync(path.join(streamDir, 'manifest.json'), 'utf8'));
  const { types, ids } = reservedPackageNames();
  const r = validateManifest(raw, { reservedTypes: types, reservedIds: ids });
  if (!r.ok) throw new Error(r.error);
  const files: Record<string, string> = {};
  for (const f of streamScriptFiles) files[f] = fs.readFileSync(path.join(streamDir, f), 'utf8');
  return { manifest: r.value, files };
};

describe('the Stream Probe example package', () => {
  it('is a valid package with every script it names', () => {
    const { manifest, files } = loadStreamProbe();
    expect(manifest.id).toBe('stream_probe');
    expect(manifest.requires?.api).toBe(33);
    expect(validateFiles(files).ok).toBe(true);
    const ok = validateScriptFiles(manifest, files);
    if (!ok.ok) throw new Error(ok.error);
    expect(reviewPackage(manifest, files).commandCount).toBeGreaterThan(0);
  });

  it('is not installed by default', () => {
    const bundled: string[] = JSON.parse(fs.readFileSync(path.join(process.cwd(), 'widgets', 'bundled.json'), 'utf8'));
    expect(JSON.stringify(bundled)).not.toContain('stream_probe');
  });

  it.skipIf(!hasSh)('probe_down.sh writes the header and exactly N deterministic bytes', () => {
    const { files } = loadStreamProbe();
    const size = 1000;
    const inv = buildStreamInvocation('linux', files['scripts/probe_down.sh'], { size: String(size) }, { jobId: '00000000-0000-4000-8000-000000000003' });
    const r = spawnSync('sh', ['-c', inv.command], { input: '', maxBuffer: 16 * 1024 * 1024 });
    expect(r.status).toBe(0);
    const nl = r.stdout.indexOf(0x0a);
    expect(JSON.parse(r.stdout.subarray(0, nl).toString('utf8'))).toEqual({ name: 'probe.bin', type: 'application/octet-stream', size });
    const body = r.stdout.subarray(nl + 1);
    expect(body.length).toBe(size);
    for (let i = 0; i < size; i++) expect(body[i]).toBe(i % 251);
  });

  it.skipIf(!hasSh || spawnSync('sh', ['-c', 'command -v perl'], { encoding: 'utf8' }).status !== 0)('probe_up.sh hashes the body and refuses a short one', () => {
    const { files } = loadStreamProbe();
    const body = Buffer.from('stream-probe-body\n');
    const jobId = '00000000-0000-4000-8000-000000000004';
    const okInv = buildStreamInvocation('linux', files['scripts/probe_up.sh'], {}, { jobId, declaredSize: body.length });
    const ok = spawnSync('sh', ['-c', okInv.command], { input: body, encoding: 'utf8' });
    expect(ok.status).toBe(0);
    expect(JSON.parse(ok.stdout.trim())).toEqual({
      ok: true, bytes: body.length, sha256: crypto.createHash('sha256').update(body).digest('hex'),
    });

    const shortInv = buildStreamInvocation('linux', files['scripts/probe_up.sh'], {}, { jobId, declaredSize: body.length + 1 });
    const short = spawnSync('sh', ['-c', shortInv.command], { input: body, encoding: 'utf8' });
    expect(short.status).toBe(3);
    expect(JSON.parse(short.stdout.trim())).toEqual({ error: `short upload: got ${body.length} of ${body.length + 1} bytes` });
  });
});
