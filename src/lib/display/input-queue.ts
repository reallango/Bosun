/** Serialise one display session's input actions so raw key-down/key-up events cannot overtake each other. */
const queues = new Map<string, Promise<void>>();

export function serializeDisplayInput<T>(sessionId: string, run: () => Promise<T>): Promise<T> {
  const previous = queues.get(sessionId) ?? Promise.resolve();
  const next = previous.catch(() => undefined).then(run);
  const settled = next.then(() => undefined, () => undefined);
  queues.set(sessionId, settled);
  void settled.then(() => {
    if (queues.get(sessionId) === settled) queues.delete(sessionId);
  });
  return next;
}

export function resetDisplayInputQueuesForTests(): void {
  queues.clear();
}
