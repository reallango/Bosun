/**
 * Self-update: move every Bosun node to the newest published image of a channel (a branch), one node at a time.
 *
 * Images come from the image workflow (ghcr.io/<owner>/bosun:<branch>, :sha-<commit>). Each node records the server and
 * container it runs in; core reads that container's settings from `docker inspect` and recreates it from the same settings
 * with the new image (no widget involved). The old container is kept until the new one answers, so a node that does not
 * come back is rolled back to the previous image. Before anything changes the database is backed up into the data volume.
 * Nodes are updated one at a time, each waited for until it answers on the new commit and is back in the cluster; this node
 * goes last (it restarts itself), and when it comes back on the new commit it closes the record and reports in the bell.
 * A rollback is the same flow to the commit the last finished rollout came from, using its published `sha-<7>` image.
 */
import fs from 'fs';
import path from 'path';
import type { TokenPayload } from '@/lib/auth/jwt';
import { rqlite } from '@/lib/db/rqlite-client';
import { getConfig, getCurrentVersion, setConfig, SCHEMA_VERSION } from '@/lib/db/migrations';
import { logAudit } from '@/lib/audit/logger';
import { notify } from '@/lib/notifications/store';
import { nodeName, ownContainerIds } from '@/lib/network/node-host';
import { describeHostMiss } from '@/lib/network/node-host-reason';
import { imageRevision } from './registry';
import {
  DEFAULT_SELF_HEALTH_SEC, SELF_HEALTH_PORT, inspectBosunContainer, removeBosunBackup, replaceBosunContainer,
  restoreBosunContainer, selfContainerSettled, type SelfBackupState, type SelfContainerSettled, type SelfContainerState,
} from './self-container';
import { health, listNodes, configuredWebPort, recordSelf, selfRecord, webAddress, type NodeStatus } from './nodes';
import { bosunVersion, commitTag } from './version';
import { UpdateError } from './errors';
import { previousCommit, rollbackImageProblem, rollbackSchemaCheck, rollbackTargetSchema, rollbackTarget, rolloutRunning, sameCommit, usableCommit, type RolloutKind } from './rollback';
import { clusterMinimumLevel } from '@/lib/widgets/cluster-level';
import { listInstalledPackages } from '@/lib/widgets/package-store';
import {
  packageRollbackPreview, rollbackPackages, snapshotPackages, describePackageRollback,
  type PackageChoice, type PackageRollbackItem, type PackageRollbackOutcome, type PackageSnapshotEntry,
} from '@/lib/widgets/package-rollback';
import { clearPackageHolds } from '@/lib/widgets/package-hold';
import { activeUpdatingNodes } from './active-nodes';
import { startRecheckListener } from './recheck';

export { UpdateError } from './errors';
export type { RolloutKind } from './rollback';
export type { PackageChoice, PackageSnapshotEntry, PackageRollbackOutcome } from '@/lib/widgets/package-rollback';

export interface UpdateConfig { image: string; channel: string; webPort: number }
export interface Latest { commit: string | null; checked_at: string; error: string | null; version?: string | null; api_level?: number | null }
export interface PlanStep {
  node: string; self: boolean; server_id: string | null; project: string | null; service: string | null; as: string | null;
  /** The container Bosun runs in on that server. */
  container: string | null;
  status: 'pending' | 'running' | 'restarting' | 'done' | 'failed' | 'skipped'; message: string | null;
  /** The commit this node ran before the rollout (null when it did not say). */
  from: string | null;
  /** True when the node has not found its server or its container: "Check again" can help it. */
  needs_host?: boolean;
  /** What stops this node from updating (the same text as in `problems`), for the re-check result. */
  problem?: string | null;
}
export interface Rollout {
  id: string; kind: RolloutKind; target: string; from: string | null; image: string; started_by: string; started_at: string;
  finished_at: string | null; status: 'running' | 'done' | 'failed'; backup: string | null; steps: PlanStep[];
  /** Last progress write; used to ignore a stale record when reporting an offline node. */
  updated_at?: string;
  /** Every installed widget package when this rollout started, so a later rollback knows which versions to restore. */
  packages?: PackageSnapshotEntry[];
  /** The widget API level of the build the cluster ran before this rollout. */
  from_api_level?: number | null;
  /** The database schema version of the build the cluster ran before this rollout. */
  from_schema?: number | null;
  /** The widget API level of the build this rollout moves to. */
  to_api_level?: number | null;
  /** What the package rollback did (a rollback only). */
  package_rollback?: PackageRollbackOutcome | null;
}

/** What a rollback would do with the installed widget packages, shown before it is confirmed. */
export interface RollbackPackagePreview {
  target: string;
  targetApiLevel: number | null;
  packages: PackageRollbackItem[];
}

const IMAGE_RE = /^[a-z0-9.-]+\.[a-z]{2,}(:\d+)?\/[a-z0-9._/-]+$/;
const CHANNEL_RE = /^[A-Za-z0-9._-]{1,60}$/;

export async function getUpdateConfig(): Promise<UpdateConfig> {
  const [image, channel, webPort] = await Promise.all([getConfig('update.image'), getConfig('update.channel'), configuredWebPort()]);
  const own = bosunVersion().channel;
  return {
    image: image && IMAGE_RE.test(image) ? image : 'ghcr.io/reallango/bosun',
    channel: channel && CHANNEL_RE.test(channel) ? channel : (own !== 'local' && CHANNEL_RE.test(own) ? own : 'main'),
    webPort,
  };
}

export async function setUpdateConfig(c: Partial<UpdateConfig>): Promise<UpdateConfig> {
  if (c.image !== undefined) { if (!IMAGE_RE.test(c.image)) throw new UpdateError('image must look like ghcr.io/owner/bosun', 400, 'VALIDATION'); await setConfig('update.image', c.image); }
  if (c.channel !== undefined) { if (!CHANNEL_RE.test(c.channel)) throw new UpdateError('channel must be a branch name such as main or dev', 400, 'VALIDATION'); await setConfig('update.channel', c.channel); }
  if (c.webPort !== undefined) { if (!(Number.isInteger(c.webPort) && c.webPort > 0 && c.webPort < 65536)) throw new UpdateError('web port must be 1-65535', 400, 'VALIDATION'); await setConfig('update.web_port', String(c.webPort)); }
  return getUpdateConfig();
}

async function readJson<T>(key: string): Promise<T | null> {
  const v = await getConfig(key);
  if (!v) return null;
  try { return JSON.parse(v) as T; } catch { return null; }
}
const writeJson = (key: string, v: unknown) => setConfig(key, JSON.stringify(v));

export async function getRollout(): Promise<Rollout | null> {
  const r = await readJson<Rollout>('update.rollout');
  if (!r) return null;
  return {
    ...r,
    kind: r.kind === 'rollback' ? 'rollback' : 'update',
    from: usableCommit(r.from),
    from_schema: typeof r.from_schema === 'number' ? r.from_schema : null,
    steps: Array.isArray(r.steps) ? r.steps.map(s => ({ ...s, container: typeof s.container === 'string' ? s.container : null, from: usableCommit(s.from) })) : [],
  };
}
const saveRollout = (r: Rollout) => { r.updated_at = new Date().toISOString(); return writeJson('update.rollout', r); };

/** Ask the registry which commit the channel's image is, remember it, and announce it when a node runs something else. */
export async function checkForUpdate(): Promise<Latest> {
  const cfg = await getUpdateConfig();
  let latest: Latest;
  try {
    const r = await imageRevision(cfg.image, cfg.channel);
    latest = {
      commit: r.commit, checked_at: new Date().toISOString(),
      error: r.commit ? null : `no image for "${cfg.channel}" yet (the image workflow publishes main and dev)`,
      version: r.version ?? null,
      api_level: r.apiLevel ?? null,
    };
  } catch (e) {
    latest = { commit: null, checked_at: new Date().toISOString(), error: e instanceof Error ? e.message : String(e) };
  }
  await writeJson('update.latest', latest);
  if (latest.commit) {
    const nodes = await listNodes(cfg.webPort).catch(() => [] as NodeStatus[]);
    const behind = nodes.filter(n => n.commit && !sameCommit(n.commit, latest.commit));
    if (behind.length) {
      await notify({
        kind: 'bosun_update', severity: 'info', title: `Bosun update available: ${latest.commit.slice(0, 7)} (${cfg.channel})`,
        message: `${behind.map(n => `${n.id} runs ${n.commit?.slice(0, 7) ?? 'an unknown build'}`).join(', ')}. Update from Settings → Updates.`,
        link: '/settings/updates', dedupeKey: `bosun-update:${latest.commit.slice(0, 12)}`, audience: 'admin',
      });
    }
  }
  return latest;
}

/** For each node: where its Bosun runs (server, Bosun stack and service, image name) and what stops an update. */
export async function plan(nodes: NodeStatus[], opts?: { updating?: ReadonlySet<string> }): Promise<{ steps: PlanStep[]; problems: string[] }> {
  const problems: string[] = [];
  const steps: PlanStep[] = [];
  for (const n of nodes) {
    // This node's record is written at boot and every 30 minutes. Right after its server was added, or after its
    // container was recreated, it is stale: write it again now instead of reporting a problem that is already solved.
    if (n.self && n.reachable && n.healthy) {
      const stale = !n.record?.server_id
        || !(await inspectBosunContainer(n.record.server_id, n.record.container_id || '').then(() => true, () => false));
      if (stale) n.record = await recordSelf().catch(() => n.record);
    }
    const step: PlanStep = {
      node: n.id, self: n.self, server_id: n.record?.server_id ?? null, project: null, service: null, as: null, container: null,
      status: 'pending', message: null, from: usableCommit(n.commit),
    };
    steps.push(step);
    // The node a running rollout is replacing restarts on purpose: its absence is progress, not a problem.
    const addProblem = (message: string) => { if (!opts?.updating?.has(n.id)) problems.push(message); };
    if (!n.reachable || !n.healthy) { addProblem(`${n.id} is not reachable${n.web ? ` at ${n.web}` : ''}`); continue; }
    if (!n.record?.server_id) {
      const message = describeHostMiss(n.id, n.record?.reason);
      step.needs_host = true; step.problem = message;
      addProblem(message);
      continue;
    }
    try {
      const c = await inspectBosunContainer(n.record.server_id, n.record.container_id || '');
      step.container = c.name;
      step.project = c.project;
      step.service = c.service;
      step.as = c.composeImage || c.image || null;
      if (!c.image) addProblem(`${n.id}: the image of its container is unknown`);
    } catch (e) {
      const message = `${n.id}: its container was not found on its server (${e instanceof Error ? e.message : String(e)})${n.self ? '' : '. If it restarted in the last minute, check again: each node records its container shortly after it starts'}`;
      step.needs_host = true; step.problem = message;
      addProblem(message);
    }
  }
  return { steps, problems };
}

/** Back up the database into the data volume (keeps the last 3). */
async function backup(target: string): Promise<string> {
  const dir = path.join(process.env.RQLITE_DATA_DIR || '/data/rqlite', 'backups');
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  const file = path.join(dir, `pre-update-${new Date().toISOString().replace(/[:.]/g, '-')}-${target.slice(0, 7)}.sqlite`);
  fs.writeFileSync(file, Buffer.from(await rqlite.backup()), { mode: 0o600 });
  const old = fs.readdirSync(dir).filter(n => n.startsWith('pre-update-')).sort();
  for (const n of old.slice(0, Math.max(0, old.length - 3))) fs.rmSync(path.join(dir, n), { force: true });
  return file;
}

export async function updateStatus() {
  const config = await getUpdateConfig();
  const nodes = await listNodes(config.webPort);
  const latest = await readJson<Latest>('update.latest');
  const rollout = await getRollout();
  const updating = activeUpdatingNodes(rollout);
  const { steps, problems } = await plan(nodes, { updating: new Set(updating) });
  const previous = previousCommit(rollout);
  const rollbackPackages = previous ? await rollbackPackagePreview(rollout, previous) : null;
  const rollbackSchema = previous ? await rollbackSchemaPreview(rollout, previous, config.image) : null;
  return { config, running: bosunVersion(), latest, nodes, plan: steps, problems, updating, rollout, previous, rollbackPackages, rollbackSchema };
}

/**
 * The widget packages a rollback to `target` would find, for the confirmation screen. The target build's level comes
 * from the rollout being undone: it recorded the level the nodes reported before it began. Older records have none,
 * so no package is called incompatible there.
 */
async function rollbackPackagePreview(rollout: Rollout | null, target: string): Promise<RollbackPackagePreview> {
  const targetApiLevel = rollout && typeof rollout.from_api_level === 'number' ? rollout.from_api_level : null;
  const installed = await listInstalledPackages().catch(() => []);
  const packages = await packageRollbackPreview(installed, rollout?.packages ?? [], targetApiLevel).catch(() => []);
  return { target, targetApiLevel, packages };
}

/** The widget API level of the build a rollback goes to. The rollout record is the most robust source (no registry call). */
export function rollbackTargetApiLevel(record: Rollout | null, imageApiLevel: number | null): number | null {
  if (record && typeof record.from_api_level === 'number') return record.from_api_level;
  return imageApiLevel;
}

/** What the Updates page shows about the database version a rollback would meet. */
export interface RollbackSchema {
  /** The commit the rollback goes to. */
  commit: string;
  /** The database schema version that build supports, or null when nothing says. */
  target: number | null;
  /** The database's current schema version, or null when it could not be read. */
  current: number | null;
  /** True when that build cannot open the current database: the page disables the rollback. */
  blocked: boolean;
  /** The refusal or the warning, for the page and the confirmation. */
  message: string | null;
}

/**
 * The database version a rollback would meet, for the confirmation screen. The target build's schema version comes from
 * the rollout record; only an older record needs a registry call for the image label.
 */
async function rollbackSchemaPreview(rollout: Rollout | null, target: string, image: string): Promise<RollbackSchema> {
  const fromRecord = rollout && typeof rollout.from_schema === 'number' ? rollout.from_schema : null;
  const imageSchema = fromRecord === null
    ? await imageRevision(image, commitTag(target)).then(r => r.schemaVersion).catch(() => null)
    : null;
  const current = await getCurrentVersion().catch(() => null);
  const check = rollbackSchemaCheck(rollbackTargetSchema(rollout, imageSchema), current, target.slice(0, 7));
  return { commit: target, target: check.target, current: check.current, blocked: check.blocked, message: check.message };
}

/** The lowest widget API level among the cluster's voters (null when one did not say). Pure. */
export function clusterMinimumFrom(nodes: { id: string; apiLevel: number | null }[]): number | null {
  return clusterMinimumLevel(nodes.map(n => ({ id: n.id, level: n.apiLevel })));
}

/** Nodes that already run `target` are left alone. */
function markSkipped(steps: PlanStep[], nodes: NodeStatus[], target: string): void {
  for (const s of steps) {
    const n = nodes.find(x => x.id === s.node);
    if (sameCommit(n?.commit, target)) { s.status = 'skipped'; s.message = 'already on this version'; }
  }
}

interface Launch {
  target: string; kind: RolloutKind; from: string | null;
  packages: PackageSnapshotEntry[];
  fromApiLevel: number | null;
  toApiLevel: number | null;
  /** The database schema version of the build the cluster runs before this rollout. */
  fromSchema: number | null;
  /** Runs after the database backup and before any node moves (the package rollback of a rollback). */
  preRun?: () => Promise<PackageRollbackOutcome>;
}

/** Back up, record the rollout, and start moving the nodes. Returns at once; progress is in the record and the bell. */
async function launch(auth: TokenPayload, l: Launch, cfg: UpdateConfig, steps: PlanStep[], ip?: string): Promise<Rollout> {
  const rollout: Rollout = {
    id: `${Date.now()}`, kind: l.kind, target: l.target, from: l.from, image: `${cfg.image}:${commitTag(l.target)}`,
    started_by: auth.username, started_at: new Date().toISOString(), finished_at: null, status: 'running',
    backup: await backup(l.target), steps: [...steps.filter(s => !s.self), ...steps.filter(s => s.self)],
    packages: l.packages, from_api_level: l.fromApiLevel, from_schema: l.fromSchema,
    to_api_level: l.toApiLevel, package_rollback: null,
  };
  // A new rollout installs the newest packages again; do it after the backup, so a backup that fails leaves the
  // holds of an earlier rollback in place.
  await clearPackageHolds().catch(() => undefined);
  // The newer build puts the widget packages back before any node moves: the older build may not know how.
  if (l.preRun) rollout.package_rollback = await l.preRun();
  await saveRollout(rollout);
  await logAudit({
    userId: auth.userId, action: l.kind === 'rollback' ? 'bosun.rollback_start' : 'bosun.update_start', category: 'update', status: 'success', ipAddress: ip,
    details: JSON.stringify({
      target: l.target, from: l.from, image: rollout.image, backup: rollout.backup,
      ...(rollout.package_rollback ? {
        packages: {
          choice: rollout.package_rollback.choice,
          restored: rollout.package_rollback.restored.map(r => ({ id: r.id, from: r.from, to: r.to })),
          skipped: rollout.package_rollback.skipped.map(r => ({ id: r.id, reason: r.reason })),
        },
      } : {}),
    }).slice(0, 900),
  }).catch(() => undefined);
  void run(rollout, cfg).catch(async err => {
    rollout.status = 'failed'; rollout.finished_at = new Date().toISOString();
    await saveRollout(rollout).catch(() => undefined);
    await notify({ kind: 'alert', severity: 'warning', title: `Bosun ${l.kind === 'rollback' ? 'rollback' : 'update'} stopped`, message: err instanceof Error ? err.message : String(err), audience: 'admin', link: '/settings/updates' });
  });
  return rollout;
}

/** Start a rolling update to the newest image of the channel. Returns at once; progress is in the record and the bell. */
export async function startRollout(auth: TokenPayload, ip?: string): Promise<Rollout> {
  const current = await getRollout();
  if (rolloutRunning(current)) throw new UpdateError('An update is already running', 409, 'UPDATE_RUNNING');
  const cfg = await getUpdateConfig();
  const latest = await checkForUpdate();
  if (!latest.commit) throw new UpdateError(`No image to update to: ${latest.error ?? 'unknown'}`);
  const nodes = await listNodes(cfg.webPort);
  const { steps, problems } = await plan(nodes);
  if (problems.length) throw new UpdateError(`Not ready: ${problems.join('; ')}`);
  markSkipped(steps, nodes, latest.commit);
  if (steps.every(s => s.status === 'skipped')) throw new UpdateError('Every node already runs this version', 409, 'UP_TO_DATE');
  // Record what the packages are now, so a later rollback can put them back; the newest build's level comes from its
  // image label (the update target is not running anywhere yet).
  const packages = await snapshotPackages().catch(() => []);
  const fromApiLevel = clusterMinimumFrom(nodes);
  const toApiLevel = typeof latest.api_level === 'number' ? latest.api_level : null;
  return launch(auth, {
    target: latest.commit, kind: 'update', from: usableCommit(nodes.find(n => n.self)?.commit), packages,
    fromApiLevel, toApiLevel, fromSchema: SCHEMA_VERSION,
  }, cfg, steps, ip);
}

/**
 * Start a rolling update to the commit the last finished rollout came from (its published `sha-<7>` image). Same
 * safety as an update: nothing may be running, the previous commit must be known and its image must still exist, and
 * the database is backed up first. The backup is not restored.
 */
export async function startRollback(auth: TokenPayload, ip?: string, packageChoice: PackageChoice = 'none'): Promise<Rollout> {
  const current = await getRollout();
  const cfg = await getUpdateConfig();
  const choice = rollbackTarget(current, cfg.image);
  let rev: { commit: string | null; digest: string | null; apiLevel?: number | null; schemaVersion?: number | null };
  try {
    rev = await imageRevision(cfg.image, commitTag(choice.target));
  } catch (e) {
    throw new UpdateError(`Could not check the registry for ${choice.image}: ${e instanceof Error ? e.message : String(e)}`, 409, 'NO_IMAGE');
  }
  const missing = rollbackImageProblem(rev, choice.target, choice.image);
  if (missing) throw new UpdateError(missing, 409, 'NO_IMAGE');
  // The older build refuses to start on a database that is newer than it knows. Refuse the rollback here instead, before
  // the backup and before any package is put back. When the target's version is unknown, the warning says what may fail.
  const schema = rollbackSchemaCheck(
    rollbackTargetSchema(current, rev.schemaVersion ?? null),
    await getCurrentVersion().catch(() => null),
    choice.target.slice(0, 7),
  );
  if (schema.blocked) throw new UpdateError(schema.message!, 409, 'SCHEMA_TOO_NEW');
  const nodes = await listNodes(cfg.webPort);
  const { steps, problems } = await plan(nodes);
  if (problems.length) throw new UpdateError(`Not ready: ${problems.join('; ')}`);
  markSkipped(steps, nodes, choice.target);
  if (steps.every(s => s.status === 'skipped')) throw new UpdateError('Every node already runs this version', 409, 'UP_TO_DATE');

  // The build being rolled back recorded the level the nodes reported before it began: that is the level the target
  // build has. The image label is only a fallback for records from before this change.
  const targetApiLevel = rollbackTargetApiLevel(current, rev.apiLevel ?? null);
  const fromApiLevel = clusterMinimumFrom(nodes);
  const packages = await snapshotPackages().catch(() => []);
  const before = current?.packages ?? [];
  const preRun = async () => rollbackPackages({
    installed: await listInstalledPackages().catch(() => []),
    snapshot: before, choice: packageChoice, targetApiLevel, holdApiLevel: fromApiLevel, userId: auth.userId, ip,
  });
  return launch(auth, {
    target: choice.target, kind: 'rollback', from: usableCommit(nodes.find(n => n.self)?.commit), packages,
    fromApiLevel, toApiLevel: targetApiLevel, fromSchema: SCHEMA_VERSION, preRun,
  }, cfg, steps, ip);
}

async function replace(step: PlanStep, image: string, target: string, self: boolean): Promise<void> {
  if (!step.server_id || !step.container) throw new Error(`${step.node} does not know which container it runs in`);
  const c = await inspectBosunContainer(step.server_id, step.container);
  await replaceBosunContainer(step.server_id, c, image, { self, commit: target, schemaVersion: SCHEMA_VERSION });
}

/** A replaced node's web address: from its current API address when rqlite reports one, else the one known before. */
export function nodeWeb(apiAddr: string | null | undefined, webPort: number, known: string | null): string | null {
  return webAddress(apiAddr, webPort) ?? known;
}

/** What the last check of a replaced node found, for the failure message (which of the three conditions was missing). */
export function waitProblem(web: string | null, h: { healthy: boolean; commit: string | null }, reachable: boolean, target: string): string {
  const parts: string[] = [];
  if (!web) parts.push('no web address for the node');
  else if (!h.healthy && !h.commit) parts.push(`${web}/api/health did not answer`);
  else if (!h.healthy) parts.push(`${web}/api/health answered but not healthy`);
  if (h.commit && !sameCommit(h.commit, target)) parts.push(`it reports commit ${h.commit.slice(0, 7)}, not ${target.slice(0, 7)}`);
  if (!reachable) parts.push('its database node is not reachable from the cluster');
  return parts.join('; ') || 'all conditions met at the last moment';
}

async function run(r: Rollout, cfg: UpdateConfig): Promise<void> {
  for (const step of r.steps) {
    if (step.status === 'skipped') continue;
    step.status = step.self ? 'restarting' : 'running';
    await saveRollout(r);
    if (step.self) {
      // This node last: it is about to restart itself. The new process closes the record (finishRolloutOnStart), or the
      // host script puts the old container back when the new one does not become healthy.
      try { await replace(step, r.image, r.target, true); } catch (e) {
        step.status = 'failed'; step.message = e instanceof Error ? e.message : String(e);
        r.status = 'failed'; r.finished_at = new Date().toISOString();
        await saveRollout(r);
        await notify({ kind: 'alert', severity: 'critical', title: `Bosun ${r.kind === 'rollback' ? 'rollback' : 'update'} stopped at ${step.node}`, message: `${step.node} could not be replaced: ${step.message}. Database backup: ${r.backup}`, audience: 'admin', link: '/settings/updates' });
      }
      return;
    }
    // Its web address, read while it still runs: rqlite reports a node's API address only while that node is reachable,
    // so right after the replacement (its database restarting) the address is missing.
    const knownWeb = (await listNodes(cfg.webPort).catch(() => [] as NodeStatus[])).find(n => n.id === step.node)?.web ?? null;
    try { await replace(step, r.image, r.target, false); } catch (e) {
      step.status = 'failed'; step.message = e instanceof Error ? e.message : String(e);
      r.status = 'failed'; r.finished_at = new Date().toISOString();
      await saveRollout(r);
      await notify({ kind: 'alert', severity: 'critical', title: `Bosun ${r.kind === 'rollback' ? 'rollback' : 'update'} stopped at ${step.node}`, message: `${step.node} could not be replaced: ${step.message}. The other nodes were not touched. Database backup: ${r.backup}`, audience: 'admin', link: '/settings/updates' });
      return;
    }
    const until = Date.now() + 10 * 60_000;
    let ok = false;
    let seen = 'nothing checked yet';
    await new Promise(res => setTimeout(res, 15_000));
    while (Date.now() < until) {
      const current = (await rqlite.getNodes().catch(() => [])).find(n => n.id === step.node);
      const web = nodeWeb(current?.api_addr, cfg.webPort, knownWeb);
      const h = await health(web);
      const back = current?.reachable;
      if (h.healthy && back && sameCommit(h.commit, r.target)) { ok = true; break; }
      seen = waitProblem(web, h, !!back, r.target);
      await new Promise(res => setTimeout(res, 5000));
    }
    if (!ok) {
      const restored = await restoreBosunContainer(step.server_id!, step.container!, step.as ?? '');
      step.status = 'failed'; step.message = `did not come back on the new version within 10 minutes (last check: ${seen}; ${restored})`;
      r.status = 'failed'; r.finished_at = new Date().toISOString();
      await saveRollout(r);
      await notify({ kind: 'alert', severity: 'critical', title: `Bosun ${r.kind === 'rollback' ? 'rollback' : 'update'} stopped at ${step.node}`, message: `${step.node} did not come back on ${r.target.slice(0, 7)} within 10 minutes; ${restored}. The other nodes were not touched. Database backup: ${r.backup}`, audience: 'admin', link: '/settings/updates' });
      return;
    }
    await removeBosunBackup(step.server_id!, step.container!);
    step.status = 'done'; step.message = null;
    await saveRollout(r);
  }
  await finish(r);
}

async function finish(r: Rollout): Promise<void> {
  r.status = 'done'; r.finished_at = new Date().toISOString();
  await saveRollout(r);
  const verb = r.kind === 'rollback' ? 'rolled back to' : 'updated to';
  const packages = describePackageRollback(r.package_rollback);
  await notify({
    kind: 'bosun_update', severity: 'success', title: `Bosun ${verb} ${r.target.slice(0, 7)}`,
    message: `Every node now runs ${r.image} (started by ${r.started_by}).${packages ? ` ${packages}` : ''}`,
    audience: 'admin', link: '/settings/updates', dedupeKey: `bosun-updated:${r.id}`,
  });
  // Every node can now run the packages the new build ships: install the bundled versions that were deferred while
  // the cluster was mixed (see lib/widgets/bundled-seed.ts). The leader's timer retries if this node cannot write.
  await import('@/lib/widgets/bundled-seed')
    .then(m => m.retryDeferredBundledPackages())
    .catch(err => console.warn('[widgets] deferred packages after the rollout:', err instanceof Error ? err.message : err));
  // The same for the bundled OS packages (see lib/os/bundled-seed.ts).
  await import('@/lib/os/bundled-seed')
    .then(m => m.retryDeferredOsPackages())
    .catch(err => console.warn('[os] deferred packages after the rollout:', err instanceof Error ? err.message : err));
}

/** How often the restarted process checks whether it may close its own restart. */
export const SELF_FINISH_POLL_MS = 3_000;
/** The fast watch window; after it the process keeps checking at a slower pace until the record is closed or failed. */
export const SELF_FINISH_WATCH_MS = 4 * 60_000;
/** The slower pace after the fast window, so a node that becomes healthy late still closes without waiting for the 30-minute tick. */
export const SELF_FINISH_SLOW_MS = 30_000;
/** The host check is slower than the local health check; one read-only SSH command at most this often. */
export const SELF_SETTLE_POLL_MS = 10_000;
/**
 * How long the host script can still be working after this container started: its health wait, the 10 commit checks
 * (2 s sleep each plus 1 s for the docker exec), and a 30 s margin for the final docker remove/tag. A backup that is
 * still there after this, with this container healthy, cannot belong to a running script any more (a reboot or a
 * killed script left it behind). The age comes from process.uptime(), a monotonic clock in this new container, so a
 * clock difference with the host cannot shorten it.
 */
const SELF_COMMIT_CHECKS = 10;
const SELF_COMMIT_SLEEP_SEC = 2;
const SELF_COMMIT_EXEC_MARGIN_SEC = 1;
const SELF_DOCKER_CLEANUP_MARGIN_SEC = 30;
export const SELF_SETTLE_MAX_SEC = DEFAULT_SELF_HEALTH_SEC
  + SELF_COMMIT_CHECKS * (SELF_COMMIT_SLEEP_SEC + SELF_COMMIT_EXEC_MARGIN_SEC)
  + SELF_DOCKER_CLEANUP_MARGIN_SEC;

/** What this node must see in itself before it may close the record for its own restart. */
export interface SelfFinishState {
  healthy: boolean;
  commit: string | null;
  leader: boolean;
  reachable: boolean;
  /** Whether the host script finished: the running container is this one and its `-bosun-prev` backup is gone. */
  settled: SelfContainerSettled;
  /** The `-bosun-prev` backup state, when the host could be read. */
  backup?: SelfBackupState;
  /** This node's container name, for the left-behind warning. */
  containerName?: string;
}

function selfFinishBaseReady(s: SelfFinishState, target: string): boolean {
  return s.healthy && !!s.commit && sameCommit(s.commit, target) && s.leader && s.reachable;
}

/**
 * The host script (`replaceScript` in self-container.ts) accepts the new container once Docker reports it healthy and
 * its own /api/health answers with the target commit, then removes the `-bosun-prev` backup. Its Docker health check
 * has a 30 s interval and a 60 s start period, so our own /api/health can be good long before the script is done.
 * Closing earlier would let another node start a second replacement on the same container while the first script can
 * still restore the old one. This asks for the node's health, the target commit, a database leader, cluster
 * membership, and that the script's backup is gone. Anything the script accepts but this does not is waiting, never
 * `done`.
 */
export function selfFinishReady(
  s: SelfFinishState, target: string, opts: { allowUnknownSettled?: boolean } = {},
): boolean {
  if (!selfFinishBaseReady(s, target)) return false;
  if (s.settled === 'ready') return true;
  if (s.settled === 'waiting') return false;
  // The host could not be read (SSH failed, server unknown). The fast watcher never closes on that; the 60 s fallback
  // keeps its previous behaviour, so an unreachable server does not leave the record running forever.
  return opts.allowUnknownSettled === true;
}

const sameContainer = (a: string, b: string) =>
  a.length >= 12 && b.length >= 12 && (a.startsWith(b.slice(0, 12)) || b.startsWith(a.slice(0, 12)));

const unknownSelfContainer: SelfContainerState = { settled: 'unknown', backup: 'unknown' };
let settledCache: { key: string; at: number; value: SelfContainerState } | null = null;
let settledInFlight: { key: string; promise: Promise<SelfContainerState> } | null = null;

/** Forget the cached host answer (a new rollout has a new key anyway; tests use this too). */
export function resetSelfFinishCache(): void {
  settledCache = null;
  settledInFlight = null;
}

/** This node's own host state, at most once per SELF_SETTLE_POLL_MS and never with two probes overlapping. */
async function selfSettled(r: Rollout): Promise<SelfContainerState> {
  const key = rolloutFinishKey(r);
  if (settledCache?.key === key && Date.now() - settledCache.at < SELF_SETTLE_POLL_MS) return settledCache.value;
  if (settledInFlight?.key === key) return settledInFlight.promise;
  const promise = (async () => {
    const rec = await selfRecord().catch(() => null);
    const ids = ownContainerIds();
    if (!rec?.server_id || !rec.container_id || !ids.some(id => sameContainer(rec.container_id!, id))) return unknownSelfContainer;
    return await selfContainerSettled(rec.server_id, rec.container_id);
  })().then(value => {
    settledCache = { key, at: Date.now(), value };
    return value;
  });
  settledInFlight = { key, promise };
  promise.finally(() => {
    if (settledInFlight?.promise === promise) settledInFlight = null;
  }).catch(() => undefined);
  return promise;
}

/** This node's own health answer, whether the database has a leader, whether the cluster sees this node, and whether the host script finished. */
export async function selfFinishState(r: Rollout): Promise<SelfFinishState> {
  // The same address the host script's health check uses (HEALTH_JS).
  const web = `http://127.0.0.1:${SELF_HEALTH_PORT}`;
  const [h, leader, nodes] = await Promise.all([
    health(web),
    rqlite.isReady().catch(() => false),
    rqlite.getNodes().catch(() => []),
  ]);
  const me = nodeName();
  const base = { healthy: h.healthy, commit: h.commit, leader, reachable: nodes.some(n => n.id === me && n.reachable) };
  if (!selfFinishBaseReady({ ...base, settled: 'unknown' }, r.target)) {
    return { ...base, settled: 'unknown', backup: 'unknown' };
  }
  const host = await selfSettled(r);
  return { ...base, settled: host.settled, backup: host.backup, containerName: host.name };
}

export type SelfFinishOutcome = 'none' | 'waiting' | 'done' | 'failed';

/** `finish()` must run once even when the watcher and the 60 s tick both see the healthy node. */
const finishedRollouts = new Set<string>();
const rolloutFinishKey = (r: Rollout) => `${r.id}:${r.started_at}`;

const warnedLeftBehind = new Set<string>();

function warnLeftBehindBackup(r: Rollout, state: SelfFinishState): void {
  const key = rolloutFinishKey(r);
  if (warnedLeftBehind.has(key)) return;
  warnedLeftBehind.add(key);
  const backup = state.containerName ? `${state.containerName}-bosun-prev` : 'the previous container';
  console.warn(`[update] ${backup} was left behind after this node had run for ${Math.floor(process.uptime())} s, longer than the host script's ${SELF_SETTLE_MAX_SEC} s limit; closing the update as done. The next update removes it.`);
}

/**
 * The host script keeps this container instead of putting the previous image back when the database is newer than that
 * build can open (see replaceScript in self-container.ts). The `-bosun-prev` backup then stays behind and this node is
 * not healthy on the target. Say why, instead of waiting for a rollback that will not come.
 */
async function selfRestoreRefused(r: Rollout): Promise<string | null> {
  if (typeof r.from_schema !== 'number') return null;
  if (process.uptime() < SELF_SETTLE_MAX_SEC) return null;
  const host = await selfSettled(r);
  if (host.settled !== 'waiting' || host.backup !== 'stopped') return null;
  const current = await getCurrentVersion().catch(() => null);
  if (current === null || current <= r.from_schema) return null;
  const previous = r.from ? r.from.slice(0, 7) : 'the previous build';
  return `the database is now at schema version ${current} and ${previous} only supports ${r.from_schema}, so the previous image was not restored. This node stays on ${r.target.slice(0, 7)}. To go back, restore a database export taken before the update together with the old image.`;
}

/** Close this node's own step as failed, once, and report it in the bell. */
async function failSelfStep(r: Rollout, step: PlanStep, message: string, note: string): Promise<SelfFinishOutcome> {
  const key = rolloutFinishKey(r);
  if (finishedRollouts.has(key)) return 'failed';
  finishedRollouts.add(key);
  try {
    step.status = 'failed'; step.message = message;
    r.status = 'failed'; r.finished_at = new Date().toISOString();
    await saveRollout(r);
    await notify({ kind: 'alert', severity: 'critical', title: `Bosun ${r.kind === 'rollback' ? 'rollback' : 'update'} stopped at ${step.node}`, message: `${step.node} ${note}`, audience: 'admin', link: '/settings/updates' });
  } catch (err) {
    finishedRollouts.delete(key);
    throw err;
  }
  return 'failed';
}

async function finishOnce(r: Rollout): Promise<void> {
  const key = rolloutFinishKey(r);
  if (finishedRollouts.has(key)) return;
  finishedRollouts.add(key);
  try {
    await finish(r);
  } catch (err) {
    finishedRollouts.delete(key);
    throw err;
  }
}

/**
 * If this node was the last step of a running update and now runs the target, close the record. Returns `waiting`
 * while its own state does not yet satisfy the host script's health condition (plus a leader, cluster membership and
 * the host script's own `-bosun-prev` cleanup).
 */
export async function finishRolloutOnStart(
  opts: { requireHealthy?: boolean; allowUnknownSettled?: boolean } = {},
): Promise<SelfFinishOutcome> {
  const r = await getRollout();
  if (!r || r.status !== 'running') return 'none';
  const me = nodeName();
  const step = r.steps.find(s => s.node === me && s.status === 'restarting');
  if (!step) {
    if (Date.now() - Date.parse(r.started_at) > 2 * 60 * 60_000) {
      r.status = 'failed'; r.finished_at = new Date().toISOString(); await saveRollout(r);
      return 'failed';
    }
    return 'none';
  }
  if (!sameCommit(bosunVersion().commit, r.target)) {
    // The host script put the old container back because the new one did not become healthy.
    return failSelfStep(
      r, step,
      'did not start on the new version; the previous image was restored',
      `did not start on ${r.target.slice(0, 7)}; it was rolled back to the previous image. Database backup: ${r.backup}`,
    );
  }
  if (opts.requireHealthy !== false) {
    const state = await selfFinishState(r).catch((): SelfFinishState => ({
      healthy: false, commit: null, leader: false, reachable: false, settled: 'unknown', backup: 'unknown',
    }));
    const ready = selfFinishReady(state, r.target, { allowUnknownSettled: opts.allowUnknownSettled !== false });
    const leftBehind = !ready && selfFinishBaseReady(state, r.target)
      && state.settled === 'waiting' && state.backup === 'stopped'
      && process.uptime() >= SELF_SETTLE_MAX_SEC;
    if (!ready && !leftBehind) {
      const refused = await selfRestoreRefused(r).catch(() => null);
      if (refused) return failSelfStep(r, step, refused, `${refused} Database backup: ${r.backup}`);
      return 'waiting';
    }
    if (leftBehind) warnLeftBehindBackup(r, state);
  }
  step.status = 'done';
  await finishOnce(r);
  return 'done';
}

/**
 * Poll this node's own state after it restarted itself, so the record closes as soon as the host script has finished
 * instead of a minute later. The fast poll runs for the watch window; after that it keeps checking at a slower pace
 * until the record is done or failed, so a node that becomes healthy late is not left until the 30-minute tick.
 */
export async function watchSelfFinish(
  opts: { windowMs?: number; intervalMs?: number; slowIntervalMs?: number; noneGraceMs?: number } = {},
): Promise<SelfFinishOutcome> {
  const startedAt = Date.now();
  const until = startedAt + (opts.windowMs ?? SELF_FINISH_WATCH_MS);
  const interval = opts.intervalMs ?? SELF_FINISH_POLL_MS;
  const slow = opts.slowIntervalMs ?? SELF_FINISH_SLOW_MS;
  const noneGrace = opts.noneGraceMs ?? 60_000;
  let warned = false;
  for (;;) {
    let outcome: SelfFinishOutcome = 'waiting';
    try {
      outcome = await finishRolloutOnStart({ requireHealthy: true, allowUnknownSettled: false });
    } catch (err) {
      // The database has no leader for a moment after the restart: that is normal, not the end of the watch.
      if (!warned) {
        console.warn('[update] could not check this node\'s restart yet:', err instanceof Error ? err.message : err);
        warned = true;
      }
    }
    // getRollout() cannot tell "no rollout" from "the database did not answer yet", so give a fresh process a short
    // grace period before deciding there is nothing to close.
    if (outcome === 'none' && Date.now() - startedAt < noneGrace) outcome = 'waiting';
    if (outcome !== 'waiting') return outcome;
    await new Promise<void>(resolve => setTimeout(resolve, Date.now() >= until ? slow : interval));
  }
}

/** Background: remember where this node runs, close a finished update, and check for updates every 6 hours (leader only). */
export function startUpdateTasks(): void {
  const g = globalThis as unknown as { __bosunUpdateTimer?: NodeJS.Timeout };
  if (g.__bosunUpdateTimer || process.env.BOSUN_UPDATE_CHECK === '0') return;
  // Watch app_config for a "Check again" request from another node's Settings → Updates (one small local read).
  startRecheckListener();
  const tick = async () => {
    try {
      const { recordSelf } = await import('./nodes');
      await recordSelf();
      await finishRolloutOnStart();
      const { advanceSelfImport } = await import('@/lib/portainer/self-import');
      await advanceSelfImport().catch(err => console.warn('[import] own stack:', err instanceof Error ? err.message : err));
      const status = await rqlite.getStatus().catch(() => null) as { store?: { raft?: { state?: string } } } | null;
      if (status?.store?.raft?.state === 'Leader') {
        const last = await readJson<Latest>('update.latest');
        if (!last || Date.now() - Date.parse(last.checked_at) > 6 * 3600_000) await checkForUpdate();
      }
    } catch (err) {
      console.warn('[update] background check failed:', err instanceof Error ? err.message : err);
    }
  };
  // Where this node runs, as soon as it starts: after a restart the record still names the old container, and
  // another node planning an update would report it as missing. Retried until the database takes the write.
  const record = async (attempt: number): Promise<void> => {
    try {
      const { recordSelf } = await import('./nodes');
      await recordSelf();
    } catch (err) {
      if (attempt < 60) setTimeout(() => void record(attempt + 1), 10_000);
      else console.warn('[update] could not record where this node runs:', err instanceof Error ? err.message : err);
    }
  };
  setTimeout(() => void record(0), 5_000);
  // A restarted node closes its own step once the host script has finished (not just when its own /api/health is
  // good), and keeps checking slowly after the fast window; the 60 s tick below stays as the fallback.
  setTimeout(() => void watchSelfFinish().catch(err => console.warn('[update] watching this node\'s restart failed:', err instanceof Error ? err.message : err)), 5_000);
  setTimeout(tick, 60_000);
  g.__bosunUpdateTimer = setInterval(tick, 30 * 60_000);
}
