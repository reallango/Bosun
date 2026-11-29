import { describe, it, expect, vi, beforeEach } from 'vitest';

vi.mock('@/lib/db/rqlite-client', () => ({
  rowsToObjects: (r: { values?: unknown[] }) => r.values ?? [],
  rqlite: { query: vi.fn() },
}));
import { rqlite } from '@/lib/db/rqlite-client';
import { gateLink } from './links';

beforeEach(() => { vi.clearAllMocks(); });

describe('the notice link of a gate', () => {
  it('opens the widget Manage page on the Reachability tab when the server has that widget', async () => {
    vi.mocked(rqlite.query).mockResolvedValue({ values: [{ id: 'w 1' }] } as never);
    expect(await gateLink('s1', 'docker_containers')).toBe('/widgets/w%201/manage?tab=reachability');
    expect(vi.mocked(rqlite.query).mock.calls[0][1]).toEqual(['s1', 'docker_containers']);
  });

  it('falls back to the server page when no such widget exists', async () => {
    vi.mocked(rqlite.query).mockResolvedValue({ values: [] } as never);
    expect(await gateLink('s1', 'docker_containers')).toBe('/servers/s1');
  });
});
