import fs from 'fs';
import os from 'os';
import { rqlite } from '@/lib/db/rqlite-client';
import { getConfig, setConfig } from '@/lib/db/migrations';
import { effectiveClusterConfig } from '@/lib/cluster/config';
import { DOCKER } from '@/lib/docker/cli';
import { runOnServerId } from '@/lib/ssh/connection-pool';
import { familyOf } from '@/lib/widgets/runtime/platform-ids';
import type { HostMissReason } from './node-host-reason';

/**
 * Which managed server is this Bosun node's container running on?
 *
 * Wake-on-LAN packets must leave from the target's L2 segment. In a
 * multi-node setup each Bosun node sends them over SSH from the host its own
 * container runs on, which is online by definition (the node is running), not
 * from some fixed server that may be down.
 *
 * Resolution: an explicit mapping for this node (app_config
 * `wol.node_host.<NODE_NAME>`) wins. Otherwise, if this process runs in a Docker container, the host is found by
 * asking each
 * managed Linux server whether its Docker daemon has it (`docker inspect <our id>`). Not in a container: no host.
 */

export function nodeName(): string {
  // The rqlite node id (UI cluster settings over NODE_NAME), so WoL mappings
  // follow the node even when its id was set from the UI.
  return String(effectiveClusterConfig().node_id || os.hostname()).trim();
}

function mappingKey(node = nodeName()): string {
  return `wol.node_host.${node.replace(/[^A-Za-z0-9_.-]/g, '_')}`;
}

/** Docker container IDs this process could be running in (full and short). */
export function ownContainerIds(): string[] {
  const ids = new Set<string>();
  for (const file of ['/proc/self/mountinfo', '/proc/self/cgroup']) {
    try {
      const text = fs.readFileSync(file, 'utf8');
      for (const m of Array.from(text.matchAll(/(?:containers\/|docker[-/])([0-9a-f]{64})/g))) ids.add(m[1]);
    } catch { /* not Linux or not readable */ }
  }
  const host = os.hostname();
  if (/^[0-9a-f]{12}$/.test(host)) ids.add(host);
  return Array.from(ids);
}

/** Does `docker inspect <short id>` output (the full container id) belong to one of our container ids? Pure (tested). */
export function matchInspectOutput(ids: string[], stdout: string): boolean {
  const full = stdout.trim().split(/\s+/)[0] || '';
  if (!/^[0-9a-f]{64}$/.test(full)) return false;
  return ids.some(id => full.startsWith(id.slice(0, 12)));
}

const g = globalThis as unknown as {
  __bosunNodeHost?: { at: number; serverId: string | null; reason: HostMissReason | null };
  __bosunNodeHostQueue?: { running?: Promise<HostLookup>; queued?: Promise<HostLookup> };
};
const FOUND_TTL_MS = 10 * 60 * 1000;
const MISS_TTL_MS = 2 * 60 * 1000;

export interface HostLookupOptions {
  /** A new SSH sign-in for every probe (a re-check after a group change must not reuse an old session). */
  fresh?: boolean;
  /**
   * When a lookup is already running, run one more after it and return that answer instead of sharing the old one.
   * Further callers share the one queued lookup, so repeated clicks cannot pile up SSH probes.
   */
  queue?: boolean;
}

/** What one server answered about our container. */
type HostProbe = 'found' | 'asked' | 'no_docker' | 'no_access' | 'unreachable';

/**
 * The command that asks one server whether its Docker daemon has our container. The exit code says what happened,
 * so nothing but the container id can ever be read as an answer:
 * 0 = Docker answered (stdout is the full id), 2 = Docker works but this container is not there,
 * 3 = no Docker on this host (normal), 4 = Docker is installed but this account may not use it,
 * 5 = Docker is installed but unusable for another reason (its daemon is not running, ...), which is also a host
 * this container cannot be running on. Anything else (including a lost SSH connection) = the server could not be asked.
 */
function probeCommand(short: string): string {
  return `${DOCKER}
out=$($D inspect --format '{{.Id}}' ${short} 2>/dev/null) && { printf '%s\\n' "$out"; exit 0; }
$D ps >/dev/null 2>&1 && exit 2
command -v docker >/dev/null 2>&1 || exit 3
docker ps 2>&1 >/dev/null | grep -qi 'permission denied' && exit 4
exit 5`;
}

async function probeServer(serverId: string, short: string, ids: string[], fresh = false): Promise<HostProbe> {
  try {
    const out = await runOnServerId(serverId, probeCommand(short), { timeoutMs: 8000, fresh });
    if (out.exitCode === 0) return matchInspectOutput(ids, out.stdout) ? 'found' : 'asked';
    if (out.exitCode === 2 || out.exitCode === 5) return 'asked';
    if (out.exitCode === 3) return 'no_docker';
    if (out.exitCode === 4) return 'no_access';
    return 'unreachable';
  } catch {
    return 'unreachable';
  }
}

export interface HostLookup {
  serverId: string | null;
  /** Why no server was found; null only when one was found. */
  reason: HostMissReason | null;
}

/** The POSIX servers this node could be running on. */
async function candidateServers(): Promise<{ id: string; name: string }[]> {
  // Any POSIX-family OS package may run Docker; the platform id is not assumed to be `linux`.
  const r = await rqlite.query("SELECT id, name, COALESCE(platform, 'linux') FROM servers WHERE ssh_key_id IS NOT NULL ORDER BY name");
  return (r.values || []).filter(v => familyOf(String(v[2])) === 'posix')
    .map(v => ({ id: String(v[0]), name: String(v[1]) }));
}

/**
 * Ask the managed Linux servers which one runs this container: `docker inspect <our container id>` succeeds
 * only on the host whose Docker daemon has it. This does not depend on any widget or on what the poller has
 * stored. The answer is remembered for 10 minutes (2 when nothing was found), since a container rarely moves.
 * A miss also remembers why, so Settings → Updates can tell the user what to do about it.
 */
export async function findNodeHost(ids: string[], opts: HostLookupOptions = {}): Promise<HostLookup> {
  const hit = g.__bosunNodeHost;
  if (hit && Date.now() - hit.at < (hit.serverId ? FOUND_TTL_MS : MISS_TTL_MS)) {
    return { serverId: hit.serverId, reason: hit.reason };
  }
  // One lookup at a time per node: repeated "Check again" clicks, or a boot check racing the update tasks, share it
  // instead of piling SSH probes onto every server. A click that arrives during a lookup asks for one more after it,
  // because the running lookup may have signed in before the change the click was meant to pick up.
  const state = g.__bosunNodeHostQueue ??= {};
  if (!state.running) {
    const lookup = lookupNodeHost(ids, opts).finally(() => { if (state.running === lookup) state.running = undefined; });
    state.running = lookup;
    return lookup;
  }
  if (!opts.queue) return state.running;
  if (state.queued) return state.queued;
  const queued = state.running.catch(() => undefined).then(() => {
    const lookup = lookupNodeHost(ids, opts).finally(() => {
      if (state.running === lookup) state.running = undefined;
      if (state.queued === queued) state.queued = undefined;
    });
    state.running = lookup;
    return lookup;
  });
  state.queued = queued;
  return queued;
}

async function lookupNodeHost(ids: string[], opts: HostLookupOptions = {}): Promise<HostLookup> {
  const short = ids.map(id => id.slice(0, 12)).find(s => /^[0-9a-f]{12}$/.test(s));
  let found: string | null = null;
  const miss: HostMissReason = {};
  if (!short) {
    // No id we could look for, so there is nothing to ask any server: this says nothing about the servers.
    miss.no_container = true;
  } else {
    let candidates: { id: string; name: string }[];
    try {
      candidates = await candidateServers();
    } catch (error) {
      // Not remembered: the next check asks again. The record keeps no error text, only that it failed.
      console.warn('[node-host] could not read the server list:', error instanceof Error ? error.message : error);
      return { serverId: null, reason: { lookup_failed: true } };
    }
    if (!candidates.length) miss.no_candidates = true;
    // A few at a time, so a large fleet is not asked all at once.
    for (let i = 0; i < candidates.length && !found; i += 6) {
      const batch = candidates.slice(i, i + 6);
      const results = await Promise.all(batch.map(async c => ({ c, probe: await probeServer(c.id, short, ids, opts.fresh) })));
      for (const { c, probe } of results) {
        if (probe === 'found') { found ??= c.id; continue; }
        if (probe === 'asked') miss.asked = (miss.asked ?? 0) + 1;
        else if (probe === 'no_docker') miss.no_docker = (miss.no_docker ?? 0) + 1;
        else if (probe === 'no_access') (miss.no_access ??= []).push(c.name);
        else (miss.unreachable ??= []).push(c.name);
      }
    }
  }
  const reason = found ? null : miss;
  g.__bosunNodeHost = { at: Date.now(), serverId: found, reason };
  return { serverId: found, reason };
}

/** Forget the remembered answer (after changing mappings or when asked to look again). */
export function forgetDetectedNodeHost(): void {
  g.__bosunNodeHost = undefined;
}

/**
 * The managed server this Bosun node's container runs on, and why when it found none.
 * The managed servers are asked directly (nothing depends on a widget or on what the poller has stored).
 */
export async function detectNodeHostWithReason(opts: HostLookupOptions = {}): Promise<HostLookup> {
  const ids = ownContainerIds();
  // Not in a container: there is no host to find, and self-update cannot replace a container that is not there.
  if (!ids.length) return { serverId: null, reason: { no_container: true } };
  return await findNodeHost(ids, opts);
}

/**
 * The managed server this Bosun node's container runs on, or null (not in a container, or not found).
 */
export async function detectNodeHost(): Promise<string | null> {
  return (await detectNodeHostWithReason()).serverId;
}

export async function getNodeHostMapping(): Promise<string | null> {
  return (await getConfig(mappingKey())) || null;
}

export async function setNodeHostMapping(serverId: string | null): Promise<void> {
  await setConfig(mappingKey(), serverId || '');
}

export type WolSenderMode = 'auto' | 'local_server' | 'container';

export interface WolSender {
  mode: WolSenderMode;
  /** Server to send from over SSH; null = send from the container. */
  serverId: string | null;
  source: 'mapping' | 'detected' | 'local_server' | null;
}

/** Decide where magic packets are sent from, for this node. */
export async function resolveWolSender(): Promise<WolSender> {
  const raw = (await getConfig('wol.sender')) || 'auto';
  const mode: WolSenderMode = raw === 'local_server' || raw === 'container' ? raw : 'auto';
  if (mode === 'container') return { mode, serverId: null, source: null };
  if (mode === 'local_server') {
    const id = await getConfig('wol.local_server_id');
    return { mode, serverId: id || null, source: id ? 'local_server' : null };
  }
  const mapped = await getNodeHostMapping();
  if (mapped) return { mode, serverId: mapped, source: 'mapping' };
  const detected = await detectNodeHost().catch(() => null);
  return { mode, serverId: detected, source: detected ? 'detected' : null };
}
