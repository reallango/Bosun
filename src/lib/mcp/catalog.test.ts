import { describe, expect, it } from 'vitest';
import { CATALOG } from '@/lib/permissions/catalog';
import type { Grant, ServerContext } from '@/lib/permissions/evaluate';
import { widgetAccess } from './catalog';

const servers: ServerContext[] = [
  { id: 's1', groupIds: [] },
  { id: 's2', groupIds: [] },
];
const allow = (permission: string, serverId?: string): Grant => ({
  permission, effect: 'allow', scope: serverId ? { type: 'server', id: serverId } : { type: 'all' },
});
const deny = (permission: string, serverId?: string): Grant => ({
  permission, effect: 'deny', scope: serverId ? { type: 'server', id: serverId } : { type: 'all' },
});
const use = { wholeServerOnly: false };
const seesServers = allow('servers.view');

describe('MCP widget tool access', () => {
  it('lists but does not mark held when nothing is granted', () => {
    expect(widgetAccess([seesServers], servers, CATALOG, 'power.restart', use)).toEqual({ held: false, denied: false });
  });

  it('is held when an allow covers one visible server', () => {
    expect(widgetAccess([seesServers, allow('power.restart', 's1')], servers, CATALOG, 'power.restart', use))
      .toEqual({ held: true, denied: false });
  });

  it('hides a permission explicitly denied on every visible server', () => {
    expect(widgetAccess([seesServers, deny('power.restart')], servers, CATALOG, 'power.restart', use))
      .toEqual({ held: false, denied: true });
  });

  it('does not hide it when the deny covers only one visible server', () => {
    expect(widgetAccess([seesServers, deny('power.restart', 's1')], servers, CATALOG, 'power.restart', use))
      .toEqual({ held: false, denied: false });
  });

  it('never hides anything when the caller sees no server', () => {
    expect(widgetAccess([deny('power.restart')], [], CATALOG, 'power.restart', use))
      .toEqual({ held: false, denied: false });
  });

  it('does not treat a deny limited to a stack/container as a whole-server deny', () => {
    const limited: Grant = { permission: 'power.restart', effect: 'deny', scope: { type: 'all' }, resource: { kind: 'container', name: 'web' } };
    expect(widgetAccess([seesServers, limited], servers, CATALOG, 'power.restart', use))
      .toEqual({ held: false, denied: false });
  });

  it('counts a resource-limited allow for a tool that can act on one resource, but not for a whole-server tool', () => {
    const limited: Grant = { permission: 'power.restart', effect: 'allow', scope: { type: 'all' }, resource: { kind: 'container', name: 'web' } };
    expect(widgetAccess([seesServers, limited], servers, CATALOG, 'power.restart', { wholeServerOnly: false }).held).toBe(true);
    expect(widgetAccess([seesServers, limited], servers, CATALOG, 'power.restart', { wholeServerOnly: true }).held).toBe(false);
  });
});
