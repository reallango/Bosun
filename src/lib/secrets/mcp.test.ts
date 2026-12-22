import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { TokenPayload } from '@/lib/auth/jwt';
import { callSecretTool, secretTools, type SecretToolDeps } from './mcp';
import type { MyGroupSharing, SecretMeta } from './store';
import type { StandingGrant } from './standing';

const user: TokenPayload = { userId: 'user-1', username: 'alice', role: 'admin', authType: 'session' };
const apiKey: TokenPayload = { userId: 'apikey:key-1', username: 'key', role: 'operator', authType: 'api_key' };

const meta: SecretMeta = {
  name: 'vm/test/one', description: 'test', server_id: 'srv-1', created_by: { type: 'user', id: 'user-1', name: 'alice' },
  allowed_sinks: ['display.type'], sink_grants: [], use_by: 'creator', use_group: null, instance: null, max_uses: null, use_count: 0, notify_on_use: false,
  expires_at: null, expired: false, purge_at: null, created_at: '2026-12-02', updated_at: '2026-12-02', last_used_at: null, length: 20,
};

const grouped: SecretMeta = { ...meta, use_by: 'group', use_group: { id: 'g-lab', name: 'test-lab' } };
const labelled: SecretMeta = { ...meta, instance: 'lab-a' };
const myGroups: MyGroupSharing = {
  groups: [{ id: 'g-lab', name: 'test-lab', description: 'Shared test lab' }],
  secrets: [{ ...grouped, available_via: { id: 'g-lab', name: 'test-lab' }, usable: true }],
};

const standing: StandingGrant[] = [{
  id: 'sg-1', group_id: 'g-lab', group_name: 'test-lab', sink: 'terminal.send', name_pattern: 'lab/*', server_id: 'srv-1',
  expires_at: '2027-01-05 00:00:00', created_by: 'user-1', created_at: '2026-12-22 00:00:00',
}];

let deps: SecretToolDeps;
beforeEach(() => {
  deps = {
    create: vi.fn(async () => meta),
    list: vi.fn(async () => [meta]),
    listMyGroups: vi.fn(async () => myGroups),
    update: vi.fn(async () => meta),
    remove: vi.fn(async () => meta),
    removeInstance: vi.fn(async () => ({ instance: 'lab-a', deleted: 2, skipped: 1 })),
    share: vi.fn(async () => grouped),
    listStandingGrants: vi.fn(async () => standing),
  };
});

function tool(name: string) {
  const found = secretTools().find(t => t.coreName === name);
  if (!found) throw new Error(`missing ${name}`);
  return found;
}

describe('secret MCP tools', () => {
  it('exposes generate, list, my groups, change expiry, share with a group, my standing grants, delete and delete an instance', () => {
    expect(secretTools().map(t => t.name)).toEqual([
      'secret_generate', 'secret_list', 'secret_groups', 'secret_update', 'secret_share',
      'secret_standing_grants_list', 'secret_delete', 'secret_delete_instance',
    ]);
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

  it('passes use_group through and tells agents that an API key can share only with its own group', async () => {
    const generate = tool('secret_generate');
    expect(generate.description).toContain('An API key can share a secret only with a group it belongs to.');
    expect(generate.inputSchema.properties?.use_group).toMatchObject({ type: 'string' });
    const result = await callSecretTool({ auth: user }, generate, { name: 'vm/test/one', server_id: 'srv-1', use_group: 'test-lab' }, deps);
    expect(result.isError).toBeUndefined();
    expect(deps.create).toHaveBeenCalledWith(expect.objectContaining({ serverId: 'srv-1', useGroup: 'test-lab' }));
  });

  it('lists my groups and the shared secrets I can use, never a value', async () => {
    const groups = tool('secret_groups');
    expect(groups.inputSchema).toEqual({ type: 'object', properties: {}, additionalProperties: false });
    expect(groups.annotations?.readOnlyHint).toBe(true);
    expect(groups.description).toContain("Use a group name with secret_generate's use_group or secret_share.");
    const result = await callSecretTool({ auth: apiKey }, groups, {}, deps);
    expect(result.isError).toBeUndefined();
    expect(deps.listMyGroups).toHaveBeenCalledWith(apiKey);
    expect(result.structuredContent).toEqual(myGroups);
    expect(result.content[0].text).toContain('test-lab');
    expect(result.content[0].text).toContain('vm/test/one');
    expect(result.content[0].text).toContain('via test-lab');
    expect(JSON.stringify(result)).not.toContain('Zq7');
  });

  it('says so when the caller has no groups or shared secrets', async () => {
    vi.mocked(deps.listMyGroups).mockResolvedValueOnce({ groups: [], secrets: [] });
    const result = await callSecretTool({ auth: user }, tool('secret_groups'), {}, deps);
    expect(result.isError).toBeUndefined();
    expect(result.content[0].text).toContain('You do not belong to any permission group.');
    expect(result.content[0].text).toContain('No group-shared secrets you can use.');
    expect(result.structuredContent).toEqual({ groups: [], secrets: [] });
  });

  it('shares and unshares through secret_share, never returning a value', async () => {
    const share = tool('secret_share');
    expect(share.title).toBe('Secrets: share with a group');
    expect(share.description).toContain('An API key can share a secret only with a group it belongs to.');
    expect(share.inputSchema.required).toEqual(['name', 'group']);

    const shared = await callSecretTool({ auth: user }, share, { name: 'vm/test/one', group: 'test-lab' }, deps);
    expect(shared.isError).toBeUndefined();
    expect(deps.share).toHaveBeenCalledWith('vm/test/one', 'test-lab', user, undefined);
    expect(shared.structuredContent).toMatchObject({ name: 'vm/test/one', use_by: 'group', use_group: { id: 'g-lab', name: 'test-lab' } });
    expect(shared.content[0].text).toContain('Shared secret vm/test/one with the group test-lab');

    const unshared = await callSecretTool({ auth: user }, share, { name: 'vm/test/one', group: null }, deps);
    expect(unshared.isError).toBeUndefined();
    expect(deps.share).toHaveBeenLastCalledWith('vm/test/one', null, user, undefined);
    expect(unshared.content[0].text).toContain('Stopped sharing secret vm/test/one');
    expect(JSON.stringify([shared, unshared])).not.toContain('Zq7');
  });

  it('rejects a missing or invalid group before calling the store', async () => {
    for (const args of [{ name: 'vm/test/one' }, { name: 'vm/test/one', group: '' }, { name: 'vm/test/one', group: 7 }]) {
      const result = await callSecretTool({ auth: user }, tool('secret_share'), args as Record<string, unknown>, deps);
      expect(result.isError).toBe(true);
    }
    expect(deps.share).not.toHaveBeenCalled();
  });

  it('passes a share refusal through as text only', async () => {
    vi.mocked(deps.share).mockRejectedValue(new Error('An API key can share a secret only with a group it belongs to'));
    const result = await callSecretTool({ auth: apiKey }, tool('secret_share'), { name: 'vm/test/one', group: 'test-lab' }, deps);
    expect(result.isError).toBe(true);
    expect(result.content[0].text).toBe('An API key can share a secret only with a group it belongs to');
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

  it('documents who may change expiry and accepts hours or null', async () => {
    const update = tool('secret_update');
    expect(update.title).toBe('Secrets: change expiry');
    expect(update.description).toContain('secret you created');
    expect(update.description).toContain('Manage and reveal secrets');
    expect(update.inputSchema.required).toEqual(['name', 'expires_in_hours']);

    const set = await callSecretTool({ auth: user }, update, { name: 'vm/test/one', expires_in_hours: 24 }, deps);
    expect(set.isError).toBeUndefined();
    expect(deps.update).toHaveBeenCalledWith('vm/test/one', 24, user, undefined);
    expect(JSON.stringify(set)).not.toContain('Zq7');

    const remove = await callSecretTool({ auth: user }, update, { name: 'vm/test/one', expires_in_hours: null }, deps);
    expect(remove.isError).toBeUndefined();
    expect(deps.update).toHaveBeenLastCalledWith('vm/test/one', null, user, undefined);
  });

  it('rejects a missing or invalid expiry update before calling the store', async () => {
    for (const args of [
      { name: 'vm/test/one' },
      { name: 'vm/test/one', expires_in_hours: 0 },
      { name: 'vm/test/one', expires_in_hours: 8761 },
      { name: 'vm/test/one', expires_in_hours: 1.5 },
      { name: 'vm/test/one', expires_in_hours: 'x' },
    ]) {
      const result = await callSecretTool({ auth: user }, tool('secret_update'), args, deps);
      expect(result.isError).toBe(true);
    }
    expect(deps.update).not.toHaveBeenCalled();
  });

  it('shows expired secrets with their purge date in the list text', async () => {
    const expired: SecretMeta = {
      ...meta, expires_at: '2026-12-01T00:00:00Z', expired: true, purge_at: '2026-12-08T00:00:00Z',
    };
    vi.mocked(deps.list).mockResolvedValue([expired]);
    const result = await callSecretTool({ auth: user }, tool('secret_list'), {}, deps);
    expect(result.content[0].text).toContain('expired 2026-12-01T00:00:00Z, deleted after 2026-12-08T00:00:00Z');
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

  it('lists only the standing grants of my groups, read-only', async () => {
    const list = tool('secret_standing_grants_list');
    expect(list.title).toBe('Secrets: my standing grants');
    expect(list.annotations?.readOnlyHint).toBe(true);
    expect(list.inputSchema).toEqual({ type: 'object', properties: {}, additionalProperties: false });

    const result = await callSecretTool({ auth: apiKey }, list, {}, deps);
    expect(result.isError).toBeUndefined();
    expect(deps.listStandingGrants).toHaveBeenCalledWith(apiKey);
    expect(result.structuredContent).toEqual({ grants: standing });
    expect(result.content[0].text).toContain('test-lab');
    expect(result.content[0].text).toContain('terminal.send');
    expect(result.content[0].text).toContain('lab/*');
    expect(result.content[0].text).toContain('expires 2027-01-05 00:00:00');
  });

  it('has no tool to create or delete a standing grant', () => {
    const names = secretTools().map(t => t.name);
    expect(names.filter(n => n.includes('standing'))).toEqual(['secret_standing_grants_list']);
  });

  it('passes the instance label through secret_generate and shows it in secret_list', async () => {
    const generate = tool('secret_generate');
    expect(generate.inputSchema.properties?.instance).toMatchObject({ type: 'string', pattern: '^[a-z0-9][a-z0-9._-]{0,63}$', maxLength: 64 });
    expect(generate.description).toContain('secret_delete_instance');
    const created = await callSecretTool({ auth: user }, generate, { name: 'vm/test/one', server_id: 'srv-1', instance: 'lab-a' }, deps);
    expect(created.isError).toBeUndefined();
    expect(deps.create).toHaveBeenCalledWith(expect.objectContaining({ instance: 'lab-a' }));

    vi.mocked(deps.list).mockResolvedValueOnce([labelled]);
    const list = await callSecretTool({ auth: user }, tool('secret_list'), {}, deps);
    expect(deps.list).toHaveBeenCalledWith(user, { instance: undefined });
    expect(list.content[0].text).toContain('instance lab-a');
    expect(JSON.stringify(list)).not.toContain('"value"');
  });

  it('lists only one instance when secret_list gets an instance', async () => {
    vi.mocked(deps.list).mockResolvedValueOnce([labelled]);
    const result = await callSecretTool({ auth: user }, tool('secret_list'), { instance: 'lab-a' }, deps);
    expect(result.isError).toBeUndefined();
    expect(deps.list).toHaveBeenCalledWith(user, { instance: 'lab-a' });
    expect(result.structuredContent).toEqual({ secrets: [labelled] });
  });

  it('requires confirm: true and an instance before deleting an instance', async () => {
    const noConfirm = await callSecretTool({ auth: user }, tool('secret_delete_instance'), { instance: 'lab-a' }, deps);
    expect(noConfirm.isError).toBe(true);
    expect(deps.removeInstance).not.toHaveBeenCalled();

    const noInstance = await callSecretTool({ auth: user }, tool('secret_delete_instance'), { confirm: true }, deps);
    expect(noInstance.isError).toBe(true);
    expect(deps.removeInstance).not.toHaveBeenCalled();
  });

  it('deletes an instance and reports counts only', async () => {
    const deleteInstance = tool('secret_delete_instance');
    expect(deleteInstance.title).toBe("Secrets: delete an instance's secrets");
    expect(deleteInstance.inputSchema.required).toEqual(['instance']);
    expect(deleteInstance.annotations?.destructiveHint).toBe(true);

    const result = await callSecretTool({ auth: user }, deleteInstance, { instance: 'lab-a', confirm: true }, deps);
    expect(result.isError).toBeUndefined();
    expect(deps.removeInstance).toHaveBeenCalledWith('lab-a', user, undefined);
    expect(result.structuredContent).toEqual({ instance: 'lab-a', deleted: 2, skipped: 1 });
    expect(result.content[0].text).toContain('Deleted 2 secret(s) labelled lab-a.');
    expect(result.content[0].text).toContain('1 secret(s) were left in place because you may not delete them.');
  });
});
