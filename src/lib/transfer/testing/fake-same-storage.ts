import { FakePort, type FakeNode } from './fake-port';

/** Two server entries that reach one storage: the destination port reads and writes the source's own tree. */
export function oneStorage(source: FakePort, destination: FakePort): void {
  (destination as unknown as { nodes: Map<string, FakeNode> }).nodes = source.nodes;
}

/**
 * An overwrite through two entries over one storage writes the same file. A live transfer with the verified-rename
 * overwrite path reads the source before replacing it, so the copy verifies and the source's time is unchanged. Model
 * that outcome: keep the target's old modified time when its upload finishes.
 */
export function preserveOverwriteMtime(port: FakePort): void {
  const original: FakePort['openUpload'] = port.openUpload.bind(port);
  port.openUpload = async (...args) => {
    const target = port.join(args[0], args[1]);
    const before = port.nodes.get(target);
    const previous = before?.kind === 'file' ? before.modified : undefined;
    const session = await original(...args);
    if (previous === undefined) return session;
    const done = session.done.bind(session);
    session.done = async () => {
      const result = await done();
      if (result.ok && !result.skipped) {
        const node = port.nodes.get(target);
        if (node) node.modified = previous;
      }
      return result;
    };
    return session;
  };
}
