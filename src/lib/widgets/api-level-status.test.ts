import { describe, expect, it } from 'vitest';
import { apiLevelBanner, apiLevelIssues, blockedUpdateFor, installedApiStatus, type ApiPackage } from './api-level-status';

const pkg = (id: string, version: string, requiresApi: number, name = id): ApiPackage => ({ id, name, version, requiresApi });
const cluster = (minimum: number | null, nodes: { id: string; level: number | null }[]) => ({ minimum, nodes });

describe('apiLevelIssues', () => {
  it('counts available packages, newer installed versions and installed packages over this level once per id', () => {
    const installed = [pkg('old', '1.0.0', 10), pkg('over', '1.0.0', 19), pkg('fine', '1.0.0', 18)];
    const remote = [
      pkg('old', '2.0.0', 19),       // newer, too high
      pkg('over', '2.0.0', 20),      // installed over the level already; one issue
      pkg('new', '1.0.0', 20),       // not installed, too high
      pkg('fine', '2.0.0', 18),      // can run
      pkg('old', '0.9.0', 30),       // older than installed, ignored
    ];
    const issues = apiLevelIssues(remote, installed, 18);
    expect(issues.map(i => [i.id, i.kind, i.version])).toEqual([
      ['new', 'available', '1.0.0'],
      ['old', 'update', '2.0.0'],
      ['over', 'installed', '1.0.0'],
    ]);
  });
});

describe('apiLevelBanner', () => {
  it('is null when every package can run', () => {
    expect(apiLevelBanner([pkg('a', '1.0.0', 18)], [pkg('b', '1.0.0', 17)], 18)).toBeNull();
  });

  it('names at most five packages and says how many more', () => {
    const remote = Array.from({ length: 7 }, (_, i) => pkg(`p${i}`, '1.0.0', 19, `Package ${i}`));
    const banner = apiLevelBanner(remote, [], 18);
    expect(banner?.count).toBe(7);
    expect(banner?.more).toBe(2);
    expect(banner?.message).toContain('7 widgets need a newer Bosun');
    expect(banner?.message).toContain('This Bosun supports widget API 18');
    expect(banner?.message).toContain('Package 0 1.0.0 needs 19');
    expect(banner?.message).toContain('Package 4 1.0.0 needs 19');
    expect(banner?.message).not.toContain('Package 5 1.0.0');
    expect(banner?.message).toContain('and 2 more');
  });

  it('words installed packages that cannot run here', () => {
    const banner = apiLevelBanner([], [pkg('gpu', '1.6.0', 19, 'GPU Monitoring')], 18);
    expect(banner?.message).toContain('1 widget needs a newer Bosun');
    expect(banner?.message).toContain('GPU Monitoring 1.6.0 needs 19 (installed but cannot run on this node)');
  });
});

describe('blockedUpdateFor', () => {
  const installed = pkg('gpu', '1.0.0', 18);

  it('returns null when the newer version is not newer or this cluster can run it', () => {
    expect(blockedUpdateFor(installed, pkg('gpu', '1.0.0', 19), 18, cluster(18, []))).toBeNull();
    expect(blockedUpdateFor(installed, pkg('gpu', '2.0.0', 18), 18, cluster(18, [{ id: 'a', level: 18 }]))).toBeNull();
  });

  it('names this node when this Bosun is too old', () => {
    const blocked = blockedUpdateFor(installed, pkg('gpu', '2.0.0', 19), 18, cluster(17, [{ id: 'old', level: 17 }]));
    expect(blocked).toMatchObject({ version: '2.0.0', requiresApi: 19, reason: 'node', node: null });
    expect(blocked?.message).toBe('Update to 2.0.0 needs widget API 19 (this Bosun: 18). Update Bosun.');
  });

  it('names the lagging cluster node when this node is fine', () => {
    const blocked = blockedUpdateFor(installed, pkg('gpu', '2.0.0', 18), 18, cluster(17, [{ id: 'dock-old', level: 17 }]));
    expect(blocked).toMatchObject({ reason: 'cluster', node: { id: 'dock-old', level: 17 } });
    expect(blocked?.message).toBe('Update to 2.0.0 needs widget API 18. Finish updating the cluster (node dock-old is on API 17).');
  });
});

describe('installedApiStatus', () => {
  it('attaches the blocked newer version to the installed package', () => {
    const rows = installedApiStatus(
      [pkg('gpu', '1.0.0', 18, 'GPU Monitoring')],
      [pkg('gpu', '2.0.0', 19, 'GPU Monitoring')],
      18, cluster(18, [{ id: 'node-a', level: 18 }]),
    );
    expect(rows[0]).toMatchObject({ id: 'gpu', requiresApi: 18, blockedUpdate: { version: '2.0.0', reason: 'node' } });
  });
});
