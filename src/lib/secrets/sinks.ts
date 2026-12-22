/**
 * The sink allowlist and what a grant-only sink needs before a secret may use it. Kept apart from `store.ts` so the
 * standing-grant module (which decides the same question for automation) can share the policy without a cycle.
 */

/**
 * The fixed sink allowlist. Adding one is a deliberate security decision: the sink's output must not be readable
 * back by the caller. A console can be read back by whoever controls it, but the value is already inside that VM;
 * a command, file, URL or stack env can be read back by the AI itself, so those are refused. `server.login` keeps the value in memory for the provisioning SSH login only: it never reaches a
 * response, job log, audit detail or stored record, so the caller cannot read it back. `vm.cloud_init` hashes the value into a new VM's login, so the VM gets a hash and the
 * value is never stored there in a readable form.
 */
export const SECRET_SINKS = Object.freeze(['display.type', 'terminal.send', 'server.login', 'vm.cloud_init'] as const);
export type SecretSink = (typeof SECRET_SINKS)[number];

/** Sinks every new secret may use. */
export const DEFAULT_SECRET_SINKS: readonly SecretSink[] = Object.freeze(['display.type', 'server.login', 'vm.cloud_init'] as SecretSink[]);

/**
 * Sinks that are off until a person grants them for a limited time. A shell session can read a typed value back
 * (history, `echo`, an editor), so `terminal.send` also needs the terminal to be sitting at a password prompt and masks
 * the value in everything it returns (see `src/lib/terminal/mcp-sessions.ts`). The grant is stored in `allowed_sinks`
 * as `<sink>@<ISO expiry>`, so the column keeps its shape and older versions simply ignore the entry.
 */
export const GRANT_ONLY_SINKS: readonly SecretSink[] = Object.freeze(['terminal.send'] as SecretSink[]);
export const SINK_GRANT_MAX_HOURS = 24;

export interface SinkGrant { sink: string; expires_at: string }

export function isGrantOnlySink(value: unknown): value is SecretSink {
  return typeof value === 'string' && (GRANT_ONLY_SINKS as readonly string[]).includes(value);
}

/** The time-limited grants in a row's sink list that have not run out. */
export function activeSinkGrants(sinks: readonly string[], nowMs: number = Date.now()): SinkGrant[] {
  const out: SinkGrant[] = [];
  for (const entry of sinks) {
    const at = entry.indexOf('@');
    if (at < 1) continue;
    const sink = entry.slice(0, at);
    const until = Date.parse(entry.slice(at + 1));
    if (isGrantOnlySink(sink) && Number.isFinite(until) && until > nowMs) {
      out.push({ sink, expires_at: new Date(until).toISOString() });
    }
  }
  return out;
}

/** Plain sinks plus the grants still in force; an expired or unknown grant is dropped. */
export function effectiveSinks(sinks: readonly string[], nowMs: number = Date.now()): string[] {
  const plain = sinks.filter(s => !s.includes('@') && !isGrantOnlySink(s));
  return [...plain, ...activeSinkGrants(sinks, nowMs).map(g => g.sink)];
}

export function isSecretSink(value: unknown): value is SecretSink {
  return typeof value === 'string' && (SECRET_SINKS as readonly string[]).includes(value);
}
