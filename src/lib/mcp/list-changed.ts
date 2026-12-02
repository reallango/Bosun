/**
 * Server-pushed `notifications/tools/list_changed` for the MCP endpoint.
 *
 * POSTs stay stateless: every request builds its tools from the current catalog. A client that holds the standalone GET
 * stream open is told when that catalog changes, so it can list tools again instead of reconnecting. The stream lives
 * in this process, so only this node can notify it; the fingerprint is read from the database so a change made through
 * another node (or by a rolling update) is noticed by the poll that runs while at least one stream is open.
 */
import crypto from 'crypto';
import { rqlite, rowsToObjects } from '@/lib/db/rqlite-client';
import { bosunVersion } from '@/lib/update/version';
import { WIDGET_API_LEVEL } from '@/lib/widgets/api-level';

/** Open streams one principal may hold (a client that reconnects without closing the old stream stays under it). */
export const MAX_STREAMS_PER_PRINCIPAL = 4;
/** Open streams one node serves; extra streams are refused rather than exhausting memory. */
export const MAX_STREAMS_PER_NODE = 200;
/** SSE comment interval: shorter than the 60 s idle timeout of common proxies (nginx, Cloudflare). */
export const STREAM_KEEP_ALIVE_MS = 25_000;
/** How often the database is checked for a catalog change made through another node. */
export const CATALOG_POLL_MS = 30_000;
/** Bursts of changes (an install writes many rows) become one notification. */
export const CATALOG_COALESCE_MS = 2_000;

export interface CatalogStream {
  principal: string;
  send: () => void | Promise<void>;
}

interface CatalogNotifierState {
  streams: Set<CatalogStream>;
  pollTimer: ReturnType<typeof setInterval> | null;
  coalesceTimer: ReturnType<typeof setTimeout> | null;
  lastFingerprint: string | null;
  checking: boolean;
  checkAgain: boolean;
}

// Next.js gives each route its own module instance; the /api/mcp route owns the streams, so the state that must be
// shared with an install made through the MCP route itself lives on globalThis (as the DB client and terminal manager do).
const g = globalThis as unknown as { __bosunMcpCatalog?: CatalogNotifierState };
function notifier(): CatalogNotifierState {
  return g.__bosunMcpCatalog ?? (g.__bosunMcpCatalog = {
    streams: new Set<CatalogStream>(),
    pollTimer: null,
    coalesceTimer: null,
    lastFingerprint: null,
    checking: false,
    checkAgain: false,
  });
}

/**
 * A cheap hash of everything that decides which tools exist and what their schemas are: the Bosun build, the widget API
 * level, and each installed package's identity, version and content plus its widget types' enabled state and names.
 * Grants are deliberately absent: since the list no longer depends on the caller, approving one changes no tool.
 */
export async function catalogFingerprint(): Promise<string | null> {
  try {
    const [packages, widgets] = await Promise.all([
      rqlite.query('SELECT id, version, content_hash FROM widget_packages ORDER BY id'),
      rqlite.query('SELECT type, display_name, enabled FROM custom_widgets WHERE package_id IS NOT NULL ORDER BY type'),
    ]);
    const version = bosunVersion();
    const input = {
      bosun: version.commit === 'unknown' ? version.version : version.commit,
      api: WIDGET_API_LEVEL,
      packages: rowsToObjects(packages).map(row => [row.id, row.version, row.content_hash]),
      widgets: rowsToObjects(widgets).map(row => [row.type, row.display_name, Number(row.enabled)]),
    };
    return crypto.createHash('sha256').update(JSON.stringify(input)).digest('hex').slice(0, 16);
  } catch {
    // No database yet (startup, a node without a leader): no baseline, so no false notification.
    return null;
  }
}

export type CatalogStreamRegistration =
  | { ok: true; release: () => void }
  | { ok: false; reason: 'principal' | 'node' };

/** Register an open stream, or refuse it when the per-principal or per-node cap is reached. */
export function addCatalogStream(principal: string, send: () => void | Promise<void>): CatalogStreamRegistration {
  const state = notifier();
  if (state.streams.size >= MAX_STREAMS_PER_NODE) return { ok: false, reason: 'node' };
  let mine = 0;
  state.streams.forEach(stream => { if (stream.principal === principal) mine++; });
  if (mine >= MAX_STREAMS_PER_PRINCIPAL) return { ok: false, reason: 'principal' };

  // The first stream starts from the current catalog: that client lists tools as it connects, so a change that
  // happened while no stream was open needs no notification.
  if (state.streams.size === 0) state.lastFingerprint = null;
  const stream: CatalogStream = { principal, send };
  state.streams.add(stream);
  startPolling();
  if (state.lastFingerprint === null) void checkCatalog();

  let released = false;
  return {
    ok: true,
    release() {
      if (released) return;
      released = true;
      state.streams.delete(stream);
      if (state.streams.size === 0) stopPolling();
    },
  };
}

export function catalogStreamStats(): { total: number; principals: number } {
  const state = notifier();
  return { total: state.streams.size, principals: new Set(Array.from(state.streams).map(s => s.principal)).size };
}

/** A package was installed, upgraded, removed or toggled in this process: check the catalog soon. */
export function markCatalogChanged(): void {
  const state = notifier();
  if (state.streams.size === 0 || state.coalesceTimer) return;
  state.coalesceTimer = setTimeout(() => {
    state.coalesceTimer = null;
    void checkCatalog();
  }, CATALOG_COALESCE_MS);
  state.coalesceTimer.unref?.();
}

/** Read the fingerprint and notify every open stream when it differs from the last one broadcast. */
export async function checkCatalog(): Promise<void> {
  const state = notifier();
  if (state.checking) {
    state.checkAgain = true;
    return;
  }
  state.checking = true;
  try {
    const fingerprint = await catalogFingerprint();
    if (fingerprint === null) return;
    const previous = state.lastFingerprint;
    state.lastFingerprint = fingerprint;
    if (previous === null || previous === fingerprint) return;
    for (const stream of Array.from(state.streams)) {
      try {
        await stream.send();
      } catch {
        // A closed stream removes itself through its abort handler; one failure must not stop the others.
      }
    }
  } finally {
    state.checking = false;
    if (state.checkAgain) {
      state.checkAgain = false;
      void checkCatalog();
    }
  }
}

function startPolling(): void {
  const state = notifier();
  if (state.pollTimer) return;
  state.pollTimer = setInterval(() => void checkCatalog(), CATALOG_POLL_MS);
  state.pollTimer.unref?.();
}

function stopPolling(): void {
  const state = notifier();
  if (state.pollTimer) clearInterval(state.pollTimer);
  state.pollTimer = null;
  if (state.coalesceTimer) clearTimeout(state.coalesceTimer);
  state.coalesceTimer = null;
}

/** Drop all streams and timers (tests only). */
export function resetCatalogNotificationsForTests(): void {
  const state = notifier();
  state.streams.clear();
  stopPolling();
  state.lastFingerprint = null;
  state.checking = false;
  state.checkAgain = false;
}
