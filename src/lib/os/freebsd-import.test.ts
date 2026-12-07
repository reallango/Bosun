/**
 * Proof that a new OS is a package: the FreeBSD example is validated as an upload, installed through the real
 * import route with a fake store, loaded as an effective package, and its adapter is exercised end to end. The
 * poller's unknown-platform handling is checked against the same effective package set.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { NextRequest, NextResponse } from 'next/server';
import { createRequire } from 'module';
import { readOsExample, osExampleZip } from './os-example';
import { selectWolInstallPlan } from '@/lib/network/host-wol';

const auth = vi.hoisted(() => ({ value: null as unknown }));
const store = vi.hoisted(() => ({
  install: vi.fn(),
  installed: null as Record<string, unknown> | null,
}));

vi.mock('@/lib/auth/middleware', () => ({
  requireUserOrFullKey: async () => auth.value,
  clientIp: () => '127.0.0.1',
}));
vi.mock('@/lib/permissions/authorize', () => ({ requirePermission: async () => null }));
vi.mock('@/lib/audit/logger', () => ({
  logAudit: async () => undefined,
  AuditActions: { OS_PACKAGE_IMPORT: 'os_package.import' },
}));
vi.mock('@/lib/os/package-store', () => ({
  installOsPackage: store.install,
  getInstalledOsPackage: async () => store.installed,
}));

import { POST } from '@/app/api/os-packages/import/route';

const require = createRequire(import.meta.url);
const loader = require('./loader') as typeof import('./loader');
const registry = require('./registry') as typeof import('./registry');
const poller = require('../../../poller') as {
  unknownPlatformError(platform: string): string | null;
  unknownPlatformStatement(id: string, platform: string): { sql: string; params: unknown[] };
  HostAgent: new (row: Record<string, unknown>) => {
    platform: string;
    lastError: string | null;
    nextDue: number;
    poll(opts?: { forceAll?: boolean }): Promise<void>;
    close(): void;
  };
};

// Imported as a third-party package under another id: FreeBSD itself is in the image now.
const example = readOsExample('freebsd', { id: 'openbsd', name: 'OpenBSD' });

function freebsdRow(manifest: Record<string, unknown> = example.manifest, files: Record<string, string> = example.files) {
  return {
    id: 'openbsd', version: String(manifest.version), source: 'upload',
    manifest: JSON.stringify(manifest), files: JSON.stringify(files), protected: 0,
  };
}

function postZip(zip: Buffer, query = '') {
  return POST(new NextRequest(`http://localhost/api/os-packages/import${query}`, {
    method: 'POST', headers: { 'Content-Type': 'application/zip' }, body: new Uint8Array(zip),
  }));
}

beforeEach(() => {
  auth.value = { userId: 'u1', role: 'admin' };
  store.installed = null;
  store.install.mockReset().mockResolvedValue({ id: 'openbsd', version: '1.3.2', previousVersion: null, protected: false });
  loader.clearInstalledSource();
});

afterEach(() => {
  loader.clearInstalledSource();
});

describe('FreeBSD package import and adapter', () => {
  it('validates the upload, shows the review, installs it, and builds a working adapter', async () => {
    const zip = osExampleZip('freebsd', { id: 'openbsd', name: 'OpenBSD' });

    const reviewResponse = await postZip(zip, '?review=1');
    expect(reviewResponse.status).toBe(200);
    const review = (await reviewResponse.json()).data;
    expect(review).toMatchObject({ id: 'openbsd', name: 'OpenBSD', version: '1.3.2', family: 'posix', requiresApi: 3 });
    expect(review.files.length).toBeGreaterThan(10);
    for (const file of review.files) expect(file.sha256).toMatch(/^[0-9a-f]{64}$/);
    expect(review.scripts.map((s: { name: string }) => s.name)).toEqual(expect.arrayContaining([
      'detect.sh', 'collect/probes.sh', 'provision/shell-account.sh',
    ]));
    expect(review.warnings.join(' ')).toContain('canonical');
    expect(typeof review.token).toBe('string');
    expect(store.install).not.toHaveBeenCalled();

    const confirmResponse = await postZip(zip, `?token=${encodeURIComponent(review.token)}`);
    expect(confirmResponse.status).toBe(201);
    expect(store.install).toHaveBeenCalledTimes(1);
    const installed = store.install.mock.calls[0][0] as { source: string; manifest: Record<string, unknown>; files: Record<string, string> };
    expect(installed.source).toBe('upload');
    expect(installed.manifest.id).toBe('openbsd');
    expect(installed.files['collect/probes.sh']).toContain('@@BOSUN');
    expect(installed.files['provision/shell-account.sh']).toContain('BOSUN_SHELL_OK');

    // What the route installed becomes the effective package (the same row the loader reads from os_packages).
    loader.setInstalledSource([freebsdRow(installed.manifest, installed.files)]);
    const pkg = loader.loadOsPackages().find(p => p.id === 'openbsd')!;
    expect(pkg.source).toBe('db');
    expect(pkg.installed).toBe(true);
    expect(pkg.fallbackReason).toBeNull();

    const adapter = registry.getAdapter('openbsd');
    expect(adapter.family).toBe('posix');
    expect(adapter.windows).toBe(false);
    expect(adapter.manifest.name).toBe('OpenBSD');
    expect(adapter.manifest.terminal).toMatchObject({ mode: 'login-shell', clearLoginBanner: true });
    expect(adapter.terminal).toMatchObject({ mode: 'login-shell', clearLoginBanner: true, command: null });
    expect(adapter.terminal.banner).toContain('Connected to server');
    expect(adapter.collector.normalizer).toBe('canonical');
    expect(adapter.collector.legacy).toBeNull();
    expect(adapter.collector.tiers.map(t => t.name)).toEqual(['fast', 'medium', 'slow']);

    // POSIX transport: the command verbatim, the script on stdin.
    expect(adapter.execInvocation('echo hi')).toEqual({ command: 'echo hi', stdin: undefined });
    expect(adapter.quote("a'b")).toBe("'a'\\''b'");
    const invocation = adapter.collector.buildInvocation(['stat', 'mem']);
    expect(invocation.command).toContain('sh -s stat mem');
    expect(invocation.stdin).toContain('@@BOSUN %s');
    expect(invocation.stdin).toContain('kern.cp_time');

    // Power and Wake-on-LAN come straight from the package.
    expect(adapter.powerCommand('shutdown')).toContain('shutdown -p now');
    expect(adapter.powerCommand('shutdown')).toContain('BOSUN_SCHEDULED');
    expect(adapter.powerCommand('restart')).toContain('shutdown -r now');
    expect(adapter.manifest.power.noSudoMarker).toBe('BOSUN_NOSUDO');
    expect(selectWolInstallPlan(adapter.manifest.wol, 'freebsd')).toMatchObject({
      supported: true, command: 'pkg install -y wakeonlan',
    });
    const manual = selectWolInstallPlan(adapter.manifest.wol, 'linux');
    expect(manual.supported).toBe(false);
    expect(manual.command).toBeNull();
    expect(manual.note).toContain('pkg install');

    // The shell verifier is the POSIX one (same verdict format as Linux).
    expect(adapter.shellVerify.timeoutMs).toBe(15000);
    expect(adapter.shellVerify.parse('WHOAMI bosun-user\nUID 1001\nGROUPS bosun-user\nSUDO_NO\nDOCKER_SOCKET_NO\n', 'bosun-user'))
      .toEqual({ ok: true, problems: [] });
  });

  it('refuses a non-admin and a confirm without a review token', async () => {
    auth.value = NextResponse.json({ error: { message: 'Forbidden', code: 'FORBIDDEN' } }, { status: 403 });
    expect((await postZip(osExampleZip('freebsd', { id: 'openbsd', name: 'OpenBSD' }), '?review=1')).status).toBe(403);

    auth.value = { userId: 'u1', role: 'admin' };
    const response = await postZip(osExampleZip('freebsd', { id: 'openbsd', name: 'OpenBSD' }));
    expect(response.status).toBe(422);
    expect((await response.json()).error.code).toBe('REVIEW_REQUIRED');
    expect(store.install).not.toHaveBeenCalled();
  });
});

describe('a server on a removed third-party platform heals when it is imported again', () => {
  it('reports Unknown platform while removed and clears it after the import', async () => {
    const row = freebsdRow();
    loader.setInstalledSource([row]);
    expect(registry.findAdapter('openbsd')).not.toBeNull();
    expect(poller.unknownPlatformError('openbsd')).toBeNull();

    // force-remove: the loader no longer has the id.
    loader.clearInstalledSource();
    expect(registry.findAdapter('openbsd')).toBeNull();
    const message = 'Unknown platform "openbsd": install its OS package';
    expect(poller.unknownPlatformError('openbsd')).toBe(message);
    expect(poller.unknownPlatformStatement('s1', 'openbsd')).toEqual({
      sql: 'UPDATE servers SET is_online = 0, last_error = ? WHERE id = ?', params: [message, 's1'],
    });

    const agent = new poller.HostAgent({ id: 's1', name: 'bsd', hostname: 'bsd.test', platform: 'openbsd' });
    expect(agent.platform).toBe('openbsd');
    await agent.poll();
    expect(agent.lastError).toBe(message);
    agent.close();

    // Importing the package again is what the poller's next server reload sees.
    loader.setInstalledSource([row]);
    expect(poller.unknownPlatformError('openbsd')).toBeNull();
    expect(registry.findAdapter('openbsd')!.manifest.name).toBe('OpenBSD');
  });
});
