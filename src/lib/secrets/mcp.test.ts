import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { TokenPayload } from '@/lib/auth/jwt';
import { callSecretTool, secretTools, type SecretToolDeps } from './mcp';
import type { SecretMeta } from './store';

const user: TokenPayload = { userId: 'user-1', username: 'alice', role: 'admin', authType: 'session' };
const apiKey: TokenPayload = { userId: 'apikey:key-1', username: 'key', role: 'operator', authType: 'api_key' };

const meta: SecretMeta = {
  name: 'vm/test/one', description: 'test', server_id: 'srv-1', created_by: { type: 'user', id: 'user-1', name: 'alice' },
  allowed_sinks: ['display.type'], use_by: 'creator', max_uses: null, use_count: 0, notify_on_use: false,
  expires_at: null, created_at: '2026-12-02', updated_at: '2026-12-02', last_used_at: null, length: 20,
};

let deps: SecretToolDeps;
beforeEach(() => {
  deps = {
    create: vi.fn(async () => meta),
    list: vi.fn(async () => [meta]),
    remove: vi.fn(async () => meta),
  };
});

function tool(name: string) {
  const found = secretTools().find(t => t.coreName === name);
  if (!found) throw new Error(`missing ${name}`);
  return found;
}

describe('secret MCP tools', () => {
  it('exposes generate, list and delete', () => {
    expect(secretTools().map(t => t.name)).toEqual(['secret_generate', 'secret_list', 'secret_delete']);
  });

  it('generates a handle and never returns a value', async () => {
    const result = await callSecretTool({ auth: user }, tool('secret_generate'), { name: 'vm/test/one', server_id: 'srv-1' }, deps);
    expect(result.isError).toBeUndefined();
    expect(result.structuredContent).toEqual({ handle: 'secret:vm/test/one', name: 'vm/test/one', length: 20 });
    expect(JSON.stringify(result)).not.toContain('Zq7');
    expect(result.structuredContent).not.toHaveProperty('value');
    expect(deps.create).toHaveBeenCalledWith(expect.objectContaining({ name: 'vm/test/one', serverId: 'srv-1' }));
  });

  it('passes expires_in_hours through without returning a value', async () => {
    const result = await callSecretTool({ auth: user }, tool('secret_generate'), { name: 'vm/test/one', server_id: 'srv-1', expires_in_hours: 24 }, deps);
    expect(result.isError).toBeUndefined();
    expect(deps.create).toHaveBeenCalledWith(expect.objectContaining({ expiresInHours: 24 }));
    expect(JSON.stringify(result)).not.toContain('Zq7');
  });

  it('describes creator and manager delete in the tool description', () => {
    expect(tool('secret_delete').description).toContain('Delete a secret you created (needs Generate and use secrets), or any secret with Manage and reveal secrets');
  });

  it('requires a server for an API key', async () => {
    const result = await callSecretTool({ auth: apiKey }, tool('secret_generate'), { name: 'vm/test/one' }, deps);
    expect(result.isError).toBe(true);
    expect(result.content[0].text).toContain('server_id');
    expect(deps.create).not.toHaveBeenCalled();
  });

  it('lets an API key create a server-scoped secret', async () => {
    const result = await callSecretTool({ auth: apiKey }, tool('secret_generate'), { name: 'vm/test/one', server_id: 'srv-1' }, deps);
    expect(result.isError).toBeUndefined();
    expect(deps.create).toHaveBeenCalledWith(expect.objectContaining({ serverId: 'srv-1' }));
  });

  it('lists names and policy, never values', async () => {
    const result = await callSecretTool({ auth: user }, tool('secret_list'), {}, deps);
    const json = JSON.stringify(result);
    expect(json).toContain('vm/test/one');
    expect(json).not.toContain('"value"');
    expect(json).not.toContain('Zq7');
  });

  it('requires confirmation before deleting', async () => {
    const result = await callSecretTool({ auth: user }, tool('secret_delete'), { name: 'vm/test/one' }, deps);
    expect(result.isError).toBe(true);
    expect(deps.remove).not.toHaveBeenCalled();
  });

  it('deletes with confirm: true', async () => {
    const result = await callSecretTool({ auth: user }, tool('secret_delete'), { name: 'vm/test/one', confirm: true }, deps);
    expect(result.isError).toBeUndefined();
    expect(deps.remove).toHaveBeenCalledWith('vm/test/one', user, undefined);
    expect(result.structuredContent).toEqual({ deleted: 'vm/test/one' });
  });

  it('passes a service error through as text only', async () => {
    vi.mocked(deps.create).mockRejectedValue(new Error('Not permitted'));
    const result = await callSecretTool({ auth: user }, tool('secret_generate'), { name: 'vm/test/one' }, deps);
    expect(result.isError).toBe(true);
    expect(result.content[0].text).toBe('Not permitted');
  });
});
