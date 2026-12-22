/**
 * The order of the provisioning steps is what keeps a host reachable: the new key must be on the
 * host and proven to log in BEFORE the server record switches to it, and the earlier Bosun keys
 * are only pruned after that. Doing it the other way round locked a Windows host out when the
 * request ended between "old keys removed" and "record updated".
 */
import { describe, it, expect, beforeEach, vi } from 'vitest';
import { NextRequest } from 'next/server';

type Call = { kind: 'exec' | 'execWithKey' | 'query' | 'execute'; sql?: string; cmd?: string; password?: string; params?: unknown[] };
type Row = Record<string, any>;

const h = vi.hoisted(() => ({
  calls: [] as Call[],
  servers: [] as Row[],
  sshKeys: [] as Row[],
  // The secret handle path: what resolveSecretRef returns, or the error it throws.
  secretValue: 'S3cret-from-handle',
  secretDenied: null as null | { message: string; status: number; code: string },
  secretCalls: [] as Array<{ ref: string; options: Record<string, any> }>,
  // What a remote command prints; tests override it to make a step succeed or fail.
  execReply: (_command: any): { stdout: string; stderr: string; exitCode: number } => ({ stdout: 'READY\nOK\nBOSUN_REMOVED=1\nBOSUN_LOOKALIKE=0\nBOSUN_SHELL_OK\n', stderr: '', exitCode: 0 }),
  keyLogin: async (): Promise<{ stdout: string; stderr: string; exitCode: number }> => ({ stdout: 'connected', stderr: '', exitCode: 0 }),
}));

const cmdText = (command: any) => (typeof command === 'string' ? command : `${command?.command ?? ''}\n${command?.stdin ?? ''}`);

vi.mock('@/lib/auth/middleware', () => ({
  requireAuth: async () => ({ userId: 'u1', username: 'admin', role: 'admin' }),
  requireRole: () => null,
  clientIp: () => '203.0.113.9',
}));
vi.mock('@/lib/secrets/store', () => {
  class SecretError extends Error {
    readonly status: number;
    readonly code: string;
    constructor(message: string, status = 400, code = 'INVALID_SECRET') {
      super(message);
      this.status = status;
      this.code = code;
    }
  }
  return {
    SecretError,
    resolveSecretRef: async (ref: unknown, options: Record<string, any>) => {
      h.secretCalls.push({ ref: String(ref), options });
      if (h.secretDenied) throw new SecretError(h.secretDenied.message, h.secretDenied.status, h.secretDenied.code);
      return { name: 'provision/admin', value: h.secretValue, length: h.secretValue.length };
    },
  };
});
vi.mock('@/lib/secrets', () => ({ getMasterKey: () => 'x'.repeat(32) }));
vi.mock('@/lib/crypto/keys', () => ({ encrypt: (v: string) => `enc:${v}` }));
vi.mock('@/lib/ssh/keygen', () => ({
  generateSSHKeyPair: (name: string) => ({ privateKey: 'PRIVATE-NEW', publicKey: `ssh-ed25519 AAAANEWKEY ${name}`, fingerprint: 'SHA256:new' }),
}));
vi.mock('@/lib/ssh/admin-exec', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/ssh/admin-exec')>();
  return {
    ...actual,
    pinnedHostKey: async () => undefined,
    sshExec: async (cfg: unknown, command: unknown) => {
      h.calls.push({ kind: 'exec', cmd: cmdText(command), password: (cfg as { password?: string } | undefined)?.password });
      return h.execReply(command);
    },
    sshExecWithKey: async (_target: unknown, command: unknown) => {
      h.calls.push({ kind: 'execWithKey', cmd: cmdText(command) });
      return h.keyLogin();
    },
  };
});

vi.mock('@/lib/db/rqlite-client', () => ({
  rowsToObjects: () => [],
  rqlite: {
    query: async (sql: string, params: unknown[] = []) => {
      h.calls.push({ kind: 'query', sql, params });
      if (sql.includes('k.public_key')) {
        const ids = new Set(h.servers.map(r => r.ssh_key_id));
        return { values: h.sshKeys.filter(k => ids.has(k.id)).map(k => [k.public_key]) };
      }
      if (sql.includes('k.name')) {
        const row = h.servers.find(r => r.id === params[0]);
        if (!row) return { values: [] };
        const key = h.sshKeys.find(k => k.id === row.ssh_key_id);
        return { values: [[row.hostname, row.ssh_port, row.platform, row.ssh_user, row.shell_user, key?.name ?? null]] };
      }
      if (sql.includes('SELECT id, name, ssh_key_id, shell_key_id')) {
        const row = h.servers.find(r => r.id === params[0]);
        return { values: row ? [[row.id, row.name, row.ssh_key_id, row.shell_key_id]] : [] };
      }
      return { values: [] };
    },
    execute: async (sql: string, params: unknown[] = []) => {
      h.calls.push({ kind: 'execute', sql, params });
      if (sql.startsWith('INSERT INTO ssh_keys')) {
        h.sshKeys.push({ id: params[0], name: params[1], public_key: params[3] });
      } else if (sql.startsWith('UPDATE servers SET ssh_key_id')) {
        const row = h.servers.find(r => r.id === params[3]);
        if (row) { row.ssh_key_id = params[0]; row.ssh_user = params[1]; }
      } else if (sql.startsWith('UPDATE servers SET shell_user')) {
        const row = h.servers.find(r => r.id === params[2]);
        if (row) { row.shell_user = params[0]; row.shell_key_id = params[1]; }
      } else if (sql.startsWith('DELETE FROM ssh_keys')) {
        const id = params[0] as string;
        if (!h.servers.some(r => r.ssh_key_id === id || r.shell_key_id === id)) h.sshKeys = h.sshKeys.filter(k => k.id !== id);
      }
      return {};
    },
  },
}));

import { POST } from './route';

const ADD_KEY = 'SetAccessRuleProtection';   // the Windows key install script
const PRUNE = 'BOSUN_LOOKALIKE';              // only the earlier-keys prune script prints this

const provision = (body: Record<string, unknown>) => POST(new NextRequest('https://bosun.test/api/servers/provision', {
  method: 'POST',
  body: JSON.stringify(body),
}));

const body = (extra: Record<string, unknown> = {}) => ({
  server_id: 'srv1',
  admin_username: 'administrator',
  admin_password: 'secret',
  platform: 'windows',
  create_shell_account: false,
  ...extra,
});

const indexOf = (predicate: (c: Call) => boolean) => h.calls.findIndex(predicate);
const execIndex = (needle: string) => indexOf(c => c.kind === 'exec' && !!c.cmd?.includes(needle));
const recordUpdateIndex = () => indexOf(c => c.kind === 'execute' && !!c.sql?.startsWith('UPDATE servers SET ssh_key_id'));

beforeEach(() => {
  h.calls = [];
  h.secretValue = 'S3cret-from-handle';
  h.secretDenied = null;
  h.secretCalls = [];
  h.servers = [{
    id: 'srv1', name: 'win1', hostname: 'win1.test', ssh_port: 22, platform: 'windows',
    ssh_user: 'bosun-svc', shell_user: null, ssh_key_id: 'oldkey', shell_key_id: null, host_key_fingerprint: null,
  }];
  h.sshKeys = [{ id: 'oldkey', name: 'win1.test-bosun-svc', public_key: 'ssh-ed25519 AAAADLDKEY win1.test-bosun-svc' }];
  h.execReply = () => ({ stdout: 'READY\nOK\nBOSUN_REMOVED=1\nBOSUN_LOOKALIKE=0\nBOSUN_SHELL_OK\n', stderr: '', exitCode: 0 });
  h.keyLogin = async () => ({ stdout: 'connected', stderr: '', exitCode: 0 });
});

describe('POST /api/servers/provision key replacement order', () => {
  it('adds the key, proves it, updates the record and only then prunes earlier keys', async () => {
    const res = await provision(body());
    const data = (await res.json()).data;
    expect(data.test_success).toBe(true);

    const added = execIndex(ADD_KEY);
    const recordUpdate = recordUpdateIndex();
    const pruned = execIndex(PRUNE);
    expect(added).toBeGreaterThanOrEqual(0);
    expect(recordUpdate).toBeGreaterThan(added);
    expect(pruned).toBeGreaterThan(recordUpdate);

    expect(h.servers[0].ssh_key_id).toBe(data.ssh_key_id);
    expect(h.sshKeys.map(k => k.id)).toContain(data.ssh_key_id);
    expect(h.sshKeys.map(k => k.id)).not.toContain('oldkey');
  });

  it('leaves the host and the record alone when the new key cannot log in', async () => {
    h.keyLogin = async () => { throw new Error('All configured authentication methods failed'); };
    const res = await provision(body());
    const data = (await res.json()).data;

    expect(res.status).toBe(200);
    expect(data.test_success).toBe(false);
    expect(execIndex(PRUNE)).toBe(-1);                    // nothing was pruned
    expect(recordUpdateIndex()).toBe(-1);                 // the record still points at the old key
    expect(h.servers[0].ssh_key_id).toBe('oldkey');
    expect(h.sshKeys.map(k => k.id)).toEqual(['oldkey']); // the unused new key row was dropped
    expect(data.steps.join('\n')).toMatch(/server record was left unchanged/i);
  });

  it('does not prune or update the record when installing the key fails', async () => {
    h.execReply = () => ({ stdout: '', stderr: 'Access denied', exitCode: 1 });
    const res = await provision(body());

    expect(res.status).toBe(400);
    expect((await res.json()).error.code).toBe('ACCOUNT_CREATE_FAILED');
    expect(execIndex(PRUNE)).toBe(-1);
    expect(recordUpdateIndex()).toBe(-1);
    expect(h.servers[0].ssh_key_id).toBe('oldkey');
    expect(h.sshKeys.map(k => k.id)).toEqual(['oldkey']);
  });

  it('keeps the record pointing at the new key when pruning fails afterwards', async () => {
    h.execReply = (command: any) => (String(cmdText(command)).includes(PRUNE)
      ? { stdout: '', stderr: 'prune exploded', exitCode: 1 }
      : { stdout: 'READY\nOK\n', stderr: '', exitCode: 0 });
    const res = await provision(body());
    const data = (await res.json()).data;

    expect(data.test_success).toBe(true);
    expect(h.servers[0].ssh_key_id).toBe(data.ssh_key_id);
    expect(data.steps.join('\n')).toMatch(/Could not remove earlier Bosun keys/i);
  });

  it('reports the OpenSSH Users group and the key file the Windows host used', async () => {
    h.execReply = () => ({
      stdout: 'READY\nOK\nBOSUN_KEYFILE C:\\Users\\bosun-user\\.ssh\\authorized_keys\nBOSUN_KEYOWNER NT AUTHORITY\\SYSTEM\nBOSUN_ADMINS False\nBOSUN_SSH_GROUP added\nBOSUN_SHELL_OK\n',
      stderr: '', exitCode: 0,
    });
    const res = await provision(body({ create_shell_account: true }));
    const steps: string[] = (await res.json()).data.steps;
    expect(steps.join('\n')).toMatch(/Shell account key installed in C:\\Users\\bosun-user/);
    expect(steps.join('\n')).toMatch(/Added bosun-user to the OpenSSH Users group/);
    expect(steps.join('\n')).not.toMatch(/AllowGroups/);
  });

  it('warns, naming the line, when sshd AllowGroups/AllowUsers excludes the shell account', async () => {
    h.execReply = () => ({
      stdout: 'READY\nOK\nBOSUN_KEYFILE C:\\Users\\bosun-user\\.ssh\\authorized_keys\nBOSUN_SSH_GROUP absent\nBOSUN_ALLOW_EXCLUDES AllowGroups administrators "openssh users"\nBOSUN_SHELL_OK\n',
      stderr: '', exitCode: 0,
    });
    const res = await provision(body({ create_shell_account: true }));
    const steps: string[] = (await res.json()).data.steps;
    expect(steps.join('\n')).toMatch(/only lets certain groups or users log in \(AllowGroups administrators "openssh users"\)/);
    expect(steps.join('\n')).toMatch(/Bosun does not edit that line/);
  });

  it('treats a timeout on a remote step as a failed verification, not a hang', async () => {
    h.keyLogin = async () => { throw new Error('Command timed out'); };
    const res = await provision(body());
    expect(res.status).toBe(200);
    expect((await res.json()).data.test_success).toBe(false);
    expect(h.servers[0].ssh_key_id).toBe('oldkey');
  });
});

describe('POST /api/servers/provision administrator password from a secret handle', () => {
  const handleBody = (extra: Record<string, unknown> = {}) => {
    const { admin_password: _omit, ...rest } = body(extra);
    return { ...rest, admin_password_secret: 'secret/provision-admin' };
  };
  const auditCall = () => h.calls.find(c => c.kind === 'execute' && c.sql?.startsWith('INSERT INTO audit_log'));

  it('logs in with the value resolved for server.login and never returns or audits it', async () => {
    const res = await provision(handleBody());
    const json = await res.json();

    expect(res.status).toBe(200);
    expect(json.data.test_success).toBe(true);
    expect(h.secretCalls).toHaveLength(1);
    expect(h.secretCalls[0].ref).toBe('secret/provision-admin');
    expect(h.secretCalls[0].options).toMatchObject({
      sink: 'server.login', serverId: 'srv1', target: 'win1.test', ip: '203.0.113.9',
    });
    expect(h.secretCalls[0].options.principal).toMatchObject({ userId: 'u1' });
    expect(h.calls.find(c => c.kind === 'exec')?.password).toBe(h.secretValue);

    const serialized = JSON.stringify(json);
    expect(serialized).not.toContain(h.secretValue);
    const audit = String(auditCall()?.params?.[4]);
    expect(audit).not.toContain(h.secretValue);
    expect(audit).toContain('provision/admin');
    expect(audit).toContain('"length":18');
  });

  it('rejects both admin_password and admin_password_secret with 400, without resolving or logging in', async () => {
    const res = await provision(body({ admin_password_secret: 'secret/provision-admin' }));

    expect(res.status).toBe(400);
    expect((await res.json()).error).toMatchObject({ code: 'VALIDATION_ERROR' });
    expect(h.secretCalls).toHaveLength(0);
    expect(h.calls.filter(c => c.kind === 'exec')).toHaveLength(0);
  });

  it('rejects neither admin_password nor admin_password_secret with 400', async () => {
    const { admin_password: _omit, ...rest } = body();
    const res = await provision(rest);

    expect(res.status).toBe(400);
    expect((await res.json()).error).toMatchObject({ code: 'VALIDATION_ERROR' });
    expect(h.secretCalls).toHaveLength(0);
    expect(h.calls.filter(c => c.kind === 'exec')).toHaveLength(0);
  });

  it('treats empty strings as missing', async () => {
    const res = await provision(body({ admin_password: '', admin_password_secret: '   ' }));

    expect(res.status).toBe(400);
    expect(h.secretCalls).toHaveLength(0);
  });

  it('fails closed with the secret error when the handle is denied', async () => {
    h.secretDenied = { message: 'This secret has expired. Create a new one.', status: 403, code: 'SECRET_USE_DENIED' };
    const res = await provision(handleBody());
    const json = await res.json();

    expect(res.status).toBe(403);
    expect(json.error).toEqual({ message: 'This secret has expired. Create a new one.', code: 'SECRET_USE_DENIED' });
    expect(JSON.stringify(json)).not.toContain(h.secretValue);
    expect(h.calls.filter(c => c.kind === 'exec')).toHaveLength(0);
    expect(auditCall()).toBeUndefined();
  });

  it('keeps the literal-password path unchanged and resolves no secret', async () => {
    const res = await provision(body());
    const json = await res.json();

    expect(res.status).toBe(200);
    expect(json.data.test_success).toBe(true);
    expect(h.secretCalls).toHaveLength(0);
    expect(h.calls.find(c => c.kind === 'exec')?.password).toBe('secret');
    expect(JSON.stringify(auditCall()?.params)).toContain('admin_password_secret');
    expect(String(auditCall()?.params?.[4])).toContain('"admin_password_secret":null');
  });
});

describe('POST /api/servers/provision instance label', () => {
  const auditEntry = () => h.calls.find(c => c.kind === 'execute' && c.sql?.startsWith('INSERT INTO audit_log'));
  const auditDetails = () => JSON.parse(String(auditEntry()?.params?.[4]));

  it('stamps the instance id on the audit entry of the run', async () => {
    const res = await provision(body({ instance_id: 'lab-a' }));
    expect(res.status).toBe(200);
    expect(auditDetails()).toMatchObject({ instance_id: 'lab-a', platform: 'windows' });
  });

  it('adds nothing when no instance id is given', async () => {
    await provision(body());
    expect(auditDetails()).not.toHaveProperty('instance_id');
  });

  it('refuses a malformed instance id before touching the host', async () => {
    const res = await provision(body({ instance_id: 'Lab A' }));
    expect(res.status).toBe(400);
    expect((await res.json()).error).toMatchObject({ code: 'VALIDATION_ERROR' });
    expect(auditEntry()).toBeUndefined();
    expect(h.calls.filter(c => c.kind === 'exec' || c.kind === 'execWithKey')).toEqual([]);
  });
});
