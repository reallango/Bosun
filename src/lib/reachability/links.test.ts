import { describe, it, expect, vi, beforeEach } from 'vitest';

vi.mock('@/lib/db/rqlite-client', () => ({
  rowsToObjects: (r: { values?: unknown[] }) => r.values ?? [],
  rqlite: { query: vi.fn() },
}));
import { rqlite } from '@/lib/db/rqlite-client';
import type { ReachabilitySettings } from '@/lib/widgets/runtime/spec-reachability';
import { gateLink } from './links';

const settings: ReachabilitySettings = { screen: 'manage', tab: 'reachability', screenLabel: 'Manage', tabLabel: 'Reachability' };

beforeEach(() => { vi.clearAllMocks(); });

describe('the notice link of a gate', () => {
  it('opens the widget screen and tab the package named, when the server has that widget', async () => {
    vi.mocked(rqlite.query).mockResolvedValue({ values: [{ id: 'w 1' }] } as never);
    expect(await gateLink('s1', 'docker_containers', settings)).toBe('/widgets/w%201/manage?tab=reachability');
    expect(vi.mocked(rqlite.query).mock.calls[0][1]).toEqual(['s1', 'docker_containers']);
  });

  it('falls back to the server page when no such widget exists', async () => {
    vi.mocked(rqlite.query).mockResolvedValue({ values: [] } as never);
    expect(await gateLink('s1', 'docker_containers', settings)).toBe('/servers/s1');
  });

  it('never guesses a screen when the package did not name one', async () => {
    expect(await gateLink('s1', 'docker_containers')).toBe('/servers/s1');
    expect(vi.mocked(rqlite.query)).not.toHaveBeenCalled();
  });
});
