/**
 * Package-mode provisioning must produce the same commands, retries, delays and messages as the legacy route.
 * The fake host replies by script content, so both implementations see one realistic host.
 */
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { NextRequest } from 'next/server';
import { UTF8_OUTPUT } from '@/lib/collect/windows';

type Call = {
  kind: 'exec' | 'execWithKey' | 'query' | 'execute';
  text?: string;
  timeoutMs?: number;
  sql?: string;
  /** The login a key-based command used (Unraid logs in as root). */
  user?: string;
};

interface HostOptions {
  shellFailures?: number;
  shellVerify?: 'ok' | 'admin';
  prune?: 'ok' | 'fail' | 'restore';
  windowsDropped?: boolean;
  passwordAuth?: 'ok' | 'fail';
  adminLogin?: 'ok' | 'fail';
}

const h = vi.hoisted(() => ({
  calls: [] as Call[],
  servers: [] as Record<string, unknown>[],
  sshKeys: [] as Record<string, unknown>[],
  mode: 'legacy' as 'legacy' | 'package',
  options: {} as HostOptions,
  shellAttempts: 0,
}));

function flatten(command: unknown): string {
  if (typeof command === 'string') return command;
  const object = command as { command?: string; stdin?: string };
  // asRootCommand puts the script (base64) in the command and the sudo password on stdin.
  const encoded = (object.command || '').match(/base64 -d/);
  if (encoded) {
    const base64 = (object.command || '').match(/'([A-Za-z0-9+/=]+)'/);
    if (base64) {
      try { return Buffer.from(base64[1], 'base64').toString('utf8'); } catch { /* fall through */ }
    }
  }
  // execScript puts the script on stdin after the UTF-8 preamble.
  if (object.stdin && object.stdin.startsWith(UTF8_OUTPUT)) return object.stdin.slice(UTF8_OUTPUT.length);
  return object.stdin || object.command || '';
}

vi.mock('@/lib/auth/middleware', () => ({
  requireAuth: async () => ({ userId: 'u1', username: 'admin', role: 'admin' }),
  requireRole: () => null,
}));
vi.mock('@/lib/secrets', () => ({ getMasterKey: () => 'x'.repeat(32) }));
vi.mock('@/lib/crypto/keys', () => ({ encrypt: (value: string) => `enc:${value}` }));
vi.mock('@/lib/ssh/keygen', () => ({
  generateSSHKeyPair: (name: string) => ({ privateKey: 'PRIVATE-NEW', publicKey: `ssh-ed25519 AAAANEWKEYBODY0123456789 ${name}`, fingerprint: 'SHA256:new' }),
}));
vi.mock('@/lib/ssh/admin-exec', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/ssh/admin-exec')>();
  return {
    ...actual,
    pinnedHostKey: async () => undefined,
    sshExec: async (_config: unknown, command: unknown, opts?: { timeoutMs?: number }) => {
      const text = flatten(command);
      h.calls.push({ kind: 'exec', text, timeoutMs: opts?.timeoutMs });
      if (text.includes('BOSUN_ADMIN_ROOT')) {
        return h.options.adminLogin === 'fail'
          ? { stdout: '', stderr: 'this login is uid 1000, not 0', exitCode: 1 }
          : { stdout: 'BOSUN_ADMIN_ROOT\n', stderr: '', exitCode: 0 };
      }
      if (text.includes('BOSUN_SHELL_OK')) {
        if (h.options.windowsDropped && text.includes('Bosun non-admin shell account')) {
          return { stdout: 'BOSUN_SHELL_OK\nBOSUN_SSHD_RESTRICTED\n', stderr: 'connection lost', exitCode: -1, connectionLost: true };
        }
        return { stdout: 'BOSUN_SHELL_OK\nBOSUN_SSHD_RESTRICTED\n', stderr: '', exitCode: 0 };
      }
      if (text.includes('KEEP=')) return { stdout: 'BOSUN_REMOVED=1\n', stderr: '', exitCode: 0 };
      if (text.includes('BOSUN_REMOVED=$removed') || text.includes('BOSUN_LOOKALIKE')) {
        if (h.options.prune === 'fail') return { stdout: '', stderr: 'prune exploded', exitCode: 1 };
        if (h.options.prune === 'restore') return { stdout: 'BOSUN_RESTORED\n', stderr: '', exitCode: 0 };
        return { stdout: 'BOSUN_REMOVED=1\nBOSUN_LOOKALIKE=0\nBOSUN_CAND AAAAB3NzaC1yc2EAAAADAQABAAABgOther host.test-other\n', stderr: '', exitCode: 0 };
      }
      if (text.includes('$acct =')) return { stdout: 'CREATED\nREADY\n', stderr: '', exitCode: 0 };
      if (text.includes('SetAccessRuleProtection')) return { stdout: 'OK\n', stderr: '', exitCode: 0 };
      if (text.includes('PasswordAuthentication')) {
        return h.options.passwordAuth === 'fail' ? { stdout: '', stderr: '', exitCode: 0 } : { stdout: 'OK\n', stderr: '', exitCode: 0 };
      }
      if (text.includes('$drop = @(')) return { stdout: 'BOSUN_REMOVED=1\n', stderr: '', exitCode: 0 };
      if (text.includes('getent group sudo')) return { stdout: 'sudo\n', stderr: '', exitCode: 0 };
      if (text.includes('id bosun-svc')) return { stdout: 'MISSING\n', stderr: '', exitCode: 0 };
      return { stdout: '', stderr: '', exitCode: 0 };
    },
    sshExecWithKey: async (target: unknown, command: unknown, _pin: unknown, opts?: { timeoutMs?: number }) => {
      const text = flatten(command);
      h.calls.push({ kind: 'execWithKey', text, timeoutMs: opts?.timeoutMs, user: (target as { username?: string })?.username });
      if (text.includes('WHOAMI')) {
        h.shellAttempts++;
        if (h.shellAttempts <= (h.options.shellFailures || 0)) throw new Error('login not ready');
        if (h.options.shellVerify === 'admin') {
          if (text.includes('$id = [System.Security.Principal.WindowsIdentity]')) {
            return { stdout: 'WHOAMI HOST\\bosun-user\nADMIN True\nGROUPS HOST\\Administrators\nHIGH False\nWRITE_WINDIR NO\nREAD_ADMIN_KEYS NO\n', stderr: '', exitCode: 0 };
          }
          return { stdout: 'WHOAMI bosun-user\nUID 1001\nGROUPS bosun-user sudo\nSUDO_OK\nDOCKER_SOCKET_NO\n', stderr: '', exitCode: 0 };
        }
        if (text.includes('$id = [System.Security.Principal.WindowsIdentity]')) {
          return { stdout: 'WHOAMI HOST\\bosun-user\nADMIN False\nGROUPS HOST\\Users\nHIGH False\nWRITE_WINDIR NO\nREAD_ADMIN_KEYS NO\n', stderr: '', exitCode: 0 };
        }
        return { stdout: 'WHOAMI bosun-user\nUID 1001\nGROUPS bosun-user\nSUDO_NO\nDOCKER_SOCKET_NO\n', stderr: '', exitCode: 0 };
      }
      return { stdout: 'connected\n', stderr: '', exitCode: 0 };
    },
  };
});

vi.mock('@/lib/db/rqlite-client', () => ({
  rowsToObjects: () => [],
  rqlite: {
    query: async (sql: string, params: unknown[] = []) => {
      h.calls.push({ kind: 'query', sql });
      if (sql.includes('app_config')) return { values: [[h.mode]] };
      if (sql.includes('SELECT public_key FROM ssh_keys WHERE id = ?')) {
        const key = h.sshKeys.find(item => item.id === params[0] && item.name === params[1]);
        return { values: key ? [[key.public_key]] : [] };
      }
      if (sql.includes('k.public_key')) {
        const ids = new Set(h.servers.map(row => row.ssh_key_id));
        return { values: h.sshKeys.filter(key => ids.has(key.id)).map(key => [key.public_key]) };
      }
      if (sql.includes('k.name')) {
        const row = h.servers.find(item => item.id === params[0]);
        if (!row) return { values: [] };
        const key = h.sshKeys.find(item => item.id === row.ssh_key_id);
        return { values: [[row.hostname, row.ssh_port, row.platform, row.ssh_user, row.shell_user, key?.name ?? null]] };
      }
      if (sql.includes('SELECT id, name, ssh_key_id, shell_key_id')) {
        const row = h.servers.find(item => item.id === params[0]);
        return { values: row ? [[row.id, row.name, row.ssh_key_id, row.shell_key_id]] : [] };
      }
      return { values: [] };
    },
    execute: async (sql: string, params: unknown[] = []) => {
      h.calls.push({ kind: 'execute', sql });
      if (sql.startsWith('INSERT INTO ssh_keys')) {
        h.sshKeys.push({ id: params[0], name: params[1], public_key: params[3] });
      } else if (sql.startsWith('UPDATE servers SET ssh_key_id')) {
        const row = h.servers.find(item => item.id === params[3]);
        if (row) { row.ssh_key_id = params[0]; row.ssh_user = params[1]; }
      } else if (sql.startsWith('UPDATE servers SET shell_user')) {
        const row = h.servers.find(item => item.id === params[2]);
        if (row) { row.shell_user = params[0]; row.shell_key_id = params[1]; }
      } else if (sql.startsWith('DELETE FROM ssh_keys')) {
        const id = params[0] as string;
        if (!h.servers.some(row => row.ssh_key_id === id || row.shell_key_id === id)) {
          h.sshKeys = h.sshKeys.filter(key => key.id !== id);
        }
      }
      return {};
    },
  },
}));

import { POST } from '@/app/api/servers/provision/route';
import { POST as keysPOST } from '@/app/api/servers/provision/keys/route';
import { fingerprintOfBody } from '@/lib/ssh/key-cleanup';

const provision = (requestBody: Record<string, unknown>) => POST(new NextRequest('https://bosun.test/api/servers/provision', {
  method: 'POST',
  body: JSON.stringify(requestBody),
}));

const cleanKeys = (requestBody: Record<string, unknown>) => keysPOST(new NextRequest('https://bosun.test/api/servers/provision/keys', {
  method: 'POST',
  body: JSON.stringify(requestBody),
}));

const resetHost = (serviceUser = 'bosun-svc', platform = 'linux') => {
  h.calls = [];
  h.shellAttempts = 0;
  h.options = {};
  h.servers = [{
    id: 'srv1', name: 'host1', hostname: 'host1.test', ssh_port: 22, platform,
    ssh_user: serviceUser, shell_user: null, ssh_key_id: 'oldkey', shell_key_id: null, host_key_fingerprint: null,
  }];
  h.sshKeys = [{ id: 'oldkey', name: `host1.test-${serviceUser}`, public_key: `ssh-ed25519 AAAADLDKEYBODY0123456789 host1.test-${serviceUser}` }];
};

const body = (extra: Record<string, unknown> = {}) => ({
  server_id: 'srv1',
  admin_username: 'root',
  admin_password: 'secret',
  platform: 'linux',
  ...extra,
});

const windowsBody = (extra: Record<string, unknown> = {}) => body({
  platform: 'windows', admin_username: 'Administrator', ...extra,
});

interface Recorded {
  calls: Call[];
  data: Record<string, any>;
}

async function run(mode: 'legacy' | 'package', requestBody: Record<string, unknown>, options: HostOptions = {}): Promise<Recorded> {
  const platform = typeof requestBody.platform === 'string' ? requestBody.platform : 'linux';
  resetHost(platform === 'unraid' ? 'root' : 'bosun-svc', platform);
  h.mode = mode;
  h.options = options;
  const res = await provision(requestBody);
  const json = await res.json();
  return { calls: h.calls.map(call => ({ ...call })), data: json.data ?? json.error };
}

const keysBody = () => ({
  hostname: 'host1.test',
  port: 22,
  admin_username: 'root',
  admin_password: 'secret',
  platform: 'linux',
  service_account: 'bosun-svc',
  keep_key_id: 'oldkey',
  fingerprints: [fingerprintOfBody('AAAAB3NzaC1yc2EAAAADAQABAAABgOther')],
});

async function runKeys(mode: 'legacy' | 'package', requestBody: Record<string, unknown>): Promise<Recorded> {
  const platform = typeof requestBody.platform === 'string' ? requestBody.platform : 'linux';
  resetHost(platform === 'unraid' ? 'root' : 'bosun-svc', platform);
  h.mode = mode;
  const res = await cleanKeys(requestBody);
  const json = await res.json();
  return { calls: h.calls.map(call => ({ ...call })), data: json.data ?? json.error };
}

/**
 * Only the host commands: queries and writes differ by generated ids, the commands must not. A missing
 * timeout means sshExec's 120 s default, which is what the package's 120000 ms step says explicitly.
 */
const comparableCalls = (calls: Call[]) => calls
  .filter(call => call.kind === 'exec' || call.kind === 'execWithKey')
  .map(call => ({ ...call, timeoutMs: call.timeoutMs ?? (call.kind === 'exec' ? 120000 : undefined) }));

describe('package provisioning matches the legacy path', () => {
  beforeEach(() => { vi.useRealTimers(); });
  afterEach(() => { vi.useRealTimers(); });

  it('runs the same Linux commands, timeouts and messages', async () => {
    const legacy = await run('legacy', body({ create_shell_account: true }));
    const packaged = await run('package', body({ create_shell_account: true }));

    expect(comparableCalls(packaged.calls)).toEqual(comparableCalls(legacy.calls));
    expect(packaged.data.steps).toEqual(legacy.data.steps);
    expect(packaged.data.test_success).toBe(true);
    expect(packaged.data.keys_removed).toBe(legacy.data.keys_removed);
    expect(packaged.data.previous_keys_removed).toBe(legacy.data.previous_keys_removed);
    expect(packaged.data.shell_user).toBe('bosun-user');
    expect(packaged.data.leftover_keys).toEqual(legacy.data.leftover_keys);
  });

  it('runs the same Windows commands, timeouts and messages', async () => {
    const legacy = await run('legacy', windowsBody({ create_shell_account: true }));
    const packaged = await run('package', windowsBody({ create_shell_account: true }));

    expect(comparableCalls(packaged.calls)).toEqual(comparableCalls(legacy.calls));
    expect(packaged.data.steps).toEqual(legacy.data.steps);
    expect(packaged.data.test_success).toBe(true);
    expect(packaged.data.shell_user).toBe('bosun-user');
  });

  it('reports a Windows password-auth failure without adding a Warning prefix', async () => {
    const legacy = await run('legacy', windowsBody({ create_shell_account: false }), { passwordAuth: 'fail' });
    const packaged = await run('package', windowsBody({ create_shell_account: false }), { passwordAuth: 'fail' });

    expect(packaged.data.steps).toEqual(legacy.data.steps);
    expect(packaged.data.steps.join('\n')).toMatch(/^sshd password authentication not enabled: config unavailable$/m);
    expect(packaged.data.steps.join('\n')).not.toMatch(/Warning: sshd password authentication not enabled/);
  });

  it('runs the same key-cleanup commands and response', async () => {
    const legacy = await runKeys('legacy', keysBody());
    const packaged = await runKeys('package', keysBody());

    expect(comparableCalls(packaged.calls)).toEqual(comparableCalls(legacy.calls));
    expect(packaged.data).toEqual(legacy.data);
    expect(packaged.data.removed).toBe(1);
  });

  it('reports the same failed shell verification', async () => {
    const legacy = await run('legacy', body({ create_shell_account: true }), { shellVerify: 'admin' });
    const packaged = await run('package', body({ create_shell_account: true }), { shellVerify: 'admin' });

    expect(packaged.data.steps).toEqual(legacy.data.steps);
    expect(packaged.data.steps.join('\n')).toMatch(/was NOT enabled because/);
    expect(packaged.data.shell_user).toBeNull();
  });

  it('treats a dropped connection on the Windows last line as success', async () => {
    const legacy = await run('legacy', windowsBody({ create_shell_account: true }), { windowsDropped: true });
    const packaged = await run('package', windowsBody({ create_shell_account: true }), { windowsDropped: true });

    expect(packaged.data.steps).toEqual(legacy.data.steps);
    expect(packaged.data.steps.join('\n')).toMatch(/Created the non-admin shell account bosun-user/);
    expect(packaged.data.shell_user).toBe('bosun-user');
  });

  it('handles a failed Linux key prune the same way', async () => {
    const legacy = await run('legacy', body({ create_shell_account: false }), { prune: 'fail' });
    const packaged = await run('package', body({ create_shell_account: false }), { prune: 'fail' });

    expect(packaged.data.steps).toEqual(legacy.data.steps);
    expect(packaged.data.steps.join('\n')).toMatch(/Could not remove earlier Bosun keys \(prune exploded\)/);
    expect(packaged.data.test_success).toBe(true);
    expect(packaged.data.keys_removed).toBeNull();
  });

  it('handles a Windows prune that restored its backup the same way', async () => {
    const legacy = await run('legacy', windowsBody({ create_shell_account: false }), { prune: 'restore' });
    const packaged = await run('package', windowsBody({ create_shell_account: false }), { prune: 'restore' });

    expect(packaged.data.steps).toEqual(legacy.data.steps);
    expect(packaged.data.steps.join('\n')).toMatch(/restored from its backup/);
  });

  it('tries the same number of Linux shell logins when every attempt fails', async () => {
    vi.useFakeTimers();
    const legacyPending = run('legacy', body({ create_shell_account: true }), { shellFailures: 99 });
    await vi.advanceTimersByTimeAsync(10000);
    const legacy = await legacyPending;
    const legacyAttempts = h.shellAttempts;

    const packagedPending = run('package', body({ create_shell_account: true }), { shellFailures: 99 });
    await vi.advanceTimersByTimeAsync(10000);
    const packaged = await packagedPending;
    const packagedAttempts = h.shellAttempts;
    vi.useRealTimers();

    expect(legacyAttempts).toBe(6);
    expect(packagedAttempts).toBe(legacyAttempts);
    expect(packaged.data.steps).toEqual(legacy.data.steps);
  });

  it('tries the same number of Windows shell logins when every attempt fails', async () => {
    vi.useFakeTimers();
    const legacyPending = run('legacy', windowsBody({ create_shell_account: true }), { shellFailures: 99 });
    await vi.advanceTimersByTimeAsync(30000);
    const legacy = await legacyPending;
    const legacyAttempts = h.shellAttempts;

    const packagedPending = run('package', windowsBody({ create_shell_account: true }), { shellFailures: 99 });
    await vi.advanceTimersByTimeAsync(30000);
    const packaged = await packagedPending;
    const packagedAttempts = h.shellAttempts;
    vi.useRealTimers();

    expect(legacyAttempts).toBe(10);
    expect(packagedAttempts).toBe(legacyAttempts);
    expect(packaged.data.steps).toEqual(legacy.data.steps);
  });

  it('uses the same verify retry delay for Linux (fake timers)', async () => {
    vi.useFakeTimers();
    const timeoutSpy = vi.spyOn(global, 'setTimeout');
    const legacyPending = run('legacy', body({ create_shell_account: true }), { shellFailures: 1 });
    await vi.advanceTimersByTimeAsync(1500);
    const legacy = await legacyPending;
    const legacyDelays = timeoutSpy.mock.calls.map(call => call[1]);
    timeoutSpy.mockClear();

    const packagedPending = run('package', body({ create_shell_account: true }), { shellFailures: 1 });
    await vi.advanceTimersByTimeAsync(1500);
    const packaged = await packagedPending;
    const packagedDelays = timeoutSpy.mock.calls.map(call => call[1]);
    timeoutSpy.mockRestore();

    expect(packagedDelays).toEqual(legacyDelays);
    expect(packagedDelays).toContain(1500);
    expect(packaged.data.steps).toEqual(legacy.data.steps);
  });

  it('uses the same verify retry delay for Windows (fake timers)', async () => {
    vi.useFakeTimers();
    const timeoutSpy = vi.spyOn(global, 'setTimeout');
    const legacyPending = run('legacy', windowsBody({ create_shell_account: true }), { shellFailures: 1 });
    await vi.advanceTimersByTimeAsync(2500);
    const legacy = await legacyPending;
    const legacyDelays = timeoutSpy.mock.calls.map(call => call[1]);
    timeoutSpy.mockClear();

    const packagedPending = run('package', windowsBody({ create_shell_account: true }), { shellFailures: 1 });
    await vi.advanceTimersByTimeAsync(2500);
    const packaged = await packagedPending;
    const packagedDelays = timeoutSpy.mock.calls.map(call => call[1]);
    timeoutSpy.mockRestore();

    expect(packagedDelays).toEqual(legacyDelays);
    expect(packagedDelays).toContain(2500);
    expect(packaged.data.steps).toEqual(legacy.data.steps);
  });
});

/**
 * Unraid: the admin login is root and it IS the privileged account. The package says so with
 * `serviceAccount.adminAccount`, so the route must take the package path even while the stored mode is legacy, and
 * no separate service account may be created.
 */
describe('Unraid provisioning uses the admin login as the privileged account', () => {
  const unraidBody = (extra: Record<string, unknown> = {}) => ({
    server_id: 'srv1',
    admin_username: 'root',
    admin_password: 'secret',
    platform: 'unraid',
    ...extra,
  });

  it('runs the package sequence as root while the stored mode is legacy', async () => {
    const out = await run('legacy', unraidBody({ create_shell_account: true }));

    expect(out.data.error).toBeUndefined();
    expect(out.data.test_success).toBe(true);
    expect(out.data.service_account).toBe('root');
    expect(out.data.shell_user).toBe('bosun-user');
    expect(h.servers[0].ssh_user).toBe('root');
    expect(h.sshKeys.some(key => key.name === 'host1.test-root')).toBe(true);
    expect(h.sshKeys.some(key => key.name === 'host1.test-bosun-svc')).toBe(false);

    const steps: string[] = out.data.steps;
    expect(steps).toContain('Admin SSH connection OK');
    expect(steps).toContain('Using the administrator login root as the privileged account (Unraid has no separate service account)');
    expect(steps).toContain('Public key installed for root (it persists in /boot/config/ssh/root)');
    expect(steps).toContain('Key-based connection OK');
    expect(steps).toContain('Created the non-admin shell account bosun-user: no sudo, no Docker group, no password, key-only (verified by logging in as it)');
    expect(steps).toContain('Blocked port, agent, X11 and tunnel forwarding for bosun-user in sshd');
    expect(steps.join('\n')).not.toMatch(/bosun-svc|service account bosun-svc/i);
    // Order: admin login, key, key test, then the shell account.
    expect(steps.indexOf('Public key installed for root (it persists in /boot/config/ssh/root)'))
      .toBeLessThan(steps.indexOf('Key-based connection OK'));
    expect(steps.indexOf('Key-based connection OK'))
      .toBeLessThan(steps.indexOf('Created the non-admin shell account bosun-user: no sudo, no Docker group, no password, key-only (verified by logging in as it)'));

    const text = h.calls.map(call => call.text || '').join('\n');
    // The Unraid overrides ran, not the Linux files.
    expect(text).toContain('BOSUN_UNRAID_PERSISTED');
    expect(text).toContain('BOSUN_KEY_INSTALLED');
    expect(text).toContain('readlink -f "$d"');
    expect(text).not.toContain('BOSUN_SSHD_NOINCLUDE');
    expect(text).toContain('getent passwd');

    // The privileged login is root; only the shell verification uses the non-admin account.
    const logins = h.calls.filter(call => call.kind === 'execWithKey').map(call => call.user);
    expect(logins).toContain('root');
    expect(logins).toContain('bosun-user');
    expect(logins.filter(user => user !== 'root' && user !== 'bosun-user')).toEqual([]);
    const keyTest = h.calls.filter(call => call.kind === 'execWithKey' && call.user === 'root');
    expect(keyTest.length).toBeGreaterThan(0);
  });

  it('stops with ADMIN_ACCOUNT_NOT_ROOT when the admin login is not root', async () => {
    const out = await run('legacy', unraidBody({ create_shell_account: true }), { adminLogin: 'fail' });
    expect(out.data.code).toBe('ADMIN_ACCOUNT_NOT_ROOT');
    expect(out.data.message).toContain('is not root on this host');
    // The key this run generated is dropped; the host's earlier key row is untouched.
    expect(h.sshKeys).toHaveLength(1);
    expect(h.sshKeys[0].id).toBe('oldkey');
  });

  it('cleans up keys in root\'s authorized_keys in legacy mode', async () => {
    const out = await runKeys('legacy', {
      ...keysBody(),
      platform: 'unraid',
    });
    expect(out.data.error).toBeUndefined();
    expect(out.data.removed).toBe(1);
    const text = h.calls.map(call => call.text || '').join('\n');
    expect(text).toContain('getent passwd');
    expect(text).toContain('host1.test-root');
    expect(text).not.toContain('/home/root');
  });
});
