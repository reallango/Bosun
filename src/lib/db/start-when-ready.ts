/**
 * Run `start` once the database is initialised, retrying the initialisation until it works.
 *
 * `ensureDatabase()` clears its cached promise when it fails, so the next caller retries. Code that only reacts to the
 * FIRST call (the engines started from `instrumentation.ts`) would therefore never run if that call failed, even though
 * later requests make the database healthy: a node that boots while its cluster peers are down stayed without its
 * schedule, reachability and update engines until it was restarted. This helper keeps retrying with a growing pause.
 */
export async function startWhenDatabaseReady(
  ensure: () => Promise<void>,
  start: () => Promise<void>,
  options: {
    sleep?: (ms: number) => Promise<void>;
    log?: (message: string, error: unknown) => void;
    maxPauseMs?: number;
  } = {},
): Promise<void> {
  const sleep = options.sleep ?? ((ms: number) => new Promise<void>(resolve => setTimeout(resolve, ms)));
  const log = options.log ?? ((message: string, error: unknown) => console.error(message, error));
  const maxPauseMs = options.maxPauseMs ?? 60_000;
  for (let attempt = 1; ; attempt++) {
    try {
      await ensure();
      break;
    } catch (err) {
      log('[db] initialisation failed; will retry:', err);
      await sleep(Math.min(maxPauseMs, 5_000 * attempt));
    }
  }
  await start();
}
