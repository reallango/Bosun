/**
 * The sanitized diagnostics behind Settings-free "Report a bug". Everything here is safe to paste into a public
 * GitHub issue: versions, counts and anonymised node labels. No server name, hostname, address, repository URL,
 * user, container or stack name is included, and the free-form error lines go through `scrub` with every name the
 * server knows.
 *
 * Signed-in users get the basic set (Bosun and the page's widgets); Full access gets the cluster, server, widget
 * and server-error groups too.
 */
import { rqlite, rowsToObjects } from '@/lib/db/rqlite-client';
import { getConfig, getCurrentVersion } from '@/lib/db/migrations';
import { bosunVersion, commitTag } from '@/lib/update/version';
import { WIDGET_API_LEVEL, requiredApiLevel } from '@/lib/widgets/api-level';
import { listNodes, configuredWebPort } from '@/lib/update/nodes';
import { getRollout } from '@/lib/update/rollout';
import { rolloutRunning } from '@/lib/update/rollback';
import { listInstalledPackages, type InstalledPackage } from '@/lib/widgets/package-store';
import { selectedRepository } from '@/lib/widgets/repositories';
import { systemPackages, type SystemPackage } from '@/lib/widgets/system-packages';
import { findAdapter } from '@/lib/os/registry';
import { recentConsoleErrors } from './console-buffer';
import { scrub } from './scrub';
import type {
  ClusterDiagnostics, DiagnosticsReport, ServerDiagnostics, WidgetDiagnostics, WidgetPackageDiagnostics,
} from './types';

const MAX_PAGE_TYPES = 30;
const MAX_REDACT_NAMES = 500;
const MAX_SNAPSHOTS_SCANNED = 200;

const shortCommit = (commit: string | null | undefined): string => {
  const value = String(commit ?? '').trim();
  return /^[0-9a-f]{7,40}$/i.test(value) ? value.slice(0, 7) : 'unknown';
};

function osLabel(value: string): string {
  const id = value.trim().toLowerCase();
  if (!id) return 'Unknown OS';
  const adapter = findAdapter(id);
  if (adapter) return adapter.manifest.name;
  if (id === 'generic') return 'Linux';
  return id.charAt(0).toUpperCase() + id.slice(1);
}

function uniqueTypes(types: readonly string[] | undefined): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const raw of types ?? []) {
    const type = String(raw ?? '').trim();
    if (!type || type.length > 80 || seen.has(type)) continue;
    seen.add(type);
    out.push(type);
    if (out.length >= MAX_PAGE_TYPES) break;
  }
  return out;
}

function versionOfType(type: string, system: SystemPackage[], installed: InstalledPackage[]): string {
  const fromSystem = system.find(p => p.widgetTypes.includes(type));
  if (fromSystem) return fromSystem.version;
  const fromPackage = installed.find(p => p.widgetTypes.includes(type));
  return fromPackage?.version ?? 'unknown';
}

/** Values that look like a name in a Docker snapshot: containers, stacks, services, projects. */
const NAME_KEYS = /^(name|names|container|containers|container_name|containername|stack|stacks|stack_name|stackname|project|projects|service|services|node|nodes)$/i;

function collectNames(value: unknown, into: Set<string>, depth = 0): void {
  if (depth > 4 || into.size >= MAX_REDACT_NAMES) return;
  if (Array.isArray(value)) {
    for (const item of value) collectNames(item, into, depth + 1);
    return;
  }
  if (!value || typeof value !== 'object') return;
  for (const [key, child] of Object.entries(value as Record<string, unknown>)) {
    if (NAME_KEYS.test(key)) {
      const add = (v: unknown) => {
        if (typeof v === 'string' && v.trim() && v.length <= 120 && into.size < MAX_REDACT_NAMES) into.add(v.trim());
      };
      if (Array.isArray(child)) child.forEach(add);
      else add(child);
    }
    collectNames(child, into, depth + 1);
  }
}

/** Every name the server can redact from free-form text: servers, their hostnames, and Docker names. */
export async function knownNames(): Promise<string[]> {
  const names = new Set<string>();
  try {
    for (const row of rowsToObjects(await rqlite.query('SELECT name, hostname FROM servers'))) {
      for (const value of [row.name, row.hostname]) {
        if (typeof value === 'string' && value.trim() && value.length <= 120) names.add(value.trim());
      }
    }
  } catch { /* the report works without names; scrubbing still removes addresses and URLs */ }
  try {
    const rows = rowsToObjects(await rqlite.query(
      "SELECT data FROM host_snapshots WHERE section LIKE 'pkg:docker%' LIMIT ?", [MAX_SNAPSHOTS_SCANNED],
    ));
    for (const row of rows) {
      try { collectNames(JSON.parse(String(row.data ?? 'null')), names); } catch { /* a broken snapshot adds nothing */ }
    }
  } catch { /* optional */ }
  return Array.from(names);
}

async function clusterDiagnostics(): Promise<ClusterDiagnostics> {
  const nodes = await listNodes(await configuredWebPort()).catch(() => []);
  const versions = nodes.map(n => n.version ?? 'unknown');
  const rollout = await getRollout().catch(() => null);
  const running = rollout && rolloutRunning(rollout) ? rollout : null;
  return {
    nodeCount: nodes.length,
    leader: nodes.find(n => n.self)?.leader ?? false,
    nodes: nodes.map((n, index) => ({
      label: `node ${index + 1}${n.self ? ' (this)' : ''}`,
      version: n.version ?? 'unknown',
      commit: shortCommit(n.commit),
      apiLevel: n.apiLevel ?? null,
    })),
    mixedVersions: new Set(versions).size > 1,
    update: running
      ? { kind: running.kind === 'rollback' ? 'rollback' : 'update', from: shortCommit(running.from), to: shortCommit(running.target) }
      : null,
  };
}

async function serverDiagnostics(): Promise<ServerDiagnostics> {
  const rows = rowsToObjects(await rqlite.query('SELECT platform, os_type, os_version, is_online FROM servers'));
  const total = rows.length;
  const online = rows.filter(r => Number(r.is_online) === 1).length;
  const byAdapter = new Map<string, number>();
  for (const row of rows) {
    const raw = String(row.platform ?? '');
    const adapter = findAdapter(raw);
    const id = adapter ? adapter.id : (raw || 'linux');
    byAdapter.set(id, (byAdapter.get(id) ?? 0) + 1);
  }
  const byOs = new Map<string, number>();
  for (const row of rows) {
    const family = osLabel(String(row.os_type ?? row.platform ?? ''));
    const version = String(row.os_version ?? '').trim();
    const label = version ? `${family} ${version}` : family;
    byOs.set(label, (byOs.get(label) ?? 0) + 1);
  }
  const docker = rowsToObjects(await rqlite.query(
    "SELECT COUNT(DISTINCT server_id) AS n FROM host_snapshots WHERE section LIKE 'pkg:docker%'",
  ))[0];
  return {
    total,
    online,
    offline: total - online,
    linux: byAdapter.get('linux') ?? 0,
    windows: byAdapter.get('windows') ?? 0,
    platforms: Object.fromEntries(byAdapter),
    os: Array.from(byOs.entries()).map(([label, count]) => ({ label, count })).sort((a, b) => b.count - a.count || a.label.localeCompare(b.label)),
    dockerHosts: Number(docker?.n ?? 0) || 0,
  };
}

async function widgetDiagnostics(): Promise<WidgetDiagnostics> {
  const [system, installed, repository] = await Promise.all([
    Promise.resolve(systemPackages()),
    listInstalledPackages(),
    selectedRepository(),
  ]);
  const configuredRef = await getConfig('widgets.source_ref');
  const ref = configuredRef && configuredRef.trim() ? configuredRef.trim() : repository.stableRef;
  const byId = new Map<string, WidgetPackageDiagnostics>();
  for (const p of system) byId.set(p.id, { id: p.id, version: p.version, source: 'builtin' });
  for (const p of installed) {
    byId.set(p.id, {
      id: p.id,
      version: p.version,
      source: p.source === 'upload' ? 'custom' : p.source === 'github' ? 'repository' : 'builtin',
    });
  }
  const packages = Array.from(byId.values()).sort((a, b) => a.id.localeCompare(b.id));
  return {
    packages,
    repository: repository.builtin ? 'default' : 'other repository',
    channel: ref === repository.stableRef ? 'Stable' : ref === repository.devRef ? 'Dev' : 'custom',
    blocked: installed
      .filter(p => requiredApiLevel(p.manifest.requires) > WIDGET_API_LEVEL)
      .map(p => `${p.id} (needs API ${requiredApiLevel(p.manifest.requires)})`)
      .sort(),
  };
}

export interface ReportOptions {
  /** Full access: include the cluster, server, widget and server-error groups. */
  full: boolean;
  /** Widget types the current page shows; their versions are returned for every user. */
  widgetTypes?: readonly string[];
}

export async function buildDiagnosticsReport(options: ReportOptions): Promise<DiagnosticsReport> {
  const version = bosunVersion();
  const types = uniqueTypes(options.widgetTypes);
  const [schemaVersion, installed] = await Promise.all([
    getCurrentVersion().catch(() => 0),
    listInstalledPackages().catch(() => [] as InstalledPackage[]),
  ]);
  const report: DiagnosticsReport = {
    level: options.full ? 'full' : 'basic',
    generatedAt: new Date().toISOString(),
    bosun: {
      version: version.version,
      commit: version.short,
      channel: version.channel,
      imageTag: version.commit === 'unknown' ? 'unknown' : commitTag(version.commit),
      uptimeSec: Math.floor(process.uptime()),
      nodeVersion: process.version,
      platform: process.platform,
      arch: process.arch,
      schemaVersion,
      widgetApiLevel: WIDGET_API_LEVEL,
    },
    pageWidgets: types.map(type => ({ type, version: versionOfType(type, systemPackages(), installed) })),
  };
  if (!options.full) return report;

  const [cluster, servers, widgets, names] = await Promise.all([
    clusterDiagnostics().catch(() => null),
    serverDiagnostics().catch(() => null),
    widgetDiagnostics().catch(() => null),
    knownNames(),
  ]);
  if (cluster) report.cluster = cluster;
  if (servers) report.servers = servers;
  if (widgets) report.widgets = widgets;
  report.serverErrors = recentConsoleErrors(10).map(line => scrub(line, { names }));
  return report;
}
