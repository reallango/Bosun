/**
 * Collects `Server-Timing` metrics for one request, so a slow screen load shows in the browser's network panel
 * which part took the time (auth, db, seal, ...). Durations are measured from the previous mark.
 */
export interface ServerTiming {
  /** Record the time since the previous mark under `name`. */
  mark(name: string): void;
  /** The header value so far, or undefined when nothing was marked. */
  value(): string | undefined;
  /** Add the header to a response (mutates and returns it, so it can wrap a return value). */
  apply<T extends Response>(res: T): T;
}

export function serverTiming(): ServerTiming {
  const parts: string[] = [];
  let at = performance.now();
  return {
    mark(name) {
      const now = performance.now();
      parts.push(`${name};dur=${(now - at).toFixed(1)}`);
      at = now;
    },
    value() {
      return parts.length ? parts.join(', ') : undefined;
    },
    apply(res) {
      const v = parts.length ? parts.join(', ') : undefined;
      if (v) res.headers.set('Server-Timing', v);
      return res;
    },
  };
}
