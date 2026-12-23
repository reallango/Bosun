import { describe, expect, it } from 'vitest';
import { SameStorageProbe, SameStorageProbeError, type SameStorageProbeOptions } from './same-storage';
import { FakePort, type FakeNode } from './testing/fake-port';

function oneStorage(source: FakePort, destination: FakePort): void {
  (destination as unknown as { nodes: Map<string, FakeNode> }).nodes = source.nodes;
}

function probeFor(source: FakePort, destination: FakePort): SameStorageProbe {
  let sequence = 0;
  const opts: SameStorageProbeOptions = {
    source,
    destination,
    markerName: () => `.bosun-same-storage-test-${++sequence}`,
  };
  return new SameStorageProbe(opts);
}

const markers = (port: FakePort): string[] =>
  Array.from(port.nodes.keys()).filter(key => key.includes('.bosun-same-storage-'));

describe('the same-storage probe', () => {
  it('reports separate directories and removes its marker', async () => {
    const source = new FakePort({ serverId: 'source', initial: { '/a': { kind: 'dir' } } });
    const destination = new FakePort({ serverId: 'destination', initial: { '/b': { kind: 'dir' } } });

    expect(await probeFor(source, destination).sameDirectory('/a', '/b')).toBe(false);
    expect(destination.calls.openUpload).toBe(1);
    expect(markers(source)).toEqual([]);
    expect(markers(destination)).toEqual([]);
  });

  it('reports one storage location and removes its marker', async () => {
    const source = new FakePort({ serverId: 'source', initial: { '/a': { kind: 'dir' }, '/a/file.txt': 'x' } });
    const destination = new FakePort({ serverId: 'destination' });
    oneStorage(source, destination);

    expect(await probeFor(source, destination).sameDirectory('/a', '/a')).toBe(true);
    expect(markers(destination)).toEqual([]);
  });

  it('probes each directory pair once', async () => {
    const source = new FakePort({ serverId: 'source', initial: { '/a': { kind: 'dir' } } });
    const destination = new FakePort({ serverId: 'destination' });
    oneStorage(source, destination);
    const probe = probeFor(source, destination);
    expect(await probe.sameDirectory('/a', '/a')).toBe(true);
    expect(await probe.sameDirectory('/a', '/a')).toBe(true);
    expect(destination.calls.openUpload).toBe(1);
  });

  it('fails closed when the marker cannot be written', async () => {
    const source = new FakePort({ serverId: 'source', initial: { '/a': { kind: 'dir' } } });
    const destination = new FakePort({ serverId: 'destination', initial: { '/a': { kind: 'dir' } }, fail: { upload: true } });

    await expect(probeFor(source, destination).sameDirectory('/a', '/a')).rejects.toBeInstanceOf(SameStorageProbeError);
    expect(markers(destination)).toEqual([]);
  });

  it('fails closed when the source cannot hash the marker, and still removes it', async () => {
    const source = new FakePort({ serverId: 'source', initial: { '/a': { kind: 'dir' } }, fail: { hash: true } });
    const destination = new FakePort({ serverId: 'destination' });
    oneStorage(source, destination);

    await expect(probeFor(source, destination).sameDirectory('/a', '/a')).rejects.toBeInstanceOf(SameStorageProbeError);
    expect(markers(destination)).toEqual([]);
  });

  it('does not claim items when the two roots are different directories', async () => {
    const source = new FakePort({ serverId: 'source', initial: {
      '/root': { kind: 'dir' },
      '/root/a.txt': 'a',
      '/root/sub': { kind: 'dir' },
      '/root/sub/b.txt': 'b',
      '/root/other': { kind: 'dir' },
      '/root/other/c.txt': 'c',
    } });
    const destination = new FakePort({ serverId: 'destination' });
    oneStorage(source, destination);
    destination.addDir('/dest');
    destination.addFile('/dest/a.txt', 'a');
    destination.addDir('/dest/sub');
    destination.addFile('/dest/sub/b.txt', 'b');
    destination.addDir('/dest/other');
    destination.addFile('/dest/other/c.txt', 'c');

    const same = await probeFor(source, destination).findSameItems(
      '/root',
      '/dest',
      [{ rel: 'a.txt' }, { rel: 'sub/b.txt' }, { rel: 'other/c.txt' }],
      ['', 'sub', 'other'],
      'dir',
    );

    // Different roots on the same map are different directories, so nothing may be claimed as the same item.
    expect(Array.from(same.files)).toEqual([]);
    expect(Array.from(same.dirs)).toEqual([]);
  });

  it('uses the direct hash, not a listing, to find the marker', async () => {
    const source = new FakePort({ serverId: 'source', initial: { '/a': { kind: 'dir' } }, fail: { stat: true } });
    const destination = new FakePort({ serverId: 'destination' });
    oneStorage(source, destination);

    expect(await probeFor(source, destination).sameDirectory('/a', '/a')).toBe(true);
    expect(markers(destination)).toEqual([]);
  });

  it('probes only the root pair for a folder with hundreds of subfolders', async () => {
    const dirs = ['', ...Array.from({ length: 300 }, (_, i) => `d${i}`)];
    const initial: Record<string, { kind: 'dir' }> = { '/root': { kind: 'dir' } };
    for (const rel of dirs.slice(1)) initial[`/root/${rel}`] = { kind: 'dir' };
    const source = new FakePort({ serverId: 'source', initial });
    const destination = new FakePort({ serverId: 'destination' });
    oneStorage(source, destination);

    const same = await probeFor(source, destination).findSameItems('/root', '/root', [{ rel: 'a.txt' }], dirs, 'dir');

    expect(destination.calls.openUpload).toBe(1);
    expect(Array.from(same.files)).toEqual(['a.txt']);
    expect(same.dirs.size).toBe(dirs.length);
    expect(markers(destination)).toEqual([]);
  });

  it('finds same names in same directories and skips same-named directories', async () => {
    const source = new FakePort({ serverId: 'source', initial: {
      '/root': { kind: 'dir' }, '/root/a.txt': 'a', '/root/sub': { kind: 'dir' }, '/root/sub/b.txt': 'b',
    } });
    const destination = new FakePort({ serverId: 'destination' });
    oneStorage(source, destination);

    const same = await probeFor(source, destination).findSameItems(
      '/root',
      '/root',
      [{ rel: 'a.txt' }, { rel: 'sub/b.txt' }],
      ['', 'sub'],
      'dir',
    );

    expect(Array.from(same.files).sort()).toEqual(['a.txt', 'sub/b.txt']);
    expect(Array.from(same.dirs).sort()).toEqual(['', 'sub']);
  });
});
