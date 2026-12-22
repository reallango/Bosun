import { beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('@/lib/db/rqlite-client', () => ({ rqlite: {}, rowsToObjects: () => [] }));

import type { TokenPayload } from '@/lib/auth/jwt';
import { redactParams } from '@/lib/widgets/jobs/store';
import { hashParamNames, resolveHashParamSecrets, SECRET_HASH_SINK } from './secret-hash';
import { validateParamValues } from './script-run';
import type { ActionSpec, WidgetSpec } from './spec';

const principal: TokenPayload = { userId: 'user-1', username: 'user-1', role: 'admin', authType: 'session' };

const scripts = {
  create_cloud: {
    as: 'service',
    linux: 'scripts/create-cloud.sh',
    params: { password_hash: { type: 'text', maxLength: 200, maxLines: 1, hash: 'sha512-crypt' } },
  },
} as unknown as WidgetSpec['scripts'];

const action = {
  params: { password: { type: 'text', maxLength: 128, maxLines: 1 }, name: { type: 'string', maxLength: 63 } },
  variants: [{ script: 'create_cloud', args: { password_hash: 'param.password' } }],
} as unknown as ActionSpec;

describe('hashParamNames', () => {
  it('names the action parameter a variant maps to a hash script parameter', () => {
    expect(hashParamNames(action, scripts)).toEqual(['password']);
  });

  it('includes a parameter that declares hash itself and ignores other script parameters', () => {
    const own = {
      params: { secret: { type: 'text', maxLength: 200, maxLines: 1, hash: 'sha512-crypt' } },
      variants: [{ script: 'create_cloud', args: { password_hash: 'param.name' } }],
    } as unknown as ActionSpec;
    expect(hashParamNames(own, scripts)).toEqual(['secret', 'name']);
    const plainScript = { ...scripts, create_cloud: { ...scripts!.create_cloud, params: {} } } as WidgetSpec['scripts'];
    expect(hashParamNames(action, plainScript)).toEqual([]);
  });

  it('ignores literal and context arguments', () => {
    const lit = {
      params: { password: { type: 'text', maxLength: 128, maxLines: 1 } },
      variants: [{ script: 'create_cloud', args: { password_hash: 'literal:x' } }],
    } as unknown as ActionSpec;
    expect(hashParamNames(lit, scripts)).toEqual([]);
  });
});

describe('resolveHashParamSecrets', () => {
  const resolve = vi.fn(async () => ({ name: 'vm/login', value: 'Zq7!from-secret', length: 15 }));
  beforeEach(() => resolve.mockClear());

  it('resolves a handle through vm.cloud_init for the VM name and leaves the caller parameters alone', async () => {
    const params = { name: 'web-1', password: 'secret:vm/login' };
    const out = await resolveHashParamSecrets(params, ['password'], {
      serverId: 'srv-1', actionName: 'create_cloud', principal, ip: '10.0.0.1', resolve,
    });
    expect(out.params).toEqual({ name: 'web-1', password: 'Zq7!from-secret' });
    expect(out.values).toEqual(['Zq7!from-secret']);
    expect(params.password).toBe('secret:vm/login');
    expect(resolve).toHaveBeenCalledWith('secret:vm/login', {
      sink: SECRET_HASH_SINK, serverId: 'srv-1', target: 'web-1', principal, ip: '10.0.0.1',
    });
  });

  it('uses the action name as the target when the parameters name no VM', async () => {
    await resolveHashParamSecrets({ password: 'secret:vm/login' }, ['password'], {
      serverId: 'srv-1', actionName: 'create_cloud', principal, resolve,
    });
    expect(resolve).toHaveBeenLastCalledWith('secret:vm/login', expect.objectContaining({ target: 'create_cloud' }));
  });

  it('does not resolve a handle outside the named parameters or a literal password', async () => {
    const params = { password: 'hunter2', note: 'secret:vm/login' };
    const out = await resolveHashParamSecrets(params, ['password'], {
      serverId: 'srv-1', actionName: 'create_cloud', principal, resolve,
    });
    expect(out.params).toBe(params);
    expect(out.values).toEqual([]);
    expect(resolve).not.toHaveBeenCalled();
  });

  it('fails closed when the resolve is refused', async () => {
    const denied = vi.fn(async () => { throw new Error('This secret can only be used on its own server.'); });
    await expect(resolveHashParamSecrets({ password: 'secret:vm/login' }, ['password'], {
      serverId: 'srv-2', actionName: 'create_cloud', principal, resolve: denied,
    })).rejects.toThrow('This secret can only be used on its own server.');
  });
});

describe('hashing a resolved handle', () => {
  const declared = { password_hash: { type: 'text', maxLength: 200, maxLines: 1, hash: 'sha512-crypt' } } as const;
  const resolve = async () => ({ name: 'vm/login', value: 'Zq7!from-secret', length: 15 });

  it('hashes the resolved value once, and the handle and plaintext never appear in the hashed argument', async () => {
    const out = await resolveHashParamSecrets({ name: 'web-1', password: 'secret:vm/login' }, ['password'], {
      serverId: 'srv-1', actionName: 'create_cloud', principal, resolve,
    });
    const args = validateParamValues(declared as never, { password_hash: (out.params as Record<string, unknown>).password });
    expect(args.password_hash).toMatch(/^\$6\$/);
    expect(args.password_hash).not.toContain('Zq7!from-secret');
    expect(args.password_hash).not.toContain('secret:vm/login');
    expect(validateParamValues(declared as never, args).password_hash).toBe(args.password_hash);
  });

  it('still hashes a literal password as before', () => {
    const args = validateParamValues(declared as never, { password_hash: 'hunter2' });
    expect(args.password_hash).toMatch(/^\$6\$/);
    expect(args.password_hash).not.toContain('hunter2');
  });
});

describe('the audit and job record', () => {
  it('keeps the handle, masks a literal password, and never carries the plaintext', () => {
    const record = redactParams({ name: 'web-1', password: 'secret:vm/login' });
    expect(record).toEqual({ name: 'web-1', password: 'secret:vm/login' });
    expect(redactParams({ password: 'hunter2' })).toEqual({ password: '***' });
    const resolved = redactParams({ password: 'Zq7!from-secret' });
    expect(JSON.stringify(resolved)).not.toContain('Zq7!from-secret');
  });
});
