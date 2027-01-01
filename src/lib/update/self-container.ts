/**
 * Replacing this Bosun's own container, on its host, without a widget.
 *
 * Bosun always runs in Docker. A node records the server and container it runs in (`update.node.<node>`); core reads the
 * container's settings from `docker inspect` on that server and recreates it from the same image name with the new image,
 * keeping the compose project/service labels, environment, mounts, networks, labels and published ports. The old
 * container is kept (stopped, renamed) until the new one is healthy, so a failed update is put back without rebuilding
 * anything. Nothing here names a widget package.
 */
import { DOCKER } from '@/lib/docker/cli';
import { redactCommandText } from '@/lib/security/redact-command';
import { runOnServerId } from '@/lib/ssh/connection-pool';

export interface BosunContainer {
  id: string;
  /** Container name, without Docker's leading slash. */
  name: string;
  /** The image reference the container runs (e.g. ghcr.io/owner/bosun:dev). */
  image: string;
  /** The tag the stored compose file uses (the label an update left, else the image reference). */
  composeImage: string;
  /** The compose project and service labels, when the container belongs to a Compose stack. */
  project: string | null;
  service: string | null;
  running: boolean;
}

export interface InspectedBosunContainer extends BosunContainer {
  /** The full `docker inspect` object, used to recreate the container with the same settings. */
  raw: Record<string, unknown>;
  /**
   * The `Config` of the image the container was created from. Settings equal to it came from the old image, not from
   * whoever created the container, so they are left out and the new image supplies its own (BOSUN_COMMIT, PATH, CMD, …).
   */
  imageConfig?: Record<string, unknown>;
}

export interface ReplaceOptions {
  /** This node replaces itself: the work continues on the host after the SSH answer, because the old process dies. */
  self: boolean;
  /** How long the host waits for the new container before it puts the old one back. */
  healthTimeoutSec?: number;
  /** For a self update, the target commit the health endpoint must report. */
  commit?: string;
  /**
   * The newest database schema the previous container (the build running this code) can open. The host script does not
   * put that container back when the database has moved past it: it would refuse to start. Omitted: always restore.
   */
  schemaVersion?: number;
  /** How many times the host script asks the new container for the database version before giving up. */
  schemaAttempts?: number;
  /** Seconds between those attempts. */
  schemaSleepSec?: number;
}

export interface ReplaceResult {
  name: string;
  image: string;
  /** Name of the stopped old container kept for a rollback (removed by the host once the new one is healthy). */
  backup: string;
  /** The old image reference. */
  previous: string;
  /** True when the host only started the replacement and returns before it finishes (a self update). */
  detached: boolean;
}

export const DEFAULT_SELF_HEALTH_SEC = 240;

/**
 * Run inside a Bosun container: print the database's current schema version, or exit non-zero when it cannot be read.
 * It asks the node's own rqlite with the credentials every container derives from AUTH_SECRET (src/lib/secrets.js);
 * the credentials stay inside the container and are never printed.
 */
export const DB_SCHEMA_JS = "const s=require('/app/src/lib/secrets.js');"
  + "const c=s.rqliteCredentials();"
  + "const h=c?{Authorization:'Basic '+Buffer.from(c.username+':'+c.password).toString('base64')}:{};"
  + "const u='http://127.0.0.1:'+(process.env.RQLITE_HTTP_PORT||'4001')+'/db/query?level=none';"
  + "fetch(u,{method:'POST',headers:Object.assign({},h,{'Content-Type':'application/json'}),"
  + "body:JSON.stringify([['SELECT MAX(version) FROM schema_migrations']]),signal:AbortSignal.timeout(8000)})"
  + ".then(r=>r.json()).then(j=>{const q=j&&j.results&&j.results[0];const v=q&&q.values&&q.values[0]&&q.values[0][0];"
  + "if(v===undefined||v===null)process.exit(1);process.stdout.write(String(v));})"
  + ".catch(()=>process.exit(1));";

/**
 * Shell: print the database's schema version read from inside the container named by `target` (a shell expression),
 * empty when it cannot be read. Retried because a crash-looping container is only running between restarts.
 */
const readSchemaSh = (target: string, attempts: number, sleepSec: number) => `read_schema() {
  i=0
  v=''
  while [ "$i" -lt ${attempts} ]; do
    i=$((i + 1))
    v=$($D exec ${target} node -e "$SCHEMA_JS" 2>/dev/null | tr -dc '0-9')
    [ -z "$v" ] || break
    [ "$i" -ge ${attempts} ] || sleep ${sleepSec}
  done
  printf '%s' "$v"
}`;

/**
 * Run inside the new container: exits 0 when Bosun answers healthy on the expected commit (BOSUN_EXPECT_COMMIT).
 * Exported for the tests, which run it against a fake health answer.
 */
export const SELF_HEALTH_PORT = 3042;
export const HEALTH_JS = "const want=String(process.env.BOSUN_EXPECT_COMMIT||'');"
  + `fetch('http://127.0.0.1:${SELF_HEALTH_PORT}/api/health').then(r=>r.json()).then(j=>process.exit((want&&j&&(j.status==='ok'||j.status==='degraded')`
  + "&&String(j.version&&j.version.commit||'').startsWith(want))?0:1)).catch(()=>process.exit(1))";
const NON_SELF_WAIT_SEC = 5;

const str = (v: unknown): string => (typeof v === 'string' ? v : v == null ? '' : String(v));
const arr = (v: unknown): unknown[] => (Array.isArray(v) ? v : []);
const obj = (v: unknown): Record<string, unknown> => (v && typeof v === 'object' && !Array.isArray(v) ? v as Record<string, unknown> : {});
const num = (v: unknown): number => (typeof v === 'number' && Number.isFinite(v) ? v : Number(v) || 0);
const isTrue = (v: unknown) => v === true;

const COMPOSE_PROJECT = 'com.docker.compose.project';
const COMPOSE_SERVICE = 'com.docker.compose.service';
const COMPOSE_PREFIX = 'com.docker.compose.';

/** Single-quote a value for a POSIX shell. */
export const shq = (s: string) => `'${s.replace(/'/g, `'\\''`)}'`;

/**
 * The tag the container was created with (its compose file names it, e.g. ghcr.io/owner/bosun:dev), when it is a tag.
 * After an update that tag is moved to the new image, as the old widget retag did, so a later `docker compose up` from
 * the stored compose file keeps the new image instead of going back to the old one. Image ids and digests are left alone.
 */
export function composeTag(ref: string): string {
  const r = ref.trim();
  if (!r || r.startsWith('sha256:') || r.includes('@') || /[^a-z0-9._/:-]/.test(r)) return '';
  // A commit tag (:sha-abc1234) names one build for good; it is never moved to another image.
  if (/:sha-[0-9a-f]{7,40}$/.test(r)) return '';
  return r;
}

/**
 * The label that remembers the compose file's tag on a container an update created. That container runs a commit tag
 * (:sha-…), so without the label a later update or rollback would not know which tag the stored compose file uses.
 */
export const COMPOSE_IMAGE_LABEL = 'io.bosun.compose-image';

/** The name of the stopped old container kept for a rollback. */
export const backupName = (name: string) => `${name}-bosun-prev`;

const same = (a: unknown, b: unknown) => JSON.stringify(a ?? null) === JSON.stringify(b ?? null);

/**
 * The Docker arguments that recreate a container from an inspect object, with another image. Exported for the tests.
 *
 * `docker inspect` merges the image's own settings into the container's `Config` (its ENV, labels, entrypoint, command,
 * working directory, user, health check and exposed ports). Passing those back with `docker create` would pin the OLD
 * image's values onto the new one: the new Bosun would report the old BOSUN_COMMIT, run the old command and keep the old
 * revision label. With `imageConfig` (the old image's `Config`), every setting equal to the image's is left out.
 *
 * The `com.docker.compose.*` labels are the exception: they name the stack the container belongs to, not the image it
 * runs. Compose also puts project, service and version on the images it builds (`docker compose build`), so they would
 * look like image defaults; the image an update pulls is built in CI, not by Compose, and does not put them back.
 */
export function createArgs(raw: Record<string, unknown>, image: string, imageConfig?: Record<string, unknown>, extraLabels: Record<string, string> = {}): string[] {
  const config = obj(raw.Config);
  const host = obj(raw.HostConfig);
  const img = obj(imageConfig);
  const fromImage = imageConfig !== undefined;
  const imageEnv = new Set(arr(img.Env).map(str));
  const imageLabels = obj(img.Labels);
  const labels = {
    ...Object.fromEntries(Object.entries(obj(config.Labels)).filter(([k, v]) =>
      k.startsWith(COMPOSE_PREFIX) || !(k in imageLabels && str(imageLabels[k]) === str(v)))),
    ...extraLabels,
  };
  const args: string[] = [];

  const name = str(raw.Name).replace(/^\//, '');
  if (name) args.push(`--name=${name}`);

  for (const e of arr(config.Env)) if (str(e) && !imageEnv.has(str(e))) args.push(`--env=${str(e)}`);
  for (const [k, v] of Object.entries(labels)) args.push(`--label=${k}=${str(v)}`);

  if (str(config.User) && !(fromImage && str(config.User) === str(img.User))) args.push(`--user=${str(config.User)}`);
  if (str(config.WorkingDir) && !(fromImage && str(config.WorkingDir) === str(img.WorkingDir))) args.push(`--workdir=${str(config.WorkingDir)}`);

  // The entrypoint and command only when the container overrode the image's: a new image may start differently.
  const entrypointFromImage = fromImage && same(config.Entrypoint, img.Entrypoint);
  const cmdFromImage = entrypointFromImage && same(config.Cmd, img.Cmd);
  const entrypoint = entrypointFromImage ? [] : arr(config.Entrypoint).map(str).filter(Boolean);
  if (entrypoint.length) args.push(`--entrypoint=${entrypoint[0]}`);
  const cmd = cmdFromImage ? [] : [...entrypoint.slice(1), ...arr(config.Cmd).map(str)];

  // Ports: publish the bindings the old container had and expose the rest.
  const bindings = obj(host.PortBindings);
  const imageExposed = new Set(Object.keys(obj(img.ExposedPorts)));
  const exposed = new Set(Object.keys(obj(config.ExposedPorts)).filter(port => !imageExposed.has(port)));
  for (const [port, list] of Object.entries(bindings)) {
    exposed.delete(port);
    const items = arr(list);
    if (!items.length) { args.push(`--expose=${port}`); continue; }
    for (const item of items) {
      const b = obj(item);
      const hostIp = str(b.HostIp);
      const hostPort = str(b.HostPort);
      const spec = !hostPort ? port : hostIp ? `${hostIp}:${hostPort}:${port}` : `${hostPort}:${port}`;
      args.push(`--publish=${spec}`);
    }
  }
  for (const port of Array.from(exposed)) args.push(`--expose=${port}`);

  // Mounts: named volumes and bind mounts, with the same read/write mode.
  const mounts = arr(raw.Mounts);
  if (mounts.length) {
    for (const m of mounts) {
      const mount = obj(m);
      const type = str(mount.Type);
      const destination = str(mount.Destination);
      if (!destination) continue;
      if (type === 'tmpfs') { args.push(`--tmpfs=${destination}`); continue; }
      const source = type === 'volume' ? str(mount.Name) : str(mount.Source);
      if (!source) continue;
      args.push(`--volume=${source}:${destination}${mount.RW === false ? ':ro' : ''}`);
    }
  } else {
    for (const b of arr(host.Binds)) if (str(b)) args.push(`--volume=${str(b)}`);
  }
  if (!mounts.some(m => str(obj(m).Type) === 'tmpfs')) {
    for (const [dest, options] of Object.entries(obj(host.Tmpfs))) args.push(`--tmpfs=${dest}${options ? `:${str(options)}` : ''}`);
  }

  // Networks and their DNS aliases (Compose's service names live here).
  const networks = obj(obj(raw.NetworkSettings).Networks);
  for (const [net, settings] of Object.entries(networks)) {
    args.push(`--network=${net}`);
    for (const alias of arr(obj(settings).Aliases).map(str).filter(Boolean)) args.push(`--network-alias=${alias}`);
  }
  if (!Object.keys(networks).length) {
    const mode = str(host.NetworkMode);
    if (mode && mode !== 'default' && mode !== 'bridge') args.push(`--network=${mode}`);
  }

  const restart = obj(host.RestartPolicy);
  const policy = str(restart.Name);
  if (policy && policy !== 'no') {
    const retries = num(restart.MaximumRetryCount);
    args.push(`--restart=${policy}${policy === 'on-failure' && retries > 0 ? `:${retries}` : ''}`);
  }

  for (const h of arr(host.ExtraHosts).map(str).filter(Boolean)) args.push(`--add-host=${h}`);
  for (const c of arr(host.CapAdd).map(str).filter(Boolean)) args.push(`--cap-add=${c}`);
  for (const c of arr(host.CapDrop).map(str).filter(Boolean)) args.push(`--cap-drop=${c}`);
  for (const d of arr(host.Devices)) {
    const device = obj(d);
    const hostPath = str(device.PathOnHost);
    if (!hostPath) continue;
    const inPath = str(device.PathInContainer) || hostPath;
    const perms = str(device.CgroupPermissions);
    args.push(`--device=${hostPath}:${inPath}${perms ? `:${perms}` : ''}`);
  }
  for (const s of arr(host.SecurityOpt).map(str).filter(Boolean)) args.push(`--security-opt=${s}`);
  if (isTrue(host.Privileged)) args.push('--privileged');
  if (str(host.PidMode)) args.push(`--pid=${str(host.PidMode)}`);
  if (str(host.IpcMode)) args.push(`--ipc=${str(host.IpcMode)}`);
  const shm = num(host.ShmSize);
  if (shm > 0 && shm !== 67108864) args.push(`--shm-size=${shm}`);
  for (const u of arr(host.Ulimits)) {
    const ulimit = obj(u);
    const ulimitName = str(ulimit.Name);
    if (ulimitName) args.push(`--ulimit=${ulimitName}=${num(ulimit.Soft)}:${num(ulimit.Hard)}`);
  }
  const log = obj(host.LogConfig);
  if (str(log.Type) && str(log.Type) !== 'json-file') args.push(`--log-driver=${str(log.Type)}`);
  for (const [k, v] of Object.entries(obj(log.Config))) args.push(`--log-opt=${k}=${str(v)}`);
  for (const d of arr(host.Dns).map(str).filter(Boolean)) args.push(`--dns=${d}`);
  for (const d of arr(host.DnsSearch).map(str).filter(Boolean)) args.push(`--dns-search=${d}`);
  for (const d of arr(host.DnsOptions).map(str).filter(Boolean)) args.push(`--dns-option=${d}`);
  for (const g of arr(host.GroupAdd).map(str).filter(Boolean)) args.push(`--group-add=${g}`);
  const oom = num(host.OomScoreAdj);
  if (oom !== 0) args.push(`--oom-score-adj=${oom}`);
  if (isTrue(host.ReadonlyRootfs)) args.push('--read-only');
  for (const [k, v] of Object.entries(obj(host.Sysctls))) args.push(`--sysctl=${k}=${str(v)}`);
  if (str(host.Runtime) && str(host.Runtime) !== 'runc') args.push(`--runtime=${str(host.Runtime)}`);
  if (isTrue(host.Init)) args.push('--init');
  const stopSignal = str(config.StopSignal);
  if (stopSignal && !(fromImage && stopSignal === str(img.StopSignal))) args.push(`--stop-signal=${stopSignal}`);
  const stopTimeout = num(config.StopTimeout);
  if (stopTimeout > 0) args.push(`--stop-timeout=${stopTimeout}`);
  if (num(host.Memory) > 0) args.push(`--memory=${num(host.Memory)}`);
  if (num(host.NanoCpus) > 0) args.push(`--cpus=${num(host.NanoCpus) / 1e9}`);
  if (num(host.CpuShares) > 0) args.push(`--cpu-shares=${num(host.CpuShares)}`);
  if (num(host.CpuQuota) !== 0) args.push(`--cpu-quota=${num(host.CpuQuota)}`);
  if (num(host.CpuPeriod) > 0) args.push(`--cpu-period=${num(host.CpuPeriod)}`);
  if (str(host.CpusetCpus)) args.push(`--cpuset-cpus=${str(host.CpusetCpus)}`);
  if (num(host.PidsLimit) > 0) args.push(`--pids-limit=${num(host.PidsLimit)}`);
  if (str(host.CgroupParent)) args.push(`--cgroup-parent=${str(host.CgroupParent)}`);
  for (const r of arr(host.DeviceCgroupRules).map(str).filter(Boolean)) args.push(`--device-cgroup-rule=${r}`);
  for (const [k, v] of Object.entries(obj(host.StorageOpt))) args.push(`--storage-opt=${k}=${str(v)}`);

  const health = fromImage && same(config.Healthcheck, img.Healthcheck) ? {} : obj(config.Healthcheck);
  const test = arr(health.Test).map(str);
  if (test[0] === 'NONE') args.push('--no-healthcheck');
  else if (test.length) {
    const command = test[0] === 'CMD-SHELL' ? test[1] ?? '' : test.slice(1).join(' ');
    if (command) args.push(`--health-cmd=${command}`);
    const interval = duration(num(health.Interval));
    const timeout = duration(num(health.Timeout));
    const start = duration(num(health.StartPeriod));
    if (interval) args.push(`--health-interval=${interval}`);
    if (timeout) args.push(`--health-timeout=${timeout}`);
    if (start) args.push(`--health-start-period=${start}`);
    if (num(health.Retries) > 0) args.push(`--health-retries=${num(health.Retries)}`);
  }

  args.push(image);
  for (const c of cmd) args.push(c);
  return args;
}

/** A Go duration string from nanoseconds. */
function duration(ns: number): string {
  if (ns <= 0) return '';
  if (ns % 1e9 === 0) return `${ns / 1e9}s`;
  if (ns % 1e6 === 0) return `${ns / 1e6}ms`;
  return `${ns}ns`;
}

function summarize(raw: Record<string, unknown>): InspectedBosunContainer {
  const config = obj(raw.Config);
  const labels = obj(config.Labels);
  return {
    id: str(raw.Id),
    name: str(raw.Name).replace(/^\//, ''),
    image: str(config.Image),
    composeImage: str(labels[COMPOSE_IMAGE_LABEL]) || str(config.Image),
    project: str(labels[COMPOSE_PROJECT]) || null,
    service: str(labels[COMPOSE_SERVICE]) || null,
    running: isTrue(obj(raw.State).Running),
    raw,
  };
}

export type SelfContainerSettled = 'ready' | 'waiting' | 'unknown';
export type SelfBackupState = 'none' | 'running' | 'stopped' | 'unknown';

export interface SelfContainerState {
  settled: SelfContainerSettled;
  /** The `-bosun-prev` container: absent, running, or stopped and left behind. */
  backup: SelfBackupState;
  /** This node's container name, when the host could read it. */
  name?: string;
}

/**
 * One read-only command that answers whether the host script has finished with this node's container: the container
 * is running and the `-bosun-prev` backup is gone. Exit 0 prints `id|name`; 4 = this container is not running;
 * 5 = backup is running; 6 = backup is stopped and was left behind; 3 = the host could not be read. The same
 * docker-or-sudo prelude as the replace/restore scripts is used.
 */
export function settleCommand(containerId: string): string {
  return `${DOCKER}
cur=$($D inspect --type container --format '{{.Name}}|{{.State.Running}}|{{.Id}}' ${shq(containerId)} 2>/dev/null) || exit 3
name=$(printf '%s' "$cur" | cut -d'|' -f1 | cut -c2-)
running=$(printf '%s' "$cur" | cut -d'|' -f2)
id=$(printf '%s' "$cur" | cut -d'|' -f3)
[ "$running" = true ] || exit 4
[ -n "$name" ] && [ -n "$id" ] || exit 3
b=$($D inspect --type container --format '{{.State.Running}}' "$name-bosun-prev" 2>/dev/null) || b=''
if [ -z "$b" ]; then printf '%s|%s\\n' "$id" "$name"; exit 0; fi
case "$b" in
  true) printf '%s|%s\\n' "$id" "$name"; exit 5 ;;
  false) printf '%s|%s\\n' "$id" "$name"; exit 6 ;;
  *) exit 3 ;;
esac
`;
}

const fullId = (id: string) => /^[0-9a-f]{64}$/.test(id);

/** Whether `full` is the same container as `id` (either may be the 12-character short form). */
function sameContainer(id: string, full: string): boolean {
  return fullId(full) && /^[0-9a-f]{12,64}$/.test(id) && full.startsWith(id.slice(0, 12));
}

/**
 * Ask this node's server whether the host script finished successfully. `unknown` (SSH failed, server/container not
 * known) must not close an update early; the 60 s fallback decides then, as it did before this check existed.
 */
export async function selfContainerSettled(serverId: string, containerId: string): Promise<SelfContainerState> {
  const unknown: SelfContainerState = { settled: 'unknown', backup: 'unknown' };
  try {
    const r = await runOnServerId(serverId, settleCommand(containerId), { timeoutMs: 10_000 });
    const [id, name] = r.stdout.trim().split('|');
    const known = { name: name || undefined };
    if (r.exitCode === 0) {
      return sameContainer(containerId, id || '') ? { settled: 'ready', backup: 'none', ...known } : unknown;
    }
    if (r.exitCode === 4) return { settled: 'waiting', backup: 'unknown' };
    if (r.exitCode === 5) return { settled: 'waiting', backup: 'running', ...known };
    if (r.exitCode === 6) return { settled: 'waiting', backup: 'stopped', ...known };
    return unknown;
  } catch {
    return unknown;
  }
}

/** Read a container's settings from its server, over SSH. */
export async function inspectBosunContainer(serverId: string, containerId: string): Promise<InspectedBosunContainer> {
  const r = await runOnServerId(serverId, `${DOCKER}$D inspect --type container --format '{{json .}}' ${shq(containerId)}`, { timeoutMs: 30_000 });
  if (r.exitCode !== 0) throw new Error((r.stderr || r.stdout || `docker inspect exited ${r.exitCode}`).trim().slice(0, 300));
  const text = r.stdout.trim();
  if (!text) throw new Error('docker inspect returned nothing');
  const raw = JSON.parse(text) as Record<string, unknown>;
  const container = summarize(raw);
  if (!container.id || !container.name) throw new Error('docker inspect did not describe a container');
  // The old image's own settings, so they are not pinned onto the new image (see createArgs).
  const imageId = str(raw.Image);
  if (imageId) {
    const ir = await runOnServerId(serverId, `${DOCKER}$D image inspect --format '{{json .Config}}' ${shq(imageId)}`, { timeoutMs: 30_000 });
    const out = ir.stdout.trim();
    if (ir.exitCode !== 0 || !out) throw new Error(`the image of the Bosun container could not be read: ${(ir.stderr || ir.stdout).trim().slice(0, 200)}`);
    container.imageConfig = JSON.parse(out) as Record<string, unknown>;
  }
  return container;
}

/**
 * The host script. It pulls the image, renames the old container, creates the new one from the arguments, starts it,
 * waits for it and removes the old one; on any failure it removes the new one and puts the old one back.
 *
 * A self update cannot wait here: stopping the old container ends this process and the SSH session with it. In that
 * mode the script starts the same work in a detached subshell, waits for the new container to be healthy on the host,
 * and rolls back there if it is not.
 */
export function replaceScript(args: string[], opts: {
  self: boolean; healthTimeoutSec: number; name: string; image: string; commit?: string; as?: string;
  schemaVersion?: number; schemaAttempts?: number; schemaSleepSec?: number;
}): string {
  const create = args.map(a => `  ${shq(a)} \\`).join('\n').replace(/ \\$/, '');
  const health = opts.self ? Math.max(30, Math.floor(opts.healthTimeoutSec)) : NON_SELF_WAIT_SEC;
  const commit = opts.commit ? shq(opts.commit) : "''";
  const prevSchema = Number.isInteger(opts.schemaVersion) && (opts.schemaVersion ?? 0) > 0 ? String(opts.schemaVersion) : "''";
  const attempts = Math.max(1, Math.floor(opts.schemaAttempts ?? 5));
  const sleepSec = Math.max(0, Math.floor(opts.schemaSleepSec ?? 2));
  return `#!/bin/sh
set -u
D=docker
$D ps >/dev/null 2>&1 || { command -v sudo >/dev/null 2>&1 && sudo -n docker ps >/dev/null 2>&1 && D='sudo -n docker'; }
$D ps >/dev/null 2>&1 || { echo 'ERROR: Docker is not available to this account'; exit 0; }
errf=$(mktemp) || { echo 'ERROR: cannot create a temporary file'; exit 0; }
trap 'rm -f "$errf"' EXIT
lastline() { tr -d '\\r' < "$errf" | sed '/^$/d' | tail -n 3 | tr '\\n' ' ' | cut -c1-400; }
fail() { printf 'ERROR: %s\\n' "$*"; exit 0; }
NAME=${shq(opts.name)}
IMG=${shq(opts.image)}
COMMIT=${commit}
HEALTH_JS=${shq(HEALTH_JS)}
SCHEMA_JS=${shq(DB_SCHEMA_JS)}
PREV_SCHEMA=${prevSchema}
AS=${shq(composeTag(opts.as ?? ''))}
BACKUP="$NAME-bosun-prev"
NEWID=''
WASRUN=false
${readSchemaSh('"$NEWID"', attempts, sleepSec)}
rollback() {
  # The database may have moved past the previous build, which then refuses to start. Keep the new container instead:
  # a node that is down either way is better off on the build that can open its database. Unknown: restore as before.
  if [ -n "$PREV_SCHEMA" ] && [ -n "$NEWID" ]; then
    db=$(read_schema)
    if [ -n "$db" ] && [ "$db" -gt "$PREV_SCHEMA" ]; then
      fail "$1. The database is now at schema version $db and the previous build only supports $PREV_SCHEMA, so the previous container was not restored; $NAME is left in place. To go back, restore a database export taken before the update together with the old image"
    fi
  fi
  [ -z "$NEWID" ] || $D rm -f "$NEWID" >/dev/null 2>&1
  if ! $D rename "$BACKUP" "$NAME" >/dev/null 2>"$errf"; then
    fail "$1; and the old container could not be renamed back (it is still there as $BACKUP): $(lastline)"
  fi
  [ "$WASRUN" != true ] || $D start "$NAME" >/dev/null 2>&1
  fail "$1 (the old container $NAME was restored)"
}
create_container() {
$D create \\
${create}
}
worker() {
  WASRUN=$($D inspect --type container --format '{{.State.Running}}' "$NAME" 2>/dev/null || echo false)
  if $D inspect --type container --format '{{.Id}}' "$BACKUP" >/dev/null 2>&1; then
    if [ "$($D inspect --type container --format '{{.State.Running}}' "$BACKUP" 2>/dev/null)" = true ]; then
      fail "a container named $BACKUP is still running; remove it first"
    fi
    $D rm -f "$BACKUP" >/dev/null 2>&1 || fail "the old backup container $BACKUP could not be removed: $(lastline)"
  fi
  $D rename "$NAME" "$BACKUP" >/dev/null 2>"$errf" || fail "the container could not be renamed: $(lastline)"
  NEWID=$(create_container 2>"$errf") || { NEWID=''; rollback "creating the new container failed: $(lastline)"; }
  NEWID=$(printf '%s\\n' "$NEWID" | tail -n 1)
  case "$NEWID" in ''|*[!0-9a-f]*) NEWID=''; rollback 'docker create gave an unexpected answer' ;; esac
  [ "$WASRUN" != true ] || $D stop "$BACKUP" >/dev/null 2>"$errf" || rollback "the old container could not be stopped: $(lastline)"
  $D start "$NEWID" >/dev/null 2>"$errf" || rollback "the new container could not be started: $(lastline)"
  st=$($D inspect --type container --format '{{.State.Status}}' "$NEWID" 2>/dev/null || echo gone)
  case "$st" in running) ;; *) rollback "the new container did not stay running ($st)" ;; esac
  if [ "${opts.self ? 'yes' : 'no'}" = yes ]; then
    i=0
    has_health=$($D inspect --type container --format '{{if .Config.Healthcheck}}yes{{else}}no{{end}}' "$NEWID" 2>/dev/null || echo no)
    stable=0
    while [ "$i" -lt ${health} ]; do
      sleep 2; i=$((i + 2))
      st=$($D inspect --type container --format '{{.State.Status}} {{if .State.Health}}{{.State.Health.Status}}{{else}}none{{end}}' "$NEWID" 2>/dev/null || echo gone)
      case "$st" in
        gone|exited|dead) rollback "the new container stopped ($st)" ;;
        'running healthy') break ;;
        'running unhealthy') rollback 'the new container reported unhealthy' ;;
        'running starting') ;;
        'running none') stable=$((stable + 2)); [ "$stable" -lt 30 ] || break ;;
      esac
    done
    case "$st" in
      'running healthy') ;;
      'running none') [ "$stable" -ge 30 ] || rollback 'the new container did not become healthy in time' ;;
      *) rollback 'the new container did not become healthy in time' ;;
    esac
    if [ "$COMMIT" != '' ]; then
      ok=0
      for _ in 1 2 3 4 5 6 7 8 9 10; do
        # The commit goes in as an environment variable: expanded into the script it would be a bare JS token
        # (startsWith(1135f93…) is a syntax error), and the check would fail on every update.
        if $D exec -e BOSUN_EXPECT_COMMIT="$COMMIT" "$NEWID" node -e "$HEALTH_JS" >/dev/null 2>&1; then ok=1; break; fi
        sleep 2
      done
      [ "$ok" = 1 ] || rollback "the new Bosun did not answer as commit $COMMIT"
    fi
    $D rm -f "$BACKUP" >/dev/null 2>&1 || true
  fi
  # Keep the compose file's tag on the image that now runs (see composeTag).
  [ -z "$AS" ] || [ "$AS" = "$IMG" ] || $D tag "$IMG" "$AS" >/dev/null 2>&1 || true
  echo "DONE replaced $NAME with $IMG"
}
$D pull "$IMG" >/dev/null 2>"$errf" || fail "pulling the image failed (the old container was not changed): $(lastline)"
if [ "${opts.self ? 'yes' : 'no'}" = yes ]; then
  trap - EXIT
  ( trap '' HUP PIPE; worker ) </dev/null >/dev/null 2>&1 &
  echo "DONE started replacing $NAME with $IMG"
else
  worker
fi
`;
}

/** Recreate a Bosun container on its server with another image, keeping the old one for a rollback. */
export async function replaceBosunContainer(
  serverId: string, container: InspectedBosunContainer, image: string, opts: ReplaceOptions,
): Promise<ReplaceResult> {
  const tag = composeTag(container.composeImage);
  const args = createArgs(container.raw, image, container.imageConfig, tag ? { [COMPOSE_IMAGE_LABEL]: tag } : {});
  const script = replaceScript(args, {
    self: opts.self,
    healthTimeoutSec: opts.healthTimeoutSec ?? DEFAULT_SELF_HEALTH_SEC,
    name: container.name,
    image,
    commit: opts.commit,
    as: container.composeImage,
    schemaVersion: opts.schemaVersion,
    schemaAttempts: opts.schemaAttempts,
    schemaSleepSec: opts.schemaSleepSec,
  });
  const r = await runOnServerId(serverId, `printf %s ${shq(Buffer.from(script).toString('base64'))} | base64 -d | sh`, {
    timeoutMs: (opts.self ? 20 : 15) * 60_000,
  });
  const out = `${r.stdout}\n${r.stderr}`.trim();
  if (r.exitCode !== 0 || /(^|\n)ERROR:/.test(out) || !/(^|\n)DONE /.test(out)) {
    throw new Error(out.split(/\r?\n/).filter(Boolean).slice(-3).join(' ').slice(0, 500) || `the host script exited ${r.exitCode}`);
  }
  return { name: container.name, image, backup: backupName(container.name), previous: container.image, detached: opts.self };
}

/** Remove the stopped old container once a non-self node answered on the new version. Never throws. */
export async function removeBosunBackup(serverId: string, name: string): Promise<void> {
  try {
    await runOnServerId(serverId, `${DOCKER}$D rm -f ${shq(backupName(name))} >/dev/null 2>&1 || true`, { timeoutMs: 60_000 });
  } catch { /* the next update removes a stale backup before it starts */ }
}

/** The host script that puts the previous Bosun container back (see restoreBosunContainer). */
export function restoreScript(name: string, as = '', opts: { schemaAttempts?: number; schemaSleepSec?: number } = {}): string {
  const backup = backupName(name);
  const attempts = Math.max(1, Math.floor(opts.schemaAttempts ?? 5));
  const sleepSec = Math.max(0, Math.floor(opts.schemaSleepSec ?? 2));
  return `#!/bin/sh
set -u
D=docker
$D ps >/dev/null 2>&1 || { command -v sudo >/dev/null 2>&1 && sudo -n docker ps >/dev/null 2>&1 && D='sudo -n docker'; }
$D ps >/dev/null 2>&1 || { echo 'ERROR: Docker is not available to this account'; exit 0; }
NAME=${shq(name)}
BACKUP=${shq(backup)}
# The new container that did not come back is kept, stopped, as <name>-bosun-failed (the one from an earlier failure is
# replaced), and its state and last log lines are reported: without them nobody can tell why it failed.
FAILED="$NAME-bosun-failed"
SCHEMA_JS=${shq(DB_SCHEMA_JS)}
${readSchemaSh('"$NAME"', attempts, sleepSec)}
# The schema version the previous image declares, from its org.bosun.schema-version label (empty when it has none).
prev_schema() {
  img=$($D inspect --type container --format '{{.Image}}' "$BACKUP" 2>/dev/null) || img=''
  [ -n "$img" ] || { printf '%s' ''; return; }
  $D image inspect --format '{{if .Config.Labels}}{{index .Config.Labels "org.bosun.schema-version"}}{{end}}' "$img" 2>/dev/null | tr -dc '0-9'
}
if [ "$($D inspect --type container --format '{{.Name}}' "$BACKUP" 2>/dev/null)" = "/$BACKUP" ] && $D inspect --type container "$NAME" >/dev/null 2>&1; then
  # The database may have moved past the previous build, which then refuses to start. Keep the new container instead.
  # Unknown (an unlabeled image, or a database that cannot be read): restore as before.
  prev=$(prev_schema)
  db=$(read_schema)
  if [ -n "$prev" ] && [ -n "$db" ] && [ "$db" -gt "$prev" ]; then
    echo "REFUSED the database is now at schema version $db and the previous build only supports $prev, so the previous container was not restored; $NAME is left in place. To go back, restore a database export taken before the update together with the old image"
    exit 0
  fi
  echo "FAILED_STATE $($D inspect --type container --format '{{.State.Status}}, exit code {{.State.ExitCode}}, {{.RestartCount}} restarts{{if .State.Health}}, health {{.State.Health.Status}}{{end}}' "$NAME" 2>/dev/null)"
  $D logs --tail 12 "$NAME" 2>&1 | tail -n 12 | sed 's/^/FAILED_LOG /'
  $D update --restart=no "$NAME" >/dev/null 2>&1 || true
  $D stop "$NAME" >/dev/null 2>&1 || true
  $D rm -f "$FAILED" >/dev/null 2>&1 || true
  $D rename "$NAME" "$FAILED" >/dev/null 2>&1 || $D rm -f "$NAME" >/dev/null 2>&1 || true
fi
$D rm -f "$NAME" >/dev/null 2>&1 || true
$D rename "$BACKUP" "$NAME" >/dev/null 2>&1 || { echo "ERROR: the previous container $BACKUP is not there to restore"; exit 0; }
$D start "$NAME" >/dev/null 2>&1 || { echo "ERROR: the previous container $NAME could not be started"; exit 0; }
AS=${shq(composeTag(as))}
if [ -n "$AS" ]; then
  PREV=$($D inspect --type container --format '{{.Image}}' "$NAME" 2>/dev/null)
  [ -z "$PREV" ] || $D tag "$PREV" "$AS" >/dev/null 2>&1 || true
fi
echo "DONE restored $NAME"
`;
}

export async function restoreBosunContainer(serverId: string, name: string, as = '', opts: { schemaAttempts?: number; schemaSleepSec?: number } = {}): Promise<string> {
  const script = restoreScript(name, as, opts);
  try {
    const r = await runOnServerId(serverId, `printf %s ${shq(Buffer.from(script).toString('base64'))} | base64 -d | sh`, { timeoutMs: 5 * 60_000 });
    const out = `${r.stdout}\n${r.stderr}`.trim();
    // The previous build cannot open the database any more, so it was not put back; the sentence says why.
    const refused = /^REFUSED (.*)$/m.exec(out)?.[1]?.trim();
    if (refused) return refused;
    const state = /^FAILED_STATE (.*)$/m.exec(out)?.[1]?.trim();
    const logs = out.split(/\r?\n/).filter(l => l.startsWith('FAILED_LOG ')).map(l => l.slice(11).trim()).filter(Boolean).slice(-4);
    const failed = state
      ? `; the new container (${state}) is kept stopped as ${name}-bosun-failed${logs.length ? `, its last lines: ${redactCommandText(logs.join(' | ')).slice(0, 600)}` : ''}`
      : '';
    const rest = out.replace(/^FAILED_(LOG|STATE) .*$/gm, '').trim();
    return /(^|\n)DONE /.test(rest) ? `rolled back to the previous image${failed}` : `could not roll back: ${rest.slice(0, 300)}${failed}`;
  } catch (e) {
    return `could not roll back: ${e instanceof Error ? e.message : String(e)}`;
  }
}
