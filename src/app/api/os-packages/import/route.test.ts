import { describe, it, expect, vi, beforeEach } from 'vitest';
import { NextRequest, NextResponse } from 'next/server';

const authResult = vi.hoisted(() => ({ value: null as unknown }));
const install = vi.hoisted(() => vi.fn());

vi.mock('@/lib/auth/middleware', () => ({
  requireUserOrFullKey: async () => authResult.value,
  clientIp: () => '127.0.0.1',
}));
vi.mock('@/lib/permissions/authorize', () => ({ requirePermission: async () => null }));
vi.mock('@/lib/audit/logger', () => ({
  logAudit: async () => undefined,
  AuditActions: { OS_PACKAGE_IMPORT: 'os_package.import' },
}));
vi.mock('@/lib/os/package-store', () => ({
  installOsPackage: install,
  getInstalledOsPackage: async () => null,
}));

import { POST } from './route';
import { writeZip } from '@/lib/widgets/zip';

const manifest = (extra: Record<string, unknown> = {}) => ({
  schema: 1, id: 'freebsd', name: 'FreeBSD', version: '2.0.0', requires: { api: 1 },
  family: 'posix', label: 'FreeBSD', icon: 'terminal',
  collector: { tiers: [{ name: 'fast', probes: ['stat'], periodMs: 0 }], probes: 'collect/probes.sh', normalizer: 'canonical' },
  terminal: { mode: 'login-shell', banner: '', clearLoginBanner: true },
  shellVerifyTimeoutMs: 15000,
  // Phase 3 made these sections part of every package.
  power: { shutdown: 'shutdown -p now', restart: 'shutdown -r now' },
  wol: { check: 'command -v wakeonlan >/dev/null 2>&1 && echo INSTALLED || echo MISSING',
    installPlans: [{ match: { default: true }, label: 'manual', command: null, canInstall: false, note: 'Install wakeonlan manually.' }] },
  detect: { script: 'detect.sh', format: 'key-value' },
  adminUser: 'root', adminHint: 'root', adminKeyNote: '', provisionNote: 'Over SSH.', transportNote: 'SSH.',
  ...extra,
});

const postZip = (zip: Buffer, query = '') => POST(new NextRequest(`http://localhost/api/os-packages/import${query}`, {
  method: 'POST', headers: { 'Content-Type': 'application/zip' }, body: new Uint8Array(zip),
}));

const validZip = (extra: Record<string, unknown> = {}, files: Record<string, string> = { 'probes/stat.sh': 'echo hi\n' }) =>
  writeZip({ 'os.json': JSON.stringify(manifest(extra)), ...files });

beforeEach(() => {
  authResult.value = { userId: 'u1', role: 'admin' };
  install.mockReset().mockResolvedValue({ id: 'freebsd', version: '2.0.0', previousVersion: null, protected: false });
});

describe('POST /api/os-packages/import review', () => {
  it('returns the files with a SHA-256 each, the scripts, and a review token', async () => {
    const res = await postZip(validZip(), '?review=1');
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.data.id).toBe('freebsd');
    expect(body.data.version).toBe('2.0.0');
    expect(body.data.files).toEqual([{ name: 'probes/stat.sh', size: 8, sha256: expect.stringMatching(/^[0-9a-f]{64}$/) }]);
    expect(body.data.scripts[0]).toMatchObject({ name: 'probes/stat.sh', reason: 'Script file' });
    expect(typeof body.data.token).toBe('string');
    expect(install).not.toHaveBeenCalled();
  });

  it('warns that an import may only use the canonical normalizer', async () => {
    const res = await postZip(validZip({ collector: { normalizer: 'linux-proc', probes: 'collect/probes.sh', tiers: [{ name: 'fast', probes: [], periodMs: 0 }] } }), '?review=1');
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.data.warnings.join(' ')).toContain('canonical');
  });

  it('accepts os.json inside one top-level folder', async () => {
    const zip = writeZip({ 'freebsd/os.json': JSON.stringify(manifest()), 'freebsd/probes/stat.sh': 'echo hi\n' });
    const res = await postZip(zip, '?review=1');
    expect(res.status).toBe(200);
    expect((await res.json()).data.files.map((f: { name: string }) => f.name)).toEqual(['probes/stat.sh']);
  });
});

describe('POST /api/os-packages/import confirm', () => {
  it('installs the reviewed bytes when the token matches', async () => {
    const zip = validZip();
    const review = await (await postZip(zip, '?review=1')).json();
    const res = await postZip(zip, `?token=${encodeURIComponent(review.data.token)}`);
    expect(res.status).toBe(201);
    expect(install).toHaveBeenCalledTimes(1);
    expect(install.mock.calls[0][0]).toMatchObject({ source: 'upload', userId: 'u1' });
  });

  it('refuses a confirm without a token', async () => {
    const res = await postZip(validZip());
    expect(res.status).toBe(422);
    expect((await res.json()).error.code).toBe('REVIEW_REQUIRED');
    expect(install).not.toHaveBeenCalled();
  });

  it('refuses a different zip from the one reviewed', async () => {
    const review = await (await postZip(validZip(), '?review=1')).json();
    const res = await postZip(validZip({ version: '2.0.1' }), `?token=${encodeURIComponent(review.data.token)}`);
    expect(res.status).toBe(409);
    expect((await res.json()).error.code).toBe('REVIEW_MISMATCH');
    expect(install).not.toHaveBeenCalled();
  });
});

describe('POST /api/os-packages/import validation', () => {
  it('rejects a body that is not a zip', async () => {
    const res = await postZip(Buffer.from('not a zip'));
    expect(res.status).toBe(422);
    expect((await res.json()).error.code).toBe('INVALID_ZIP');
  });

  it('rejects a zip without os.json', async () => {
    const res = await postZip(writeZip({ 'readme.txt': 'hi' }), '?review=1');
    expect(res.status).toBe(422);
    expect((await res.json()).error.code).toBe('NO_MANIFEST');
  });

  it('rejects a path that escapes the package', async () => {
    const zip = writeZip({ 'os.json': JSON.stringify(manifest()), '../evil.sh': 'x' });
    const res = await postZip(zip, '?review=1');
    expect(res.status).toBe(422);
  });

  it('rejects too many files', async () => {
    const files: Record<string, string> = {};
    for (let i = 0; i < 101; i++) files[`probes/p${i}.sh`] = 'x';
    const res = await postZip(writeZip({ 'os.json': JSON.stringify(manifest()), ...files }), '?review=1');
    expect(res.status).toBe(422);
    expect((await res.json()).error.code).toBe('INVALID_FILES');
  });

  it('rejects a package that names a normalizer an import may not use', async () => {
    const zip = validZip({ collector: { normalizer: 'linux-proc', probes: 'collect/probes.sh', tiers: [{ name: 'fast', probes: [], periodMs: 0 }] } });
    const review = await (await postZip(zip, '?review=1')).json();
    const res = await postZip(zip, `?token=${encodeURIComponent(review.data.token)}`);
    expect(res.status).toBe(422);
    expect((await res.json()).error.code).toBe('INVALID_MANIFEST');
    expect(install).not.toHaveBeenCalled();
  });

  it('refuses a non-admin', async () => {
    authResult.value = NextResponse.json({ error: { message: 'Forbidden', code: 'FORBIDDEN' } }, { status: 403 });
    const res = await postZip(validZip(), '?review=1');
    expect(res.status).toBe(403);
  });
});
