import { describe, expect, it } from 'vitest';
import { compactAccessView } from './whoami';

const catalog = Array.from({ length: 40 }, (_, i) => ({
  id: `perm.${i}`, label: `Permission ${i}`, description: 'x'.repeat(300), group: 'g', risk: 'low', default_level: 'user', scope: 'server', can_limit_to_stack_or_container: i % 2 === 0, held: i < 30,
}));
const servers = Array.from({ length: 6 }, (_, i) => ({ id: `s${i}`, name: `Server ${i}`, platform: 'linux' }));
const held = Object.fromEntries(catalog.slice(0, 30).map((d, i) => [d.id, i < 20 ? '*' : ['s1', 's2']]));
const requests = Array.from({ length: 20 }, (_, i) => ({
  id: `r${i}`, kind: 'command', status: 'approved', permission: 'exec.service', server_name: 'Game-Bed', summary: 'run a command: ' + 'y'.repeat(2000), created_at: '2026-12-05T00:00:00Z',
  command: { command: 'z'.repeat(3000) }, result: { stdout: 'o'.repeat(3000) },
}));
const view = { principal: { type: 'api_key', id: 'k', name: 'key', level: 'viewer' }, held, limited_grants: [], catalog, servers, requests, how_to_request: { long: 'h'.repeat(5000) } } as never;

describe('compactAccessView', () => {
  const out = compactAccessView(view);

  it('is a fraction of the full view', () => {
    expect(JSON.stringify(view).length).toBeGreaterThan(40000);
    expect(JSON.stringify(out).length).toBeLessThan(8000);
  });
  it('groups what is held instead of repeating it per permission', () => {
    expect(out.held_on_every_server).toHaveLength(20);
    expect(out.held_on_some_servers['perm.25']).toEqual(['s1', 's2']);
  });
  it('keeps permission ids, labels and whether each is held, but not descriptions', () => {
    expect(out.catalog).toHaveLength(40);
    expect(out.catalog[0]).toEqual({ id: 'perm.0', label: 'Permission 0', risk: 'low', held: true, resource_limit: true });
    expect(JSON.stringify(out.catalog)).not.toContain('xxxx');
  });
  it('lists at most ten requests, each as one short line without the command or its output', () => {
    expect(out.requests).toHaveLength(10);
    expect(out.requests[0].summary.length).toBeLessThanOrEqual(161);
    expect(Object.keys(out.requests[0])).not.toContain('command');
    expect(Object.keys(out.requests[0])).not.toContain('result');
  });
});
