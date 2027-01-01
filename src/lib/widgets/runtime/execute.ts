/**
 * Server side of the declarative widget runtime: finding a widget type's spec, running its
 * actions and fetching its data. Everything here is called after the route has authenticated
 * the caller and checked the permission the spec names.
 */

import { rqlite, rowsToObjects } from '@/lib/db/rqlite-client';
import { checkRegistryImages, parseLocalImageRows, registryLoginById, registryLogins, testRegistryLogin } from '@/lib/collect/registry-run';
import { createRegistryClient } from '@/lib/collect/registry-client';
import { createRegistryBudget, normalizeRegistry } from '@/lib/collect/registry-budget';
import { decrypt } from '@/lib/crypto/keys';
import { getMasterKey } from '@/lib/secrets';
import { getCachedDataset, putCachedDataset, invalidateAllDatasetCache } from './dataset-memory-cache';
import { runOnServerId } from '@/lib/ssh/connection-pool';
import { hostExecCommand } from '@/lib/exec/host-command';
import { loadShellTarget, assertShellAccountSafe, runOnShellTarget, ShellUnavailableError } from '@/lib/ssh/shell-target';
import { validateWidgetSpec, applyConfigFilters, evalCond, fillTemplate, type ActionSpec, type DataSpec, type RunAs, type WidgetSpec } from '@/lib/widgets/runtime/spec';
import { commandFor, renderCommand, validateParams } from '@/lib/widgets/runtime/command';
import { shapeData } from '@/lib/widgets/runtime/data';
import { buildScriptInvocation, buildCancelInvocation, parseScriptOutput, scriptFileFor, validateParamValue, validateParamValues } from '@/lib/widgets/runtime/script-run';
import { typedParams, selectVariant, resolveScriptArgs, type ActionContext } from '@/lib/widgets/runtime/script-action';
import { getPackageFile } from '@/lib/widgets/materialize-db';
import { loadLookups } from '@/lib/widgets/runtime/lookups';
import { dataSectionFor } from '@/lib/widgets/runtime/store-data';
import { configValue } from '@/lib/collect/package-state';
import { getPackageSecrets } from '@/lib/widgets/package-secrets';
import { resolveCredentialUses, CredentialError, type ResolvedCredentials } from '@/lib/widgets/credentials';
import type { CredentialKindDef } from '@/lib/widgets/credentials-schema';
import type { CredentialUse, ScriptSpec } from '@/lib/widgets/runtime/spec-v2';
import { composeScript, includePathsFor } from '@/lib/widgets/runtime/script-compose';
import { scriptExtensionFor } from '@/lib/widgets/runtime/platform-ids';
import { findAdapter } from '@/lib/os/registry';
import { platformOrDefault, type PlatformId } from '@/lib/os/platforms';

export class RuntimeError extends Error {
  status: number;
  code: string;
  constructor(message: string, status = 400, code = 'RUNTIME_ERROR') {
    super(message);
    this.status = status;
    this.code = code;
  }
}

function platformUnsupported(platform: PlatformId): RuntimeError {
  const name = findAdapter(platform)?.manifest.name ?? platform;
  return new RuntimeError(`This widget is not available on ${name} hosts`, 409, 'PLATFORM_UNSUPPORTED');
}

export interface LoadedSpec {
  type: string;
  packageId: string;
  spec: WidgetSpec;
  /** Hosts the package's manifest lets its lookups contact. */
  network: string[];
  /** Credential kinds the package declares (see credentials-schema.ts). */
  credentials: CredentialKindDef[];
}

const SPEC_TTL_MS = 15_000;
const g = globalThis as unknown as { __bosunSpecCache?: Map<string, { at: number; value: LoadedSpec | null }> };
const specCache = g.__bosunSpecCache ?? (g.__bosunSpecCache = new Map());
const pollRequested = new Map<string, number>();

/** Forget cached specs and command results (after a package is installed or removed). */
export function invalidateRuntimeCache(): void {
  specCache.clear();
}

/**
 * The spec of an enabled, package-provided widget type, or null when the type has none.
 * The stored spec is validated again against the package's registered permissions, so a
 * row that was changed outside the package installer is never run.
 */
export async function loadWidgetSpec(type: string): Promise<LoadedSpec | null> {
  const hit = specCache.get(type);
  if (hit && Date.now() - hit.at < SPEC_TTL_MS) return hit.value;
  let value: LoadedSpec | null = null;
  const r = await rqlite.query('SELECT package_id, spec, enabled FROM custom_widgets WHERE type = ? AND package_id IS NOT NULL AND spec IS NOT NULL', [type], { level: 'none' });
  const row = rowsToObjects(r)[0];
  if (row && Number(row.enabled) === 1) {
    const perms = await rqlite.query('SELECT id FROM permission_definitions WHERE source = ?', [`package:${row.package_id}`], { level: 'none' });
    const meta = await packageMetaOf(String(row.package_id));
    let raw: unknown = null;
    try { raw = JSON.parse(String(row.spec)); } catch { raw = null; }
    const v = validateWidgetSpec(raw, (perms.values ?? []).map(p => String(p[0])), String(row.package_id), meta.credentials.map(c => c.id));
    if (v.ok) value = { type, packageId: String(row.package_id), spec: v.value, network: meta.network, credentials: meta.credentials };
  }
  specCache.set(type, { at: Date.now(), value });
  return value;
}

async function packageMetaOf(packageId: string): Promise<{ network: string[]; credentials: CredentialKindDef[] }> {
  const r = rowsToObjects(await rqlite.query('SELECT manifest FROM widget_packages WHERE id = ?', [packageId], { level: 'none' }))[0];
  try {
    const m = JSON.parse(String(r?.manifest ?? '{}'));
    const network = Array.isArray(m.network) ? m.network.filter((h: unknown): h is string => typeof h === 'string') : [];
    const credentials = Array.isArray(m.credentials)
      ? m.credentials.filter((c: unknown): c is CredentialKindDef => !!c && typeof c === 'object' && typeof (c as { id?: unknown }).id === 'string')
      : [];
    return { network, credentials };
  } catch { return { network: [], credentials: [] }; }
}

interface ServerInfo { id: string; platform: PlatformId }

export async function loadServer(serverId: string): Promise<ServerInfo> {
  const r = await rqlite.query('SELECT id, platform FROM servers WHERE id = ?', [serverId]);
  const row = r.values?.[0];
  if (!row) throw new RuntimeError('Server not found', 404, 'NOT_FOUND');
  return { id: String(row[0]), platform: platformOrDefault(row[1]) };
}

export interface CommandOutput {
  stdout: string;
  stderr: string;
  exitCode: number;
  timedOut: boolean;
  /** Stopped because the caller aborted (a cancelled job). */
  aborted?: boolean;
}

/** Extras for a long-running run: live output and a way to stop it. */
export interface RunExtras {
  onData?: (text: string, isErr: boolean) => void;
  signal?: AbortSignal;
  /** A larger cap for a script whose output is a frame (a snapshot display), default MAX_OUTPUT. */
  maxOutput?: number;
}

/**
 * Run a command as the account the spec asks for: `service` is the privileged service account,
 * `shell` the non-admin account (re-verified first, Linux only).
 */
async function runAs(server: ServerInfo, as: RunAs, command: string, timeoutSec: number, stdin?: string, extra: RunExtras = {}): Promise<CommandOutput> {
  try {
    if (as === 'shell') {
      const target = await loadShellTarget(server.id);
      await assertShellAccountSafe(target);
      const r = await runOnShellTarget(target, command, { timeoutMs: timeoutSec * 1000, stdin, ...extra });
      return { stdout: r.stdout, stderr: r.stderr, exitCode: r.exitCode, timedOut: !!r.timedOut, aborted: !!r.aborted };
    }
    const r = await runOnServerId(server.id, command, { timeoutMs: timeoutSec * 1000, stdin, ...extra });
    return { stdout: r.stdout, stderr: r.stderr, exitCode: r.exitCode, timedOut: !!r.timedOut, aborted: !!r.aborted };
  } catch (err) {
    if (err instanceof ShellUnavailableError) throw new RuntimeError(err.message, err.status, err.code);
    throw err;
  }
}

export interface ActionResult extends CommandOutput {
  success: boolean;
}

export const MAX_OUTPUT = 256 * 1024;

/** Clip a script's stdout to the cap that applies to this run. The default is unchanged; a dataset may opt in to more. */
export function clipOutput(stdout: string, maxOutput?: number): string {
  const limit = maxOutput ?? MAX_OUTPUT;
  if (stdout.length <= limit) return stdout;
  const note = `\n[output truncated at ${limit} bytes]`;
  return stdout.slice(0, Math.max(0, limit - note.length)) + note;
}

/** Validate the parameters, render the command for the host's platform and run it. */
export async function runAction(serverId: string, action: ActionSpec, params: unknown): Promise<ActionResult> {
  if (action.kind === 'screen') throw new RuntimeError('This action only opens a screen in the web UI', 400, 'NOT_RUNNABLE');
  if (action.kind === 'terminal') {
    throw new RuntimeError('This action opens a terminal, not a command: call it through the widget-actions endpoint to get an API terminal token.', 400, 'NOT_RUNNABLE');
  }
  if (action.kind === 'power') {
    throw new RuntimeError('This action restarts the server through Bosun; call it through the widget-actions endpoint.', 400, 'NOT_RUNNABLE');
  }
  if (action.kind === 'display') {
    throw new RuntimeError('This action opens a remote display; call it through the widget-actions endpoint.', 400, 'NOT_RUNNABLE');
  }
  const server = await loadServer(serverId);
  const adapter = findAdapter(server.platform);
  if (!adapter) throw platformUnsupported(server.platform);
  const template = commandFor(action, server.platform);
  if (template === null) throw new RuntimeError(`"${action.label}" is not available on ${adapter.manifest.name} hosts`, 409, 'PLATFORM_UNSUPPORTED');
  const values = validateParams(action, params, server.platform);
  const command = renderCommand(template, values, server.platform);
  // Inline commands only: a package script sets its own exit code. Appending the report to a .ps1 would turn a harmless
  // last `Remove-Item ... -ErrorAction SilentlyContinue` or a `finally` cleanup into a failure, and a robocopy success
  // code into one.
  const out = await runAs(server, action.as, hostExecCommand(server.platform, command), action.timeoutSec);
  return { ...out, stdout: clipOutput(out.stdout), stderr: out.stderr.slice(0, 64 * 1024), success: out.exitCode === 0 && !out.timedOut };
}

export interface ScriptResult extends ActionResult {
  /** The generic output protocol of the script (steps, progress, DONE / ERROR). */
  protocol: ReturnType<typeof parseScriptOutput>;
}

/** The text a script is run from: its package file with its included fragments prepended, in order. */
export async function loadScriptText(packageId: string, script: ScriptSpec, platform: PlatformId): Promise<string> {
  const adapter = findAdapter(platform);
  if (!adapter) throw platformUnsupported(platform);
  const file = scriptFileFor(script, platform);
  if (!file) throw new RuntimeError(`This script is not available on ${adapter.manifest.name} hosts`, 409, 'PLATFORM_UNSUPPORTED');
  // An id that had no OS package when the package was validated may now have one of another family.
  const ext = scriptExtensionFor(platform);
  if (ext && !file.endsWith(ext)) throw new RuntimeError(`This script is not available on ${adapter.manifest.name} hosts`, 409, 'PLATFORM_UNSUPPORTED');
  if (script.secrets?.length && adapter.family === 'powershell') {
    throw new RuntimeError(`Secrets are not available to scripts on ${adapter.manifest.name} hosts`, 409, 'PLATFORM_UNSUPPORTED');
  }
  const text = await getPackageFile(packageId, file);
  if (text === null) throw new RuntimeError(`The package file "${file}" is missing`, 500, 'SCRIPT_MISSING');
  const includes = includePathsFor(script, platform);
  if (!includes.length) return text;
  const fragments: string[] = [];
  for (const fragment of includes) {
    const content = await getPackageFile(packageId, fragment);
    if (content === null) throw new RuntimeError(`The package file "${fragment}" is missing`, 500, 'SCRIPT_MISSING');
    fragments.push(content);
  }
  return composeScript(text, fragments);
}

/**
 * Run one of a package's host scripts on a server, as the account the script declares. The parameters are validated
 * against the script's declaration and reach the script as data (environment variables), never as part of its text.
 * `ext.credentials` are the BOSUN_CRED_* values already resolved for this one script (see prepareScriptAction).
 */
export async function runScript(serverId: string, loaded: LoadedSpec, scriptId: string, args: unknown, ext: RunExtras & { jobId?: string; credentials?: ResolvedCredentials; secrets?: Record<string, string>; extraEnv?: Record<string, string>; timeoutSec?: number } = {}): Promise<ScriptResult> {
  const script = loaded.spec.scripts?.[scriptId];
  if (!script) throw new RuntimeError(`The package has no script "${scriptId}"`, 404, 'SCRIPT_NOT_FOUND');
  const server = await loadServer(serverId);
  const text = await loadScriptText(loaded.packageId, script, server.platform);
  const values = validateParamValues(script.params, args, server.platform);
  const secrets = { ...(script.secrets?.length ? await getPackageSecrets(loaded.packageId, script.secrets) : {}), ...(ext.secrets ?? {}) };
  const stdinParams = Object.entries(script.params).filter(([, p]) => p.type === 'text').map(([n]) => n);
  const inv = buildScriptInvocation(server.platform, text, values, { jobId: ext.jobId, secrets, credentials: ext.credentials?.env, stdinParams, account: script.as, maxOutput: ext.maxOutput, extraEnv: ext.extraEnv });
  // Whatever a script prints, a secret or credential it was given never leaves it (live output included).
  const secretValues = [...Object.values(secrets), ...(ext.credentials?.secrets ?? [])].filter(v => v.length >= 4);
  const scrub = (s: string) => secretValues.reduce((acc, v) => acc.split(v).join('***'), s);
  const onData = ext.onData && secretValues.length ? (t: string, isErr: boolean) => ext.onData!(scrub(t), isErr) : ext.onData;
  const out = await runAs(server, script.as, inv.command, ext.timeoutSec ?? script.timeoutSec, inv.stdin, { onData, signal: ext.signal });
  const stdout = clipOutput(scrub(out.stdout), ext.maxOutput);
  return { ...out, stdout, stderr: scrub(out.stderr).slice(0, 64 * 1024), success: out.exitCode === 0 && !out.timedOut, protocol: parseScriptOutput(stdout) };
}

/**
 * The stored settings of every widget of a type on a server, oldest first (then by id, so the order is deterministic).
 * A dataset argument declared as `config.<path>` reads the first instance that has a value for that path, unless the
 * caller names the instance it is looking at (`instanceId`).
 */
async function storedWidgetConfigs(serverId: string, widgetType: string, instanceId?: string | null): Promise<Record<string, unknown>[]> {
  const rows = rowsToObjects(await rqlite.query(
    instanceId
      ? 'SELECT config FROM widgets WHERE server_id = ? AND widget_type = ? AND id = ?'
      : 'SELECT config FROM widgets WHERE server_id = ? AND widget_type = ? ORDER BY created_at, id',
    instanceId ? [serverId, widgetType, instanceId] : [serverId, widgetType], { level: 'none' }));
  const out: Record<string, unknown>[] = [];
  for (const r of rows) {
    try {
      const c = JSON.parse(String(r.config ?? '{}'));
      if (c && typeof c === 'object' && !Array.isArray(c)) out.push(c as Record<string, unknown>);
    } catch { /* an unreadable setting is no value */ }
  }
  return out;
}

/**
 * The values a dataset runs with: the caller's arguments plus, for every parameter the caller left out, the value the
 * dataset's `args` map names in the stored settings of this widget type on the server (the same `config.<path>` lookup
 * the collectors use). A stored value is validated like a caller's; one that fails validation is ignored (the script's
 * default applies), never an error. A value the caller supplied always wins. Only the widget's own settings are read.
 *
 * `opts.instanceId` names the widget instance the caller is looking at (level 36). Two widgets of one type on one server
 * may point at different things — a screen opened from the second camera must read the second camera's settings, not the
 * first widget's — so with an instance scope only that widget's settings are read, and one that is not there at all is a
 * 404 rather than a quiet answer from somebody else's widget.
 */
export async function resolveDatasetArgs(
  serverId: string, loaded: LoadedSpec, datasetId: string, rawArgs: unknown, opts: { instanceId?: string | null } = {},
): Promise<Record<string, unknown>> {
  const ds = loaded.spec.datasets?.[datasetId];
  const script = ds ? loaded.spec.scripts?.[ds.script] : undefined;
  if (!ds || !script) throw new RuntimeError('Unknown dataset', 404, 'NOT_FOUND');
  const platform = await loadServer(serverId).then((s) => s.platform).catch(() => undefined);
  const given = rawArgs && typeof rawArgs === 'object' && !Array.isArray(rawArgs) ? { ...(rawArgs as Record<string, unknown>) } : {};
  const declared = ds.args ?? {};
  const locked = ds.lockedArgs ?? [];
  const sent = locked.find(name => given[name] !== undefined && given[name] !== null);
  if (sent) throw new RuntimeError(`"${sent}" comes from the widget's settings and cannot be sent`, 400, 'ARG_LOCKED');
  const missing = Object.keys(declared).filter(name => given[name] === undefined || given[name] === null);
  const instanceId = opts.instanceId?.trim() || null;
  if (missing.length) {
    const configs = await storedWidgetConfigs(serverId, loaded.type, instanceId);
    // No such widget for this server and type: answering from another instance would be the bug this scope exists for.
    if (instanceId && !configs.length) throw new RuntimeError('That widget is not on this server', 404, 'NOT_FOUND');
    for (const name of missing) {
      if (!(name in script.params)) continue;
      let value: unknown;
      for (const config of configs) {
        const raw = configValue(config, declared[name]);
        if (raw !== undefined && raw !== null && raw !== '') { value = raw; break; }
      }
      if (value === undefined) continue;
      const text = typeof value === 'number' || typeof value === 'boolean' ? String(value) : value;
      try { given[name] = validateParamValue(script.params, name, text, platform); } catch (e) {
        // An invalid setting falls back to the default, except a locked one: the default could be another device.
        if (locked.includes(name)) throw new RuntimeError(e instanceof Error ? e.message : `The setting for "${name}" is not valid`, 400, 'INVALID_SETTING');
      }
    }
  }
  return validateParamValues(script.params, given, platform) as Record<string, unknown>;
}

/**
 * Load a dataset of a screen: run its (read-only) script and parse the JSON it printed. Results are reused for the dataset's
 * `cacheSec` (per server and arguments), so several people looking at the same screen cost one run. A parameter the caller
 * leaves out may come from the widget's stored settings (`resolveDatasetArgs`). The run goes through the shared connection
 * of the host, like an action; it is started by a person with a screen open, never in the background.
 */
export async function loadDataset(
  serverId: string, loaded: LoadedSpec, datasetId: string, rawArgs: unknown,
  opts: {
    fresh?: boolean; instanceId?: string | null;
    /** `rawArgs` came out of `resolveDatasetArgs`: do not resolve them again (a locked value would look caller-sent). */
    resolved?: boolean;
  } = {},
): Promise<{ data: unknown; collectedAt: string }> {
  const ds = loaded.spec.datasets?.[datasetId];
  const script = ds ? loaded.spec.scripts?.[ds.script] : undefined;
  if (!ds || !script) throw new RuntimeError('Unknown dataset', 404, 'NOT_FOUND');
  const values = opts.resolved
    ? rawArgs as Record<string, unknown>
    : await resolveDatasetArgs(serverId, loaded, datasetId, rawArgs, { instanceId: opts.instanceId });
  // A core ownership report: read Bosun's own rows for this server, no host script runs (level 34).
  if (ds.runtime === 'ownership') {
    const { loadOwnedObjects } = await import('@/lib/widgets/ownership/report');
    return { data: await loadOwnedObjects(serverId, values as Record<string, unknown>), collectedAt: new Date().toISOString() };
  }
  const key = `${serverId}|${loaded.type}|${datasetId}|${JSON.stringify(values)}`;
  const hit = opts.fresh ? undefined : getCachedDataset(key);
  if (ds.cacheSec > 0 && hit && Date.now() - hit.at < ds.cacheSec * 1000) return { data: hit.value, collectedAt: new Date(hit.at).toISOString() };
  // A registry check never sends a token to the host: the script only lists what Docker knows locally, and the
  // registry is asked here, in Bosun's process.
  const registryRuntime = ds.runtime === 'registry';
  let credentials: ResolvedCredentials | undefined;
  if (!registryRuntime) {
    try {
      credentials = await resolveCredentialUses(loaded.packageId, loaded.credentials, ds.credentials, values, serverId, `dataset:${datasetId}`);
    } catch (e) {
      if (e instanceof CredentialError) throw new RuntimeError(e.message, e.status, e.code);
      throw e;
    }
  }
  const maxOutput = ds.maxOutputKb ? ds.maxOutputKb * 1024 : undefined;
  const r = await runScript(serverId, loaded, ds.script, values, { credentials, maxOutput });
  if (r.protocol.error) throw new RuntimeError(r.protocol.error, 502, 'DATASET_FAILED');
  if (r.timedOut) throw new RuntimeError('The host took too long to answer', 504, 'DATASET_TIMEOUT');
  let data: unknown;
  if (registryRuntime) {
    const local = parseLocalImageRows(r.stdout);
    if (!local) throw new RuntimeError(r.success ? 'The host did not report its local images' : (r.stderr.trim().split('\n').pop() || 'The script failed').slice(0, 300), 502, 'DATASET_FAILED');
    try {
      const checked = await checkRegistryImages({
        query: rqlite.query.bind(rqlite), execute: rqlite.execute.bind(rqlite),
        packageId: loaded.packageId, serverId, cacheSec: ds.cacheSec, local,
        decrypt: (enc: string) => decrypt(enc, getMasterKey()),
      });
      data = values.mode === 'summary' ? checked.summary : checked.rows;
    } catch (e) {
      throw new RuntimeError(e instanceof Error ? e.message : 'The registry check failed', 502, 'REGISTRY_CHECK_FAILED');
    }
  } else {
    const out = r.stdout.trim();
    try { data = JSON.parse(out); } catch {
      // Tolerate banners or warnings before the document: the document is the last line that starts a JSON value.
      const line = out.split('\n').reverse().find(l => /^[[{]/.test(l.trim()));
      try { data = line ? JSON.parse(line) : undefined; } catch { data = undefined; }
    }
    if (data === undefined) throw new RuntimeError(r.success ? 'The script did not print JSON' : (r.stderr.trim().split('\n').pop() || 'The script failed').slice(0, 300), 502, 'DATASET_FAILED');
  }
  const now = Date.now();
  if (ds.cacheSec > 0) putCachedDataset(key, data, now);
  return { data, collectedAt: new Date(now).toISOString() };
}

/**
 * Drop the cached screen-dataset results of a widget type, for some servers or for every server (`null`), after
 * something outside the scripts changes what they return (a Registry login). The memory cache and the stored copies
 * are both cleared, so the next view runs the dataset again.
 */
export async function invalidateDatasets(widgetType: string, serverIds: string[] | null): Promise<void> {
  if (serverIds && !serverIds.length) return;
  invalidateAllDatasetCache(widgetType, serverIds);
  const params: unknown[] = [widgetType];
  let sql = 'DELETE FROM screen_dataset_cache WHERE widget_type = ?';
  if (serverIds) {
    sql += ` AND server_id IN (${serverIds.map(() => '?').join(',')})`;
    params.push(...serverIds);
  }
  await rqlite.execute(sql, params).catch(() => undefined);
}

/** Forget the shared digest cache of a registry, so a changed login is not answered from the old one's check. */
export async function invalidateRegistryDigests(registries: string[]): Promise<void> {
  const budget = createRegistryBudget({ query: rqlite.query.bind(rqlite), execute: rqlite.execute.bind(rqlite) });
  const normalized = new Set(registries.filter(Boolean).map(normalizeRegistry).filter(Boolean));
  for (const registry of Array.from(normalized)) {
    await budget.clearDigests(registry).catch(() => undefined);
  }
}

/**
 * A registry action (`runtime: "registry"`) runs in Bosun: it decrypts the named Registry login and asks the registry
 * for one small manifest. No host is involved, so the token never leaves this process.
 */
export async function runRegistryAction(serverId: string, loaded: LoadedSpec, action: ActionSpec, rawParams: unknown): Promise<ActionResult> {
  if (action.runtime !== 'registry') throw new RuntimeError('This is not a registry action', 400, 'NOT_RUNNABLE');
  const values = validateParamValues(action.params, rawParams);
  const destination = String(values.destination || 'auto');
  const decryptSecret = (enc: string) => decrypt(enc, getMasterKey());
  let login = destination === 'auto' || destination === '-'
    ? null
    : await registryLoginById({ query: rqlite.query.bind(rqlite), packageId: loaded.packageId, serverId, id: destination, decrypt: decryptSecret });
  if (!login && (destination === 'auto' || destination === '-')) {
    const all = await registryLogins({ query: rqlite.query.bind(rqlite), packageId: loaded.packageId, serverId, decrypt: decryptSecret });
    login = all.values().next().value ?? null;
  }
  if (!login) throw new RuntimeError('No Registry login was found for this entry', 404, 'CREDENTIAL_MISSING');
  const result = await testRegistryLogin({ registry: login.registry, login, image: values.image, client: createRegistryClient() });
  return {
    stdout: result.message, stderr: result.ok ? '' : result.message,
    exitCode: result.ok ? 0 : 1, timedOut: false, success: result.ok,
  };
}

/** Stop a running job's script on the host (best effort; nothing happens when it has already finished). */
export async function cancelScript(serverId: string, loaded: LoadedSpec, scriptId: string, jobId: string): Promise<void> {
  const script = loaded.spec.scripts?.[scriptId];
  if (!script) return;
  const server = await loadServer(serverId);
  if (!findAdapter(server.platform)) return;
  const inv = buildCancelInvocation(server.platform, jobId);
  await runAs(server, script.as, inv.command, 20);
}

export interface InstanceRef { id: string; config: Record<string, unknown> }

/** The settings of one widget on a server, when the caller names it and it is a widget of this type on this server. */
export async function loadInstance(serverId: string, widgetType: string, widgetId: unknown): Promise<InstanceRef | null> {
  if (typeof widgetId !== 'string' || !widgetId) return null;
  const r = rowsToObjects(await rqlite.query('SELECT id, config FROM widgets WHERE id = ? AND server_id = ? AND widget_type = ?', [widgetId, serverId, widgetType]))[0];
  if (!r) throw new RuntimeError('That widget is not a widget of this type on this server', 404, 'NOT_FOUND');
  let config: Record<string, unknown> = {};
  try { const c = JSON.parse(String(r.config ?? '{}')); if (c && typeof c === 'object' && !Array.isArray(c)) config = c; } catch { /* keep {} */ }
  return { id: String(r.id), config };
}

/** What conditions and arguments of a script action read: state, data, settings, lookups, the server and the parameters. */
export async function buildActionContext(serverId: string, loaded: LoadedSpec, instance: InstanceRef | null, param: ActionContext['param']): Promise<ActionContext> {
  const s = rowsToObjects(await rqlite.query('SELECT name, hostname, platform FROM servers WHERE id = ?', [serverId]))[0];
  if (!s) throw new RuntimeError('Server not found', 404, 'NOT_FOUND');
  const rt = await loadRuntimeData(serverId, loaded, false, instance?.config ?? {}, instance?.id).catch(() => null);
  const platform = platformOrDefault(s.platform);
  return {
    state: rt?.state ?? null, data: rt?.data ?? null, config: instance?.config ?? {}, lookups: rt?.lookups ?? {},
    server: { name: s.name, hostname: s.hostname, platform }, platform: { id: platform, family: findAdapter(platform)?.family ?? null }, param,
  };
}

export interface PreparedScript {
  scriptId: string;
  args: Record<string, unknown>;
  /** BOSUN_CRED_* values resolved for this one script. */
  credentials?: ResolvedCredentials;
  /** A script to run first; the main one does not run when it fails. */
  before?: { scriptId: string; args: Record<string, unknown>; credentials?: ResolvedCredentials };
}

/** Validate the action's parameters, pick the variant that applies to this host and work out the script's arguments. */
export async function prepareScriptAction(serverId: string, loaded: LoadedSpec, action: ActionSpec, rawParams: unknown, instance: InstanceRef | null): Promise<PreparedScript> {
  const validated = validateParams(action, rawParams, (await loadServer(serverId)).platform);
  const ctx = await buildActionContext(serverId, loaded, instance, typedParams(action.params, validated));
  const variant = selectVariant(action, ctx);
  if (!variant) throw new RuntimeError(`"${action.label}" does not apply to this host right now`, 409, 'NOT_APPLICABLE');
  const script = loaded.spec.scripts?.[variant.script];
  if (!script) throw new RuntimeError(`The package has no script "${variant.script}"`, 404, 'SCRIPT_NOT_FOUND');
  const beforeScript = variant.before ? loaded.spec.scripts?.[variant.before.script] : undefined;
  if (variant.before && !beforeScript) throw new RuntimeError(`The package has no script "${variant.before.script}"`, 404, 'SCRIPT_NOT_FOUND');
  const args = resolveScriptArgs(variant, script, ctx);
  const beforeArgs = variant.before && beforeScript ? resolveScriptArgs({ script: variant.before.script, args: variant.before.args }, beforeScript, ctx) : undefined;
  try {
    const credentials = await resolveCredentialUses(loaded.packageId, loaded.credentials, variant.credentials, args, serverId, action.id);
    const beforeCredentials = variant.before && beforeArgs
      ? await resolveCredentialUses(loaded.packageId, loaded.credentials, variant.before.credentials, beforeArgs, serverId, action.id)
      : undefined;
    return {
      scriptId: variant.script,
      args,
      ...(Object.keys(credentials.env).length ? { credentials } : {}),
      ...(variant.before && beforeArgs ? {
        before: { scriptId: variant.before.script, args: beforeArgs, ...(beforeCredentials && Object.keys(beforeCredentials.env).length ? { credentials: beforeCredentials } : {}) },
      } : {}),
    };
  } catch (e) {
    if (e instanceof CredentialError) throw new RuntimeError(e.message, e.status, e.code);
    throw e;
  }
}

export interface RuntimeData {
  data: unknown;
  collectedAt: string | null;
  pending: boolean;
  /** Level 20: the collector's `when` did not hold for this widget, so it did not run (nothing was sent to the host). */
  notCollected?: boolean;
  /** Set when the host cannot provide this data (for example Docker is not installed): shown instead of rows. */
  unavailable?: string;
  /** Version 2: what the widget's state probe found on the host (null until the first run) and the values of its lookups. */
  state?: unknown;
  stateError?: string;
  lookups?: Record<string, string | null>;
}

/** The server fields a collector's `when` may read (`server.name`, `server.platform`, ...). */
async function conditionServer(serverId: string): Promise<Record<string, unknown>> {
  const r = rowsToObjects(await rqlite.query(
    'SELECT id, name, hostname, platform, os_type, os_version FROM servers WHERE id = ?', [serverId], { level: 'none' }));
  const o = r[0] ?? {};
  const platform = platformOrDefault(o.platform);
  return { ...o, platform, family: findAdapter(platform)?.family ?? null };
}

/**
 * The settings and instance a collector's `when` is evaluated against. A caller that names no instance (an API key
 * reading the widget's data) gets the first widget of that type on the server, so its settings still decide.
 */
async function conditionInstance(
  serverId: string, loaded: LoadedSpec, config: Record<string, unknown>, instanceId?: string,
): Promise<{ config: Record<string, unknown>; instanceId?: string }> {
  if (instanceId || (config && Object.keys(config).length)) return { config: config ?? {}, instanceId };
  const r = rowsToObjects(await rqlite.query(
    'SELECT id, config FROM widgets WHERE server_id = ? AND widget_type = ? ORDER BY id LIMIT 1', [serverId, loaded.type], { level: 'none' }));
  const row = r[0];
  if (!row) return { config: config ?? {}, instanceId };
  let parsed: Record<string, unknown> = {};
  try { const c = JSON.parse(String(row.config ?? '{}')); if (c && typeof c === 'object' && !Array.isArray(c)) parsed = c; } catch { /* keep {} */ }
  return { config: parsed, instanceId: String(row.id) };
}

/**
 * A widget that reads more than one section (or the server's own details) gets one object keyed by name:
 * `{ <section>: ..., <also>: ..., server: {...} }`, so a view can mix them (`{system.prettyName}`, `{metrics.cpu.usage}`).
 */
async function withExtras(serverId: string, ds: Extract<DataSpec, { source: 'snapshot' }>, main: unknown): Promise<unknown> {
  const out: Record<string, unknown> = { [ds.section]: main };
  if (ds.also?.length) {
    const r = await rqlite.query(`SELECT section, data FROM host_snapshots WHERE server_id = ? AND section IN (${ds.also.map(() => '?').join(',')})`, [serverId, ...ds.also], { level: 'none' });
    for (const v of r.values ?? []) {
      try { out[String(v[0])] = JSON.parse(String(v[1])); } catch { /* unreadable section: leave it out */ }
    }
  }
  if (ds.server) {
    const s = await rqlite.query('SELECT id, name, hostname, platform, os_type, os_version, is_online, last_seen, last_error FROM servers WHERE id = ?', [serverId], { level: 'none' });
    const o = rowsToObjects(s)[0];
    if (o) {
      const platform = platformOrDefault(o.platform);
      out.server = { ...o, is_online: !!o.is_online, platform, family: findAdapter(platform)?.family ?? null };
    }
  }
  return out;
}

/** A widget's data: the poller's snapshot section, or the output of its command (cached and shared between viewers). */
export async function loadRuntimeData(serverId: string, loaded: LoadedSpec, force = false, config: Record<string, unknown> = {}, instanceId?: string): Promise<RuntimeData> {
  const base = await loadMainData(serverId, loaded, force, config, instanceId);
  const spec = loaded.spec;
  if (!spec.state && !spec.lookups) return base;
  const extra: Pick<RuntimeData, 'state' | 'stateError' | 'lookups' | 'notCollected'> = {};
  if (spec.state) {
    // A probe without a `when` is per host (one section); only a probe with one needs its widget instance.
    const instance = spec.state.when ? await conditionInstance(serverId, loaded, config, instanceId) : { config, instanceId };
    if (spec.state.when && !evalCond(spec.state.when, { config: instance.config, server: await conditionServer(serverId) })) {
      // The probe's `when` does not hold: it is not run, and the widget is told so instead of being shown "loading".
      extra.state = null;
      extra.notCollected = true;
    } else {
      const section = instance.instanceId && spec.state.when ? `pkg:${loaded.type}:state#${instance.instanceId}` : `pkg:${loaded.type}:state`;
      const r = await rqlite.query('SELECT data FROM host_snapshots WHERE server_id = ? AND section = ?', [serverId, section], { level: 'none' });
      if (!r.values?.length) { extra.state = null; if (force) void requestPoll(serverId, true).catch(() => undefined); } else {
        let s: { ok?: boolean; data?: unknown; error?: string; notCollected?: boolean } = {};
        try { s = JSON.parse(String(r.values[0][0])); } catch { s = { ok: false, error: 'The stored state is unreadable' }; }
        if (s.ok === false) { extra.state = null; extra.stateError = s.error || 'The state check failed'; } else extra.state = s.data ?? null;
        if (s.notCollected === true) extra.notCollected = true;
      }
    }
  }
  if (spec.lookups) extra.lookups = await loadLookups(loaded.packageId, spec.lookups, loaded.network);
  return { ...base, ...extra };
}

async function loadMainData(serverId: string, loaded: LoadedSpec, force: boolean, config: Record<string, unknown>, instanceId?: string): Promise<RuntimeData> {
  const ds: DataSpec = loaded.spec.data;
  // Level 20: a data source whose `when` does not hold for this widget instance is not collected at all. Nothing is
  // sent to the host (not even a poll request), and the widget is told so instead of waiting for rows forever.
  let sectionInstanceId = instanceId;
  if (ds.when) {
    const instance = await conditionInstance(serverId, loaded, config, instanceId);
    if (!evalCond(ds.when, { config: instance.config, server: await conditionServer(serverId) })) {
      return { data: null, collectedAt: null, pending: false, notCollected: true };
    }
    sectionInstanceId = instance.instanceId;
  }
  if (ds.source === 'snapshot') {
    const r = await rqlite.query('SELECT data, collected_at FROM host_snapshots WHERE server_id = ? AND section = ?', [serverId, ds.section], { level: 'none' });
    const row = r.values?.[0];
    if (!row) return { data: null, collectedAt: null, pending: true };
    let parsed: unknown = null;
    try { parsed = JSON.parse(String(row[0])); } catch { parsed = null; }
    const collectedAt = new Date(Number(row[1])).toISOString();
    if (ds.unavailable && evalCond(ds.unavailable.when, parsed)) return { data: null, collectedAt, pending: false, unavailable: fillTemplate(ds.unavailable.message, parsed) };
    if (ds.also?.length || ds.server) parsed = await withExtras(serverId, ds, parsed);
    return { data: applyConfigFilters(shapeData(ds, parsed), ds.filter, config), collectedAt, pending: false };
  }

  // Command-sourced data is collected by the poller (see lib/collect/packages.js) and stored as the host
  // snapshot section `pkg:<type>`, so opening a dashboard never runs an SSH command from the web process.
  const r = await rqlite.query('SELECT data, collected_at FROM host_snapshots WHERE server_id = ? AND section = ?', [serverId, dataSectionFor(loaded.type, ds, sectionInstanceId)], { level: 'none' });
  const row = r.values?.[0];
  // Never wait on the poll request: the page renders the cached rows now, the poller fills them in later.
  if (force || !row) void requestPoll(serverId, force).catch(() => undefined);
  if (!row) return { data: null, collectedAt: null, pending: true };
  let stored: { ok?: boolean; data?: unknown; error?: string; notCollected?: boolean } = {};
  try { stored = JSON.parse(String(row[0])); } catch { stored = { ok: false, error: 'The stored result is unreadable' }; }
  if (stored.ok === false) {
    const msg = stored.error || 'The command failed';
    throw new RuntimeError(msg, /Windows hosts/.test(msg) ? 409 : 502, /Windows hosts/.test(msg) ? 'PLATFORM_UNSUPPORTED' : 'COMMAND_FAILED');
  }
  return {
    data: applyConfigFilters(stored.data ?? null, ds.filter, config), collectedAt: new Date(Number(row[1])).toISOString(), pending: false,
    ...(stored.notCollected === true ? { notCollected: true } : {}),
  };
}

/** Ask the poller to collect this host now (when a widget has no data yet, or the person pressed Refresh). Not more than once every 10 s. */
async function requestPoll(serverId: string, force: boolean): Promise<void> {
  const now = Date.now();
  const last = pollRequested.get(serverId) ?? 0;
  if (now - last < (force ? 2_000 : 10_000)) return;
  pollRequested.set(serverId, now);
  await rqlite.execute('UPDATE servers SET poll_requested_at = ? WHERE id = ?', [now, serverId]).catch(() => undefined);
}
