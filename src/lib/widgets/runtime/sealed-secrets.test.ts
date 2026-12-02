import { describe, it, expect } from 'vitest';
import { sealValue, openSealed, sealDeep, unsealDeep, SEALED_RE, SealScope } from './sealed-secrets';

describe('sealed-secrets', () => {
  const masterKey = 'test-master-key-12345';
  const scope: SealScope = { serverId: 'server-1', target: 'container-1' };

  it('seal then open returns the value', () => {
    const originalValue = 'secret-value';
    const sealed = sealValue(originalValue, scope, masterKey);
    expect(sealed).toMatch(/^bosun-sealed:/);
    
    const unsealed = openSealed(sealed.slice("bosun-sealed:".length), scope, masterKey);
    expect(unsealed).toBe(originalValue);
  });

  it('a token sealed for server "a" throws when opened for server "b"', () => {
    const originalValue = 'secret-value';
    const sealed = sealValue(originalValue, { ...scope, serverId: 'server-a' }, masterKey);
    
    expect(() => openSealed(sealed.slice("bosun-sealed:".length), { ...scope, serverId: 'server-b' }, masterKey))
      .toThrow('A hidden value can no longer be used: enter it again.');
  });

  it('a different target throws', () => {
    const originalValue = 'secret-value';
    const sealed = sealValue(originalValue, { ...scope, target: 'target-a' }, masterKey);
    
    expect(() => openSealed(sealed.slice("bosun-sealed:".length), { ...scope, target: 'target-b' }, masterKey))
      .toThrow('A hidden value can no longer be used: enter it again.');
  });

  it('an expired token (ttlMs = -1) throws', () => {
    const originalValue = 'secret-value';
    const sealed = sealValue(originalValue, scope, masterKey, -1);
    
    expect(() => openSealed(sealed.slice("bosun-sealed:".length), scope, masterKey))
      .toThrow('A hidden value can no longer be used: enter it again.');
  });

  it('a token with one character changed throws', () => {
    const originalValue = 'secret-value';
    const sealed = sealValue(originalValue, scope, masterKey);
    const modifiedSealed = sealed.slice(0, -1) + (sealed.slice(-1) === 'A' ? 'B' : 'A');
    
    expect(() => openSealed(modifiedSealed.slice("bosun-sealed:".length), scope, masterKey))
      .toThrow('A hidden value can no longer be used: enter it again.');
  });

  it('sealDeep on complex data structure works correctly', () => {
    const data = {
      Config: {
        Env: ['TZ=UTC', 'API_TOKEN=abc'],
        Cmd: ['tunnel', '--token', 'xyz']
      },
      password: 'p',
      name: 'web'
    };
    
    const sealed = sealDeep(data, scope, masterKey);
    const json = JSON.stringify(sealed);
    
    // Check that sensitive values are not present in the JSON
    expect(json).not.toContain('abc');
    expect(json).not.toContain('xyz');
    expect(json).not.toContain('"p"');
    
    // Check that unchanged values are still there
    expect(json).toContain('TZ=UTC');
    expect(json).toContain('"tunnel"');
    expect(json).toContain('"web"');
  });

  it('unsealDeep(sealDeep(x)) deep-equals x', () => {
    const original = {
      Config: {
        Env: ['TZ=UTC', 'API_TOKEN=abc'],
        Cmd: ['tunnel', '--token', 'xyz']
      },
      password: 'p',
      name: 'web'
    };
    
    const sealed = sealDeep(original, scope, masterKey);
    const unsealed = unsealDeep(sealed, scope, masterKey);
    
    expect(unsealed).toEqual(original);
  });

  it('a compose text string round-trips through sealDeep/unsealDeep', () => {
    const composeText = `      - MASTER_KEY=k1`;
    
    // Create a structure that would contain this
    const data = {
      services: {
        web: {
          command: ['sh', '-c', 'echo $MASTER_KEY'],
          environment: [composeText]
        }
      }
    };
    
    const sealed = sealDeep(data, scope, masterKey);
    const unsealed = unsealDeep(sealed, scope, masterKey);
    
    // The structure should be preserved
    expect(unsealed).toEqual(data);
  });
});

describe('sealed values sent back', () => {
  const scope = { serverId: 's1', target: 'web' };
  it('are not sealed a second time', () => {
    const once = sealDeep({ env: ['API_TOKEN=abc'] }, scope, 'mk');
    expect(sealDeep(once, scope, 'mk')).toEqual(once);
  });
  it('cannot be opened with another master key', () => {
    const t = sealValue('abc', scope, 'mk');
    expect(() => openSealed(t.slice('bosun-sealed:'.length), scope, 'other')).toThrow('enter it again');
  });
  it('unseal inside larger text', () => {
    const t = sealValue('abc', scope, 'mk');
    expect(unsealDeep(`API_TOKEN=${t}\nTZ=UTC`, scope, 'mk')).toBe('API_TOKEN=abc\nTZ=UTC');
  });
});

describe('fields that are about a secret are not one', () => {
  it('keeps credential names, ids, methods and paths', async () => {
    const { isSecretField, maskDeep } = await import('./sealed-secrets');
    for (const k of ['credential', 'credential_id', 'token_id', 'auth_method', 'password_file', 'api_key_name', 'has_password', 'secret_set'])
      expect(isSecretField(k), k).toBe(false);
    for (const k of ['password', 'token', 'api_key', 'MASTER_KEY', 'client_secret', 'authToken'])
      expect(isSecretField(k), k).toBe(true);
    expect(maskDeep({ credential: 'cred-1', password: 'p' }, () => 'X')).toEqual({ credential: 'cred-1', password: 'X' });
  });
});

describe('secret handles are refused by unsealing', () => {
  it('unsealDeep throws instead of passing a secret: handle through', () => {
    expect(() => unsealDeep({ password: 'secret:vm/test/one' }, { serverId: 's1', target: 'vm-1' }, 'mk')).toThrow(/secret handle cannot be used here/);
  });

  it('hasSecretHandleValue finds a handle at any depth', async () => {
    const { hasSecretHandleValue } = await import('./sealed-secrets');
    expect(hasSecretHandleValue({ a: ['ok', { b: 'secret:one' }] })).toBe(true);
    expect(hasSecretHandleValue({ a: ['ok', { b: 'not a handle' }] })).toBe(false);
  });
});
