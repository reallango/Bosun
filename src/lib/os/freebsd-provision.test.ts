/**
 * The FreeBSD example's provisioning section: every script renders with the real renderer, hostile values are
 * rejected or quoted, and the package orchestrator drives the step contract against a fake `sshExec`.
 *
 * The fake host recognises the rendered FreeBSD commands, so the assertions are about the contract (order,
 * messages, retries) and not about a real `pw(8)` run. NOT verified on a real FreeBSD host.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { readOsExample } from './os-example';
import { renderScript } from './provision-render';

const h = vi.hoisted(() => ({
  calls: [] as { kind: string; text?: string; timeoutMs?: number }[],
  verifyGroups: 'ok' as 'ok' | 'admin',
  inserts: [] as unknown[],
}));

vi.mock('@/lib/auth/middleware', () => ({
  requireAuth: async () => ({ userId: 'u1', username: 'admin', role: 'admin' }),
  requireRole: () => null,
  clientIp: () => '127.0.0.1',
}));
vi.mock('@/lib/secrets/store', () => ({
  SecretError: class SecretError extends Error {},
  resolveSecretRef: async () => { throw new Error('resolveSecretRef must not be called for a plaintext password'); },
}));
vi.mock('@/lib/secrets', () => ({ getMasterKey: () => 'x'.repeat(32) }));
vi.mock('@/lib/crypto/keys', () => ({ encrypt: (value: string) => `enc:${value}` }));
vi.mock('@/lib/ssh/keygen', () => ({
  generateSSHKeyPair: (name: string) => ({
    privateKey: 'PRIVATE-SHELL',
    publicKey: `ssh-ed25519 AAAAB3NzaC1yc2EAAAADAQABAAABgShell ${name}`,
    fingerprint: 'SHA256:shell',
  }),
}));
vi.mock('@/lib/ssh/admin-exec', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/ssh/admin-exec')>();
  const flatten = (command: unknown): string => {
    if (typeof command === 'string') return command;
    const object = command as { command?: string; stdin?: string };
    // asRootCommand puts the script in a base64 argument and the sudo password on stdin.
    if (/base64 -d/.test(object.command || '')) {
      const encoded = (object.command || '').match(/'([A-Za-z0-9+/=]+)'/);
      if (encoded) {
        try { return Buffer.from(encoded[1], 'base64').toString('utf8'); } catch { /* fall through */ }
      }
    }
    return object.stdin || object.command || '';
  };
  const respond = (text: string) => {
    if (text.includes('BOSUN_SHELL_OK')) return { stdout: 'BOSUN_SHELL_OK\nBOSUN_SSHD_RESTRICTED\n', stderr: '', exitCode: 0 };
    if (text.includes('BOSUN_REMOVED=$removed')) return { stdout: 'BOSUN_REMOVED=1\nBOSUN_LOOKALIKE=0\n', stderr: '', exitCode: 0 };
    if (text.includes('KEEP=')) return { stdout: 'BOSUN_REMOVED=1\n', stderr: '', exitCode: 0 };
    if (text.includes('pw groupshow wheel')) return { stdout: 'wheel\n', stderr: '', exitCode: 0 };
    if (text.includes('pw usershow bosun-svc') && text.includes('EXISTS')) return { stdout: 'MISSING\n', stderr: '', exitCode: 0 };
    if (text.includes('pw usershow bosun-svc') && text.includes('cut -d')) return { stdout: '', stderr: '', exitCode: 0 };
    if (text.includes('pw groupshow docker')) return { stdout: '', stderr: '', exitCode: 0 };
    if (text.includes('visudo')) return { stdout: '', stderr: '', exitCode: 0 };
    if (text.includes('pw useradd')) return { stdout: '', stderr: '', exitCode: 0 };
    return { stdout: '', stderr: '', exitCode: 0 };
  };
  return {
    ...actual,
    sshExec: async (_config: unknown, command: unknown, opts?: { timeoutMs?: number }) => {
      const text = flatten(command);
      h.calls.push({ kind: 'exec', text, timeoutMs: opts?.timeoutMs });
      return respond(text);
    },
    sshExecWithKey: async (_target: unknown, command: unknown, _pin: unknown, opts?: { timeoutMs?: number }) => {
      const text = flatten(command);
      h.calls.push({ kind: 'execWithKey', text, timeoutMs: opts?.timeoutMs });
      if (text.includes('WHOAMI')) {
        return {
          stdout: h.verifyGroups === 'admin'
            ? 'WHOAMI bosun-user\nUID 1001\nGROUPS bosun-user wheel\nSUDO_OK\nDOCKER_SOCKET_NO\n'
            : 'WHOAMI bosun-user\nUID 1001\nGROUPS bosun-user\nSUDO_NO\nDOCKER_SOCKET_NO\n',
          stderr: '', exitCode: 0,
        };
      }
      return { stdout: '', stderr: '', exitCode: 0 };
    },
  };
});
vi.mock('@/lib/db/rqlite-client', () => ({
  rqlite: {
    query: async () => ({ values: [] }),
    execute: async (sql: string, params: unknown[] = []) => {
      if (sql.startsWith('INSERT INTO ssh_keys')) h.inserts.push(params);
      return {};
    },
  },
}));
vi.mock('@/lib/audit/logger', () => ({ logAudit: async () => undefined, AuditActions: { SERVER_PROVISION_KEYS: 'server.provision.keys' } }));

import { getAdapter, clearAdapterCache } from './registry';
import { clearOsPackagesCache } from './loader';
import { runServiceAccountStep, runShellAccountStep, runKeyPruneStep, runKeyRemoveStep } from './provision-run';
import type { ProvisioningManifest } from './provision-render';

const example = readOsExample();
const repoOsDir = path.join(process.cwd(), 'os');
const exampleDir = path.join(process.cwd(), 'os', 'freebsd');
const tempDirs: string[] = [];
let previousOsDir: string | undefined;

/** The manifest type in adapter.d.ts does not spell out the phase-5 provisioning section. */
function provisioningOf(adapter: ReturnType<typeof getAdapter>): ProvisioningManifest {
  return (adapter.manifest as unknown as { provisioning: ProvisioningManifest }).provisioning;
}

function tempOsDir(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bosun-freebsd-prov-'));
  tempDirs.push(dir);
  fs.cpSync(path.join(repoOsDir, 'linux'), path.join(dir, 'linux'), { recursive: true });
  fs.cpSync(path.join(repoOsDir, 'windows'), path.join(dir, 'windows'), { recursive: true });
  fs.cpSync(exampleDir, path.join(dir, 'freebsd'), { recursive: true });
  return dir;
}

const values = {
  account: 'bosun-svc', serviceAccount: 'bosun-svc', shellAccount: 'bosun-user', privilegedAccount: 'bosun-svc',
  previousAccount: 'old-svc', oldFileAccount: 'bosun-svc', adminUser: 'root', hostname: 'bsd.test', port: 22,
  keyName: 'bsd.test-bosun-svc', label: 'bsd.test-bosun-svc', accountSuffix: '-bosun-svc', adminGroup: 'wheel',
  groupFlag: '-G wheel ', adminIsRoot: true,
  publicKey: 'ssh-ed25519 AAAAB3NzaC1yc2EAAAADAQABAAABgTest bosun',
  publicKeyBody: 'AAAAB3NzaC1yc2EAAAADAQABAAABgTest', replaceKeys: true, requireKeep: true,
  adminPassword: 'secret', bodies: ['AAAAB3NzaC1yc2EAAAADAQABAAABgTest'],
};

function provisioningFiles(): string[] {
  const p = example.manifest.provisioning as ProvisioningManifest;
  return [
    p.connectTest.file, p.keysConnectTest?.file, p.serviceKeyTest.file,
    ...p.serviceAccount.actions.map(action => action.file),
    p.shellAccount.file, p.shellVerify.file, p.keyPrune.file, p.keyRemove.file,
  ].filter((file): file is string => typeof file === 'string');
}

beforeEach(() => {
  previousOsDir = process.env.BOSUN_OS_DIR;
  process.env.BOSUN_OS_DIR = tempOsDir();
  clearOsPackagesCache();
  clearAdapterCache();
  h.calls = [];
  h.verifyGroups = 'ok';
  h.inserts = [];
});

afterEach(() => {
  if (previousOsDir === undefined) delete process.env.BOSUN_OS_DIR;
  else process.env.BOSUN_OS_DIR = previousOsDir;
  clearOsPackagesCache();
  clearAdapterCache();
  vi.useRealTimers();
  for (const dir of tempDirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});

describe('FreeBSD provisioning scripts render', () => {
  it('renders every provisioning script with no unresolved placeholders', () => {
    const files = provisioningFiles();
    expect(files.length).toBeGreaterThanOrEqual(12);
    for (const file of files) {
      const text = example.files[file];
      expect(text, file).toBeTruthy();
      const rendered = renderScript(text, values);
      expect(rendered, file).not.toContain('{{');
      expect(rendered, file).not.toContain('}}');
      expect(rendered.trim().length, file).toBeGreaterThan(0);
    }
  });

  it('uses the FreeBSD commands the guide describes', () => {
    expect(renderScript(example.files['provision/service-create.sh'], values)).toContain('pw useradd bosun-svc');
    expect(renderScript(example.files['provision/service-create.sh'], values)).toContain('-G wheel');
    expect(renderScript(example.files['provision/service-sudoers.sh'], values)).toContain('/usr/local/etc/sudoers.d/zz-bosun-bosun-svc');
    expect(renderScript(example.files['provision/shell-account.sh'], values)).toContain('/etc/ssh/sshd_config');
    expect(renderScript(example.files['provision/shell-account.sh'], values)).toContain('BOSUN_SHELL_OK');
    expect(renderScript(example.files['provision/key-prune.sh'], values)).toContain('/home/bosun-svc/.ssh/authorized_keys');
  });

  it('rejects a hostile account name and quotes hostile keys; the admin password never enters the script', () => {
    expect(() => renderScript(example.files['provision/service-create.sh'], { ...values, account: 'x; rm -rf /' }))
      .toThrow(/unsafe value for placeholder "account"/);
    const shell = renderScript(example.files['provision/shell-account.sh'], { ...values, shellAccount: "a'b" });
    expect(shell).toContain("'a'\\''b'");
    const create = renderScript(example.files['provision/service-create.sh'], { ...values, adminIsRoot: false, adminPassword: "a'b" });
    // The admin password is no longer written into the script: the core elevation method supplies it.
    expect(create).not.toContain('a\'b');
    expect(create).not.toMatch(/sudo|doas/);
    const prune = renderScript(example.files['provision/key-prune.sh'], { ...values, publicKeyBody: "body; rm -rf /" });
    expect(prune).toContain("'body; rm -rf /'");
  });
});

describe('FreeBSD passwordless-root script', () => {
  it('writes a sudoers drop-in and/or one marked doas line, checks each as the service account, and fails when neither tool exists', () => {
    const script = renderScript(example.files['provision/service-sudoers.sh'], values);
    expect(script).toContain('zz-bosun-bosun-svc');
    expect(script).toContain('permit nopass bosun-svc # bosun-bosun-svc');
    expect(script).toContain('doas -C "$f"');
    expect(script).toContain("grep -v '# bosun-bosun-svc$'");
    expect(script).toContain("su -m bosun-svc -c 'doas -n true'");
    expect(script).toContain("su -m bosun-svc -c 'sudo -n true'");
    expect(script.trim().split('\n').pop()).toBe('[ $done_any -eq 1 ] || exit 5');
  });

  it('declares sudo and doas as elevation methods, and creates the account as root without an inline sudo', () => {
    const manifest = example.manifest as any;
    expect(manifest.requires).toEqual({ api: 3 });
    expect(manifest.provisioning.elevation.methods.map((m: { id: string }) => m.id)).toEqual(['sudo', 'doas']);
    const create = manifest.provisioning.serviceAccount.actions.find((a: { id: string }) => a.id === 'create');
    expect(create.as).toBe('root');
  });
});

describe('FreeBSD provisioning orchestration', () => {
  const sshConfig = { host: 'bsd.test', port: 22, username: 'root', password: 'secret' };

  it('runs the service-account steps in package order and reports the expected messages', async () => {
    const adapter = getAdapter('freebsd');
    const section = provisioningOf(adapter);
    const steps: string[] = [];
    await runServiceAccountStep({
      adapter, section, sshConfig, adminPassword: 'secret', serviceAccount: 'bosun-svc',
      publicKey: values.publicKey, steps,
    });
    expect(steps).toEqual([
      'Created service account: bosun-svc',
      'Added service account to docker group',
      'Enabled passwordless root for the service account (checked with sudo -n or doas -n)',
      'Public key installed',
    ]);
    // The admin-group capture supplied the FreeBSD group flag.
    expect(h.calls.some(call => (call.text || '').includes('pw useradd bosun-svc') && (call.text || '').includes('-G wheel'))).toBe(true);
  });

  it('creates the shell account and reports the success and sshd restriction steps', async () => {
    const adapter = getAdapter('freebsd');
    const section = provisioningOf(adapter);
    const steps: string[] = [];
    const result = await runShellAccountStep({
      adapter, section, sshConfig, adminPassword: 'secret', hostname: 'bsd.test', port: 22,
      privilegedAccount: 'bosun-svc', shellAccount: 'bosun-user', replaceKeys: true, steps,
    });
    expect(result).toMatchObject({ user: 'bosun-user' });
    expect(steps).toEqual([
      'Created the non-admin shell account bosun-user: no wheel, no sudo, no Docker group, no password, key-only (verified by logging in as it)',
      'Blocked port, agent, X11 and tunnel forwarding for bosun-user in sshd',
    ]);
    expect(h.inserts).toHaveLength(1);
  });

  it('reports a failed shell verification and stores no shell key', async () => {
    vi.useFakeTimers();
    h.verifyGroups = 'admin';
    const adapter = getAdapter('freebsd');
    const section = provisioningOf(adapter);
    const steps: string[] = [];
    const pending = runShellAccountStep({
      adapter, section, sshConfig, adminPassword: 'secret', hostname: 'bsd.test', port: 22,
      privilegedAccount: 'bosun-svc', shellAccount: 'bosun-user', replaceKeys: true, steps,
    });
    await vi.advanceTimersByTimeAsync(15000);
    const result = await pending;
    expect(result).toBeNull();
    expect(steps.join('\n')).toMatch(/^Warning: The shell account bosun-user was NOT enabled because it is in the wheel group/m);
    expect(h.inserts).toEqual([]);
  });

  it('runs the key prune and remove steps', async () => {
    const adapter = getAdapter('freebsd');
    const section = provisioningOf(adapter);

    const pruneSteps: string[] = [];
    const pruned = await runKeyPruneStep({
      adapter, section, sshConfig, adminPassword: 'secret', serviceAccount: 'bosun-svc',
      keyName: 'bsd.test-bosun-svc', publicKey: values.publicKey, steps: pruneSteps,
    });
    expect(pruned.keysRemoved).toBe(1);
    expect(pruneSteps.join('\n')).toContain('Removed 1 earlier Bosun key for bsd.test-bosun-svc from bosun-svc');

    const removeSteps: string[] = [];
    const removed = await runKeyRemoveStep({
      adapter, section, sshConfig, adminPassword: 'secret', account: 'bosun-svc',
      publicKey: values.publicKey, bodies: [values.publicKeyBody], requireKeep: true, steps: removeSteps,
    });
    expect(removed).toBe(1);
    expect(removeSteps.join('\n')).toContain('Retired the previous Bosun key for bosun-svc on this host');
  });
});
