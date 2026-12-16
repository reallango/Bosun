import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { Grant } from './evaluate';
import { levelGrants } from './evaluate';
import type { PermissionDef } from './catalog';

const h = vi.hoisted(() => ({ defs: [] as PermissionDef[], grants: [] as Grant[] }));

vi.mock('@/lib/auth/middleware', () => ({ requireAuth: async () => null, requireUserSession: async () => null }));
vi.mock('./store', () => ({
  registeredPermissionDefs: async () => h.defs,
  serverContext: async (id: string) => ({ id, groupIds: [] }),
  allServerContexts: async () => [{ id: 's1', groupIds: [] }],
  loadGroupGrants: async () => h.grants,
}));
vi.mock('./effective', () => ({
  effectiveGrants: async () => h.grants,
  principalOf: () => ({ kind: 'user', id: 'u1' }),
  serverVisible: async () => true,
}));

import { hasPermission, permissionMap } from './authorize';

const BOOT: PermissionDef = {
  id: 'files.boot', label: 'Read the Unraid flash drive', description: 'Reads /boot through the service account.',
  group: 'Files', source: 'package:files', defaultLevel: 'explicit', risk: 'high', scope: 'server',
};
const NORMAL: PermissionDef = {
  id: 'files.read', label: 'Read files', description: 'Reads file contents.', group: 'Files', source: 'package:files',
  defaultLevel: 'operator', risk: 'medium', scope: 'server',
};
const admin = { userId: 'u1', username: 'admin', role: 'admin' };
const operator = { userId: 'u2', username: 'op', role: 'operator' };

beforeEach(() => {
  h.defs = [BOOT, NORMAL];
  h.grants = levelGrants('admin', h.defs);
});

describe('an explicit-only permission', () => {
  it('is not held by Full access without a grant', async () => {
    expect(await hasPermission(admin, 'files.boot', 's1')).toBe(false);
    expect(await hasPermission(admin, 'files.read', 's1')).toBe(true);
    expect((await permissionMap(admin))['files.boot']).toBeUndefined();
    expect((await permissionMap(admin))['files.read']).toBe('*');
  });

  it('is held by Full access once a group grants it, on the granted servers only', async () => {
    h.grants = [...levelGrants('admin', h.defs), { permission: 'files.boot', scope: { type: 'all' } }];
    expect(await hasPermission(admin, 'files.boot', 's1')).toBe(true);
    expect((await permissionMap(admin))['files.boot']).toBe('*');

    h.grants = [...levelGrants('admin', h.defs), { permission: 'files.boot', scope: { type: 'server', id: 's1' } }];
    expect(await hasPermission(admin, 'files.boot', 's1')).toBe(true);
    expect((await permissionMap(admin))['files.boot']).toEqual(['s1']);
  });

  it('is held by a lower level only through a grant', async () => {
    h.grants = levelGrants('operator', h.defs);
    expect(await hasPermission(operator, 'files.boot', 's1')).toBe(false);
    h.grants = [...h.grants, { permission: 'files.boot', scope: { type: 'all' } }];
    expect(await hasPermission(operator, 'files.boot', 's1')).toBe(true);
  });

  it('refuses an unknown permission even for Full access', async () => {
    expect(await hasPermission(admin, 'nope.nothing', 's1')).toBe(false);
  });
});
