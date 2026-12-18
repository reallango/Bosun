import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { ActionSpec, PostSpec } from './spec';
import type { ScriptSpec } from './spec-v2';
import type { LoadedSpec } from './execute';

const query = vi.fn();
const runScript = vi.fn();
const loadShellTarget = vi.fn();

vi.mock('@/lib/db/rqlite-client', () => ({
  rqlite: { query: (...args: unknown[]) => query(...args) },
  rowsToObjects: (rows: unknown[]) => rows,
}));
vi.mock('@/lib/widgets/runtime/execute', () => ({
  runScript: (...args: unknown[]) => runScript(...args),
  RuntimeError: class RuntimeError extends Error {},
}));
vi.mock('@/lib/ssh/shell-target', () => ({
  loadShellTarget: (...args: unknown[]) => loadShellTarget(...args),
}));

import { actionResultTouched, appendPostMessage, MAX_POST_TOUCHED, postSettings, runPostStep } from './post-step';

const script: ScriptSpec = {
  as: 'service', timeoutSec: 120,
  params: {
    ownershipMode: { type: 'string', maxLength: 16, values: ['auto', 'off', 'custom'], default: 'auto' },
    ownerUser: { type: 'string', maxLength: 32, pattern: '^[A-Za-z0-9_.-]{0,32}$', default: '' },
    ownerGroup: { type: 'string', maxLength: 32, pattern: '^[A-Za-z0-9_.-]{0,32}$', default: '' },
    fileMode: { type: 'string', maxLength: 4, pattern: '^(|[0-7]{3,4})$', default: '' },
    dirMode: { type: 'string', maxLength: 4, pattern: '^(|[0-7]{3,4})$', default: '' },
    wrote_as: { type: 'string', maxLength: 8, values: ['shell', 'service'], default: 'shell' },
    write_user: { type: 'string', maxLength: 64, default: '' },
    touched: { type: 'text', maxLength: 524288, maxLines: 4096, default: '' },
    jail: { type: 'string', maxLength: 4096, pattern: '^/.*$', default: '/' },
  },
};

const post: PostSpec = {
  script: 'apply_ownership', as: 'service',
  settings: ['ownershipMode', 'ownerUser', 'ownerGroup', 'fileMode', 'dirMode'],
  when: { any: [
    { field: 'config.ownershipMode', equals: 'custom' },
    { all: [{ field: 'config.ownershipMode', equals: 'auto' }, { field: 'server.os_type', equals: 'unraid' }] },
  ] },
};

const action = { id: 'write', kind: 'script', as: 'shell', post } as unknown as ActionSpec;
const loaded = {
  type: 'files', packageId: 'files',
  spec: { scripts: { apply_ownership: script }, actions: [] }, network: [], credentials: [],
} as unknown as LoadedSpec;

function stored(config: Record<string, unknown>, osType = 'unraid') {
  query.mockImplementation((sql: string) => {
    if (sql.includes('FROM widgets')) return [{ config: JSON.stringify(config) }];
    if (sql.includes('FROM servers')) return [{ id: 's1', os_type: osType }];
    return [];
  });
}

beforeEach(() => {
  query.mockReset();
  runScript.mockReset();
  loadShellTarget.mockReset();
  loadShellTarget.mockResolvedValue({ config: { username: 'bosun-user' } });
});

describe('actionResultTouched', () => {
  it('reads the last result line and keeps only absolute, deduplicated names', () => {
    const stdout = 'progress\n{"touched":["/a","relative","/a","/b",null,42]}\nDONE\n';
    expect(actionResultTouched(stdout)).toEqual({ paths: ['/a', '/b'], truncated: false });
  });

  it('caps a huge list', () => {
    const list = Array.from({ length: MAX_POST_TOUCHED + 3 }, (_, i) => `/p/${i}`);
    expect(actionResultTouched(JSON.stringify({ touched: list }))).toEqual({
      paths: list.slice(0, MAX_POST_TOUCHED), truncated: true,
    });
  });

  it('returns nothing without a touched array', () => {
    expect(actionResultTouched('{"ok":true}')).toEqual({ paths: [], truncated: false });
  });
});

describe('postSettings', () => {
  it('uses stored values and the script default for a missing or empty key', () => {
    expect(postSettings(
      { ownershipMode: 'custom', ownerUser: 'nobody', ownerGroup: '', fileMode: '0660' },
      script, post.settings,
    )).toEqual({ ownershipMode: 'custom', ownerUser: 'nobody', ownerGroup: '', fileMode: '0660', dirMode: '' });
    expect(postSettings({}, script, post.settings)).toEqual({
      ownershipMode: 'auto', ownerUser: '', ownerGroup: '', fileMode: '', dirMode: '',
    });
  });
});

describe('runPostStep', () => {
  it('does not run for a failed action', async () => {
    const result = await runPostStep({ serverId: 's1', loaded, action, success: false, stdout: '{"touched":["/a"]}' });
    expect(result).toBeNull();
    expect(runScript).not.toHaveBeenCalled();
  });

  it('reads the settings server-side; a request parameter cannot override them', async () => {
    stored({ ownershipMode: 'custom', ownerUser: 'nobody', ownerGroup: 'users', fileMode: '0664', dirMode: '0775' });
    runScript.mockResolvedValue({
      success: true, exitCode: 0, stderr: '', stdout: '{"ok":true,"applied":true,"owner":"nobody","group":"users","file_mode":"0664","dir_mode":"0775","files":1,"dirs":0,"changed":1,"message":"Ownership set to nobody:users; permissions files 0664, folders 0775"}\n',
    });
    const result = await runPostStep({
      serverId: 's1', loaded, action, success: true, instanceId: 'w1',
      actionArgs: { jail: '/srv', ownershipMode: 'off', ownerUser: 'root' },
      stdout: '{"touched":["/srv/a"]}\n',
    });
    expect(runScript).toHaveBeenCalledTimes(1);
    const args = runScript.mock.calls[0][3] as Record<string, string>;
    expect(args).toMatchObject({
      ownershipMode: 'custom', ownerUser: 'nobody', ownerGroup: 'users', fileMode: '0664', dirMode: '0775',
      jail: '/srv', wrote_as: 'shell', write_user: 'bosun-user', touched: Buffer.from('/srv/a').toString('base64'),
    });
    expect(args.ownershipMode).not.toBe('off');
    expect(result?.warning).toBeNull();
    expect(result?.message).toContain('Ownership set to nobody:users');
    expect(result?.audit).toMatchObject({ script: 'apply_ownership', owner: 'nobody', group: 'users', file_mode: '0664', dir_mode: '0775', changed: 1 });
  });

  it('reports the account of the variant that actually ran', async () => {
    stored({ ownershipMode: 'custom', ownerUser: 'nobody' });
    runScript.mockResolvedValue({ success: true, exitCode: 0, stderr: '', stdout: '{"ok":true,"applied":true,"changed":1}\n' });
    await runPostStep({
      serverId: 's1', loaded, action, success: true, as: 'service',
      stdout: '{"touched":["/srv/a"]}\n',
    });
    const args = runScript.mock.calls[0][3] as Record<string, string>;
    expect(args).toMatchObject({ wrote_as: 'service', write_user: '' });
    expect(loadShellTarget).not.toHaveBeenCalled();
  });

  it('uses the stored jail setting, not a wider jail from the action parameters', async () => {
    stored({ ownershipMode: 'custom', jail: '/srv' });
    runScript.mockResolvedValue({ success: true, exitCode: 0, stderr: '', stdout: '{"ok":true,"applied":true,"changed":1}\n' });
    await runPostStep({
      serverId: 's1', loaded, action, success: true,
      actionArgs: { jail: '/' }, stdout: '{"touched":["/srv/a"]}\n',
    });
    expect(runScript.mock.calls[0][3]).toMatchObject({ jail: '/srv' });
  });

  it('honours the condition: auto on a non-Unraid host does not run', async () => {
    stored({}, 'linux');
    const result = await runPostStep({ serverId: 's1', loaded, action, success: true, stdout: '{"touched":["/a"]}' });
    expect(result).toBeNull();
    expect(runScript).not.toHaveBeenCalled();
  });

  it('runs auto on Unraid with the preset defaults', async () => {
    stored({}, 'unraid');
    runScript.mockResolvedValue({ success: true, exitCode: 0, stderr: '', stdout: '{"ok":true,"applied":true,"owner":"nobody","group":"users","file_mode":"0666","dir_mode":"0777","files":1,"dirs":0,"changed":1,"message":"Ownership set to nobody:users"}\n' });
    await runPostStep({ serverId: 's1', loaded, action, success: true, stdout: '{"touched":["/a"]}' });
    expect(runScript.mock.calls[0][3]).toMatchObject({ ownershipMode: 'auto', ownerUser: '', ownerGroup: '', fileMode: '', dirMode: '' });
  });

  it('runs nothing when the action reported no destinations', async () => {
    stored({ ownershipMode: 'custom' });
    const result = await runPostStep({ serverId: 's1', loaded, action, success: true, stdout: '{"ok":true}' });
    expect(result).toBeNull();
    expect(runScript).not.toHaveBeenCalled();
  });

  it('turns a missing sudo or account into a warning, not a failed write', async () => {
    stored({ ownershipMode: 'custom', ownerUser: 'nobody', ownerGroup: 'users' });
    runScript.mockResolvedValue({
      success: true, exitCode: 0, stderr: '',
      stdout: '{"ok":true,"applied":false,"files":1,"dirs":0,"changed":0,"failed":1,"message":"Ownership not changed","warning":"Ownership was not applied: the user \\"nobody\\" does not exist on this host"}\n',
    });
    const result = await runPostStep({ serverId: 's1', loaded, action, success: true, stdout: '{"touched":["/a"]}' });
    expect(result?.warning).toBe('Ownership was not applied: the user "nobody" does not exist on this host');
    expect(result?.message).toBe(result?.warning);
    expect(appendPostMessage('Created file g.txt', result))
      .toBe('Created file g.txt. Ownership was not applied: the user "nobody" does not exist on this host');
    expect(result?.audit).toMatchObject({ script: 'apply_ownership', failed: 1, warning: expect.stringContaining('Ownership was not applied') });
  });

  it('does not drop a warning when the post script reports skipped', async () => {
    stored({ ownershipMode: 'custom', ownerUser: 'ghostuser' });
    runScript.mockResolvedValue({
      success: true, exitCode: 0, stderr: '',
      stdout: JSON.stringify({ ok: true, skipped: true, warning: 'Ownership was not applied: the user "ghostuser" does not exist on this host' }) + '\n',
    });
    const result = await runPostStep({ serverId: 's1', loaded, action, success: true, stdout: '{"touched":["/a"]}' });
    expect(result?.warning).toBe('Ownership was not applied: the user "ghostuser" does not exist on this host');
    expect(appendPostMessage('Created file g.txt', result))
      .toBe('Created file g.txt. Ownership was not applied: the user "ghostuser" does not exist on this host');
  });

  it('turns a crashed post script into a warning', async () => {
    stored({ ownershipMode: 'custom' });
    runScript.mockResolvedValue({ success: false, exitCode: 1, stderr: 'ERROR: chmod failed\n', stdout: '' });
    const result = await runPostStep({ serverId: 's1', loaded, action, success: true, stdout: '{"touched":["/a"]}' });
    expect(result?.warning).toContain('Ownership was not applied: ERROR: chmod failed');
  });
});

describe('appendPostMessage', () => {
  it('adds the post message without a doubled full stop', () => {
    expect(appendPostMessage('Saved a.txt', { message: 'Ownership set to nobody:users', warning: null, audit: {} }))
      .toBe('Saved a.txt. Ownership set to nobody:users');
    expect(appendPostMessage('Saved a.txt.', { message: 'Ownership set', warning: null, audit: {} }))
      .toBe('Saved a.txt. Ownership set');
    expect(appendPostMessage(null, { message: 'Ownership set', warning: null, audit: {} })).toBe('Ownership set');
    expect(appendPostMessage('Saved', null)).toBe('Saved');
  });

  it('shows a missing owner plainly after the action message', () => {
    expect(appendPostMessage('Created file g.txt', {
      message: 'Ownership was not applied: the user "ghostuser" does not exist on this host',
      warning: 'Ownership was not applied: the user "ghostuser" does not exist on this host',
      audit: {},
    })).toBe('Created file g.txt. Ownership was not applied: the user "ghostuser" does not exist on this host');
  });
});
