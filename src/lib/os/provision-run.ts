/**
 * The package-driven provisioning orchestrator (phase 5).
 *
 * `provision/route.ts` and `provision/keys/route.ts` call this instead of the legacy code when
 * `os.provisioning_mode` is `package`. Core owns the order, the key generation, the database writes, the audit
 * entry and the rollback of a failed attempt; the OS package owns the scripts, the sub-step order inside
 * `serviceAccount`, the timeouts and the message texts. The sequence, retries, delays and messages are the same
 * as the legacy path, which is still the oracle until phase 7.
 */
import { NextRequest, NextResponse } from 'next/server';
import crypto from 'crypto';
import { getMasterKey } from '@/lib/secrets';
import { requireAuth, clientIp } from '@/lib/auth/middleware';
import { requirePermission } from '@/lib/permissions/authorize';
import { rqlite } from '@/lib/db/rqlite-client';
import { encrypt } from '@/lib/crypto/keys';
import { generateSSHKeyPair } from '@/lib/ssh/keygen';
import { keyBody, parseCandidates, type KeyCandidate } from '@/lib/ssh/key-cleanup';
import { DEFAULT_SHELL_ACCOUNT, SHELL_ACCOUNT_RE, parseShellVerification } from '@/lib/ssh/shell-account';
import { parseWindowsShellVerification } from '@/lib/ssh/windows-shell-account';
import { sshExec, sshExecWithKey, pinnedHostKey, stripSudo, asRootCommand, elevationProbeCommand, parseElevationProbe, SUDO_ELEVATION, type ElevationMethod, type SshAuth } from '@/lib/ssh/admin-exec';
import { DEFAULT_SERVICE_ACCOUNT, SERVICE_ACCOUNT_RE } from '@/lib/ssh/service-account';
import { provisionLoginSource, resolveProvisionLogin } from '@/lib/ssh/provision-login';
import { parseProvisionKeysInput } from '@/lib/ssh/provision-keys-input';
import { execScript } from '@/lib/collect/windows';
import { logAudit, AuditActions } from '@/lib/audit/logger';
import { instanceDetail, instanceIdProblem } from '@/lib/audit/instance';
import { findAdapter, getAdapter } from './registry';
import { readOsFile } from './loader';
import { unknownPlatformMessage, validatePlatformInput } from './platforms';
import { renderScript, renderText, type ProvisioningManifest, type ProvisionAction, type ProvisionCommandSpec, type ProvisionOutcome, type ProvisionWhen, type RenderValues } from './provision-render';

/** A package that has no `provisioning` section cannot provision hosts in package mode. */
export class ProvisioningUnsupportedError extends Error {
  readonly code = 'PROVISIONING_UNSUPPORTED';
  readonly status = 409;
  constructor(message: string) {
    super(message);
    this.name = 'ProvisioningUnsupportedError';
  }
}

/** A package script reported a fatal outcome; the route answers 400 with its code and message. */
export class ProvisioningFatalError extends Error {
  constructor(readonly code: string, message: string) {
    super(message);
    this.name = 'ProvisioningFatalError';
  }
}

interface ProvisionAdapterLike {
  id: string;
  windows: boolean;
  family: string;
  manifest: { name: string; provisioning?: ProvisioningManifest };
}

interface RunResult {
  stdout: string;
  stderr: string;
  exitCode: number;
  connectionLost?: boolean;
}

const EMPTY_RUN: RunResult = { stdout: '', stderr: '', exitCode: -1 };

const fail = (message: string, code: string, status = 400) => NextResponse.json({ error: { message, code } }, { status });

/** The package provisioning section for a platform, or a clear 409 when the package has none. */
export function getProvisioningSection(platform: string): { adapter: ProvisionAdapterLike; section: ProvisioningManifest } {
  const adapter = getAdapter(platform) as unknown as ProvisionAdapterLike;
  const section = adapter.manifest.provisioning;
  if (!section) {
    throw new ProvisioningUnsupportedError(
      `Provisioning is not supported by the "${adapter.manifest.name}" OS package (it has no provisioning section). `
      + 'Set os.provisioning_mode to legacy to use the built-in provisioning for Linux and Windows.',
    );
  }
  return { adapter, section };
}

/**
 * How each run's admin account becomes root, keyed by the run's SshAuth object. Set once, right after the connection test
 * (`resolveElevation`); `commandFor` reads it, so the nine call sites keep their signature. A run that never set one
 * (root, or a package with no `elevation` list) uses sudo with the admin password, as before.
 */
const elevations = new WeakMap<object, ElevationMethod>();

/**
 * Pick how a non-root admin becomes root on this host: the first method of the package's `provisioning.elevation`
 * list whose check passes, found with one SSH command. Returns false when none works. Root, and a package that
 * declares no list, need no probe (sudo, as before).
 */
export async function resolveElevation(sshConfig: SshAuth, section: ProvisioningManifest): Promise<boolean> {
  const methods = section.elevation?.methods;
  if (sshConfig.username === 'root' || !methods || !methods.length) {
    elevations.set(sshConfig, methods && methods.length ? methods[0] : SUDO_ELEVATION);
    return true;
  }
  const probe = await sshExec(sshConfig, elevationProbeCommand(methods, sshConfig.password || ''), { timeoutMs: 30000 });
  const chosen = parseElevationProbe(probe.stdout, methods);
  if (!chosen) return false;
  elevations.set(sshConfig, chosen);
  return true;
}

/**
 * The sentence for a host where no elevation method works for the admin account. A method that cannot be given a
 * password (`stdin: "none"`, doas) only works when the admin's rule for it needs no password, so say that: otherwise a
 * doas host whose rule asks for one reads the same as a host with no doas at all.
 */
export function noElevationMessage(section: ProvisioningManifest, adminUser: string): string {
  const methods = section.elevation?.methods || [];
  const ids = methods.map(m => m.id).join(' or ');
  let message = `The admin account "${adminUser}" cannot become root on this host (${ids || 'sudo'} is not usable for it without a prompt). `
    + 'Use root, or an account that can.';
  for (const m of methods.filter(x => x.stdin === 'none')) {
    message += ` Bosun cannot type a password into ${m.id}, so if the admin has a ${m.id} rule that asks for one, change it to`
      + (m.id === 'doas' ? ` a passwordless rule (for example "permit nopass ${adminUser}" in doas.conf)` : ' one that needs no password')
      + ', or use an admin that has passwordless sudo.';
  }
  return message;
}

/** The command a spec produces: a rendered script, run as root, as the PowerShell family, or verbatim. */
function commandFor(
  adapter: ProvisionAdapterLike,
  spec: ProvisionCommandSpec,
  values: RenderValues,
  sshConfig: SshAuth,
  adminPassword: string,
): string | { command: string; stdin: string } {
  const text = spec.file ? renderScript(readOsFile(adapter.id, spec.file), values) : renderScript(spec.command || '', values);
  if (spec.as === 'root') return asRootCommand(sshConfig, adminPassword, text, elevations.get(sshConfig));
  if (adapter.family === 'powershell') return execScript(text);
  return text;
}

/** Values every template can read. Package files only see validated identifiers and the renderer's quoting. */
function baseValues(args: {
  sshConfig: SshAuth; serviceAccount: string; shellAccount: string; hostname: string; port: number;
  publicKey?: string; replaceKeys?: boolean; requireKeep?: boolean; extra?: RenderValues;
}): RenderValues {
  const { sshConfig, serviceAccount, shellAccount, hostname, port, publicKey = '', replaceKeys = true, requireKeep = true, extra = {} } = args;
  return {
    account: serviceAccount,
    serviceAccount,
    shellAccount,
    privilegedAccount: serviceAccount,
    previousAccount: '',
    oldFileAccount: serviceAccount,
    adminUser: sshConfig.username,
    hostname,
    port,
    keyName: `${hostname}-${serviceAccount}`,
    label: `${hostname}-${serviceAccount}`,
    accountSuffix: `-${serviceAccount}`,
    adminIsRoot: sshConfig.username === 'root',
    adminGroup: '',
    groupFlag: '',
    publicKey,
    publicKeyBody: keyBody(publicKey),
    replaceKeys,
    requireKeep,
    ...extra,
  };
}

/** Values that describe one command's result. */
function resultValues(run: RunResult, as: 'none' | 'root' | undefined): RenderValues {
  const removed = run.stdout.match(/BOSUN_REMOVED=(\d+)/);
  const removedCount = removed ? Number(removed[1]) : 0;
  const lookalike = run.stdout.match(/BOSUN_LOOKALIKE=(\d+)/);
  const lookalikeCount = lookalike ? Number(lookalike[1]) : 0;
  const leftoverCount = parseCandidates(run.stdout).length;
  const exitText = `exit ${run.exitCode}`;
  const stderrSudo = stripSudo(run.stderr);
  const stderrTrim = run.stderr.trim();
  const stdoutTrim = run.stdout.trim();
  return {
    stdout: run.stdout,
    stderr: run.stderr,
    exitCode: run.exitCode,
    connectionLost: run.connectionLost === true,
    stderrSudo,
    stderrSudoOrExit: stderrSudo || exitText,
    stderrOrStdoutOrExit: stderrTrim || stdoutTrim || exitText,
    stderrOrStdoutTrim: stderrTrim || stdoutTrim,
    stderrTrim,
    failure: as === 'root' ? (stderrSudo || exitText) : (stderrTrim || stdoutTrim || exitText),
    pruneWhy: (stderrTrim || stdoutTrim || exitText).slice(0, 200),
    checkWhy: stderrSudo || stdoutTrim.slice(0, 120) || exitText,
    removedCount,
    removedWord: removedCount === 1 ? 'key' : 'keys',
    lookalikeCount,
    lookalikeWord: lookalikeCount === 1 ? 'key' : 'keys',
    leftoverCount,
    leftoverWord: leftoverCount === 1 ? 'key' : 'keys',
  };
}

/** Whether a `when` clause holds for a result. `from` reads an earlier action's result. */
function matches(when: ProvisionWhen | undefined, run: RunResult, results: Record<string, RunResult>, values: RenderValues): boolean {
  if (!when) return true;
  const source = when.from ? results[when.from] : run;
  if (when.from && !source) return false;
  if (!source) return false;
  if (when.exitCode !== undefined) {
    const list = Array.isArray(when.exitCode) ? when.exitCode : [when.exitCode];
    if (!list.includes(source.exitCode)) return false;
  }
  if (when.exitCodeNot !== undefined && source.exitCode === when.exitCodeNot) return false;
  if (when.stdoutIncludes !== undefined && !source.stdout.includes(when.stdoutIncludes)) return false;
  if (when.stdoutNotIncludes !== undefined && source.stdout.includes(when.stdoutNotIncludes)) return false;
  if (when.stdoutMatches !== undefined && !new RegExp(when.stdoutMatches, 'm').test(source.stdout)) return false;
  if (when.stderrIncludes !== undefined && !source.stderr.includes(when.stderrIncludes)) return false;
  if (when.connectionLost !== undefined && (source.connectionLost === true) !== when.connectionLost) return false;
  if (when.removedAtLeast !== undefined && Number(source.stdout.match(/BOSUN_REMOVED=(\d+)/)?.[1] ?? -1) < when.removedAtLeast) return false;
  if (when.lookalikeAtLeast !== undefined && Number(source.stdout.match(/BOSUN_LOOKALIKE=(\d+)/)?.[1] ?? -1) < when.lookalikeAtLeast) return false;
  if (when.leftoverAtLeast !== undefined && parseCandidates(source.stdout).length < when.leftoverAtLeast) return false;
  if (when.adminIsRoot !== undefined && Boolean(values.adminIsRoot) !== when.adminIsRoot) return false;
  if (when.replaceKeys !== undefined && Boolean(values.replaceKeys) !== when.replaceKeys) return false;
  return true;
}

function pushOutcome(outcome: ProvisionOutcome, values: RenderValues, steps: string[]): void {
  if (outcome.level === 'silent') return;
  if (!outcome.text) return;
  const text = renderText(outcome.text, values);
  steps.push(outcome.level === 'warning' ? `Warning: ${text}` : text);
}

/** The first matching outcome decides; a fatal one aborts the attempt. */
function applyOutcomes(
  outcomes: ProvisionOutcome[] | undefined,
  run: RunResult,
  values: RenderValues,
  results: Record<string, RunResult>,
  steps: string[],
): { matched: ProvisionOutcome | null; keysRemoved: boolean } {
  const matched = (outcomes || []).find(o => matches(o.when, run, results, values)) || null;
  if (!matched) return { matched: null, keysRemoved: false };
  if (matched.level === 'fatal') {
    throw new ProvisioningFatalError(matched.code || 'PROVISION_ERROR', renderText(matched.text || '', values));
  }
  pushOutcome(matched, values, steps);
  return { matched, keysRemoved: matched.set?.keysRemoved === true };
}

/** Every matching extra outcome is appended after a successful step. */
function applyOnSuccess(
  outcomes: ProvisionOutcome[] | undefined,
  run: RunResult,
  values: RenderValues,
  results: Record<string, RunResult>,
  steps: string[],
): void {
  for (const outcome of outcomes || []) {
    if (!matches(outcome.when, run, results, values)) continue;
    if (outcome.level === 'fatal') throw new ProvisioningFatalError(outcome.code || 'PROVISION_ERROR', renderText(outcome.text || '', values));
    pushOutcome(outcome, values, steps);
  }
}

/** Run the service-account sub-steps in package order and collect their messages. */
export async function runServiceAccountStep(args: {
  adapter: ProvisionAdapterLike;
  section: ProvisioningManifest;
  sshConfig: SshAuth;
  adminPassword: string;
  serviceAccount: string;
  publicKey: string;
  steps: string[];
}): Promise<void> {
  const { adapter, section, sshConfig, adminPassword, serviceAccount, publicKey, steps } = args;
  const values: RenderValues = {
    ...baseValues({
      sshConfig, serviceAccount, shellAccount: DEFAULT_SHELL_ACCOUNT, hostname: sshConfig.host, port: sshConfig.port, publicKey,
    }),
    adminPassword,
  };
  const results: Record<string, RunResult> = {};
  for (const action of section.serviceAccount.actions) {
    if (action.when && !matches(action.when, EMPTY_RUN, results, values)) continue;
    const command = commandFor(adapter, action, values, sshConfig, adminPassword);
    const run = await sshExec(sshConfig, command, { timeoutMs: action.timeoutMs });
    results[action.id] = run;
    const actionValues = { ...values, ...resultValues(run, action.as) };
    const applied = applyOutcomes(action.outcomes, run, actionValues, results, steps);
    if (action.capture) {
      const capture = run.stdout.match(new RegExp(action.capture.regex, 'm'));
      if (capture) {
        values[action.capture.name] = (capture[1] || '').trim();
        for (const [key, template] of Object.entries(action.derive || {})) {
          values[key] = renderText(template, values);
        }
      }
    }
    if (!applied.matched || applied.matched.level === 'step' || applied.matched.level === 'silent') {
      applyOnSuccess(action.onSuccess, run, { ...values, ...resultValues(run, action.as) }, results, steps);
    }
  }
}

/** The non-admin shell account: create, prove it has no admin rights, store its key. */
export async function runShellAccountStep(args: {
  adapter: ProvisionAdapterLike;
  section: ProvisioningManifest;
  sshConfig: SshAuth;
  adminPassword: string;
  hostname: string;
  port: number;
  privilegedAccount: string;
  shellAccount: string;
  replaceKeys: boolean;
  steps: string[];
}): Promise<{ user: string; keyId: string } | null> {
  const { adapter, section, sshConfig, adminPassword, hostname, port, privilegedAccount, shellAccount, replaceKeys, steps } = args;
  const keyName = `${hostname}-${shellAccount}`;
  const pair = generateSSHKeyPair(keyName, 'ed25519');
  const values = baseValues({
    sshConfig, serviceAccount: privilegedAccount, shellAccount, hostname, port, publicKey: pair.publicKey, replaceKeys,
    extra: { account: shellAccount, keyName, label: keyName, accountSuffix: `-${shellAccount}` },
  });
  const spec = section.shellAccount;
  const command = commandFor(adapter, spec, values, sshConfig, adminPassword);
  let run: RunResult;
  if (spec.catchDropped) {
    // The Windows script restarts sshd as its last line, which can cut this connection.
    try {
      run = await sshExec(sshConfig, command, { timeoutMs: spec.timeoutMs });
    } catch (err) {
      run = { stdout: '', stderr: String(err), exitCode: -1 };
    }
  } else {
    run = await sshExec(sshConfig, command, { timeoutMs: spec.timeoutMs });
  }
  const success = (spec.success.exitCode === undefined || run.exitCode === spec.success.exitCode)
    && (spec.success.stdoutIncludes === undefined || run.stdout.includes(spec.success.stdoutIncludes));
  if (!success) {
    steps.push(`Warning: ${renderText(spec.failureText, { ...values, ...resultValues(run, spec.as) })}`);
    return null;
  }

  for (const diagnostic of spec.diagnostics || []) {
    let capture: RegExpMatchArray | null = null;
    if (diagnostic.stdoutRegex) capture = run.stdout.match(new RegExp(diagnostic.stdoutRegex, 'm'));
    else if (diagnostic.stdoutIncludes) capture = run.stdout.includes(diagnostic.stdoutIncludes) ? ([] as unknown as RegExpMatchArray) : null;
    if (!capture) continue;
    const text = renderText(diagnostic.text, {
      ...values, ...resultValues(run, spec.as),
      capture1: capture[1] || '', capture2: capture[2] || '', capture3: capture[3] || '',
    });
    steps.push(diagnostic.level === 'warning' ? `Warning: ${text}` : text);
  }

  const verify = section.shellVerify;
  const verifyCommand = commandFor(adapter, verify, values, sshConfig, adminPassword);
  let verification: { ok: boolean; problems: string[] } | undefined;
  let lastError: unknown = null;
  for (let attempt = 0; attempt < verify.attempts && !verification; attempt++) {
    if (attempt > 0) await new Promise(resolve => setTimeout(resolve, verify.delayMs));
    try {
      const check = await sshExecWithKey(
        { host: hostname, port, username: shellAccount, privateKey: pair.privateKey },
        verifyCommand,
        sshConfig,
        { timeoutMs: verify.timeoutMs },
      );
      verification = verify.parser === 'powershell'
        ? parseWindowsShellVerification(check.stdout, shellAccount)
        : parseShellVerification(check.stdout, shellAccount);
    } catch (err) {
      lastError = err;
    }
  }
  if (!verification) {
    steps.push(`Warning: ${renderText(verify.loginFailureText, { ...values, error: lastError })}`);
    return null;
  }
  if (!verification.ok) {
    steps.push(`Warning: ${renderText(verify.problemsText, { ...values, problems: verification.problems.join('; ') })}`);
    return null;
  }

  const keyId = crypto.randomUUID();
  await rqlite.execute(
    'INSERT INTO ssh_keys (id, name, fingerprint, public_key, private_key_enc, key_type, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)',
    [keyId, keyName, pair.fingerprint, pair.publicKey, encrypt(pair.privateKey, getMasterKey()), 'ed25519', new Date().toISOString()],
  );
  steps.push(renderText(spec.successText, values));
  const restriction = (spec.restriction.outcomes || []).find(o => matches(o.when, run, {}, values));
  if (restriction) pushOutcome(restriction, { ...values, ...resultValues(run, spec.as) }, steps);
  return { user: shellAccount, keyId };
}

/** Remove earlier Bosun keys and list the look-alikes that were left alone. */
export async function runKeyPruneStep(args: {
  adapter: ProvisionAdapterLike;
  section: ProvisioningManifest;
  sshConfig: SshAuth;
  adminPassword: string;
  serviceAccount: string;
  keyName: string;
  publicKey: string;
  steps: string[];
}): Promise<{ keysRemoved: number | null; leftoverKeys: KeyCandidate[] }> {
  const { adapter, section, sshConfig, adminPassword, serviceAccount, keyName, publicKey, steps } = args;
  const spec = section.keyPrune;
  const values = baseValues({
    sshConfig, serviceAccount, shellAccount: DEFAULT_SHELL_ACCOUNT, hostname: sshConfig.host, port: sshConfig.port, publicKey,
    extra: { keyName, label: keyName, accountSuffix: `-${serviceAccount}` },
  });
  const command = commandFor(adapter, spec, values, sshConfig, adminPassword);
  let run: RunResult;
  try {
    run = await sshExec(sshConfig, command, { timeoutMs: spec.timeoutMs });
  } catch (err) {
    steps.push(`Warning: ${renderText(spec.exceptionText, { ...values, error: err })}`);
    return { keysRemoved: null, leftoverKeys: [] };
  }
  const applied = applyOutcomes(spec.outcomes, run, { ...values, ...resultValues(run, spec.as) }, {}, steps);
  const success = !!applied.matched && (applied.matched.level === 'step' || applied.matched.level === 'silent');
  if (success) {
    applyOnSuccess(spec.onSuccess, run, { ...values, ...resultValues(run, spec.as) }, {}, steps);
  }
  const removed = run.stdout.match(/BOSUN_REMOVED=(\d+)/);
  return {
    keysRemoved: applied.keysRemoved && removed ? Number(removed[1]) : null,
    leftoverKeys: success ? parseCandidates(run.stdout) : [],
  };
}

/** Retire the exact earlier Bosun keys from the account Bosun used before. */
export async function runKeyRemoveStep(args: {
  adapter: ProvisionAdapterLike;
  section: ProvisioningManifest;
  sshConfig: SshAuth;
  adminPassword: string;
  account: string;
  publicKey: string;
  bodies: string[];
  requireKeep: boolean;
  steps: string[];
}): Promise<number> {
  const { adapter, section, sshConfig, adminPassword, account, publicKey, bodies, requireKeep, steps } = args;
  const spec = section.keyRemove;
  const values = baseValues({
    sshConfig, serviceAccount: account, shellAccount: DEFAULT_SHELL_ACCOUNT, hostname: sshConfig.host, port: sshConfig.port, publicKey,
    extra: { account, oldFileAccount: account, bodies, requireKeep, accountSuffix: `-${account}` },
  });
  const command = commandFor(adapter, spec, values, sshConfig, adminPassword);
  let run: RunResult;
  try {
    run = await sshExec(sshConfig, command, { timeoutMs: spec.timeoutMs });
  } catch (err) {
    steps.push(`Warning: ${renderText(spec.exceptionText, { ...values, error: err })}`);
    return 0;
  }
  applyOutcomes(spec.outcomes, run, { ...values, ...resultValues(run, spec.as) }, {}, steps);
  const removed = run.stdout.match(/BOSUN_REMOVED=(\d+)/);
  return removed ? Number(removed[1]) : 0;
}

/** Full provisioning flow in package mode. Mirrors the legacy route's order and response shape. */
export async function provisionFromPackages(request: NextRequest, parsedBody?: Record<string, unknown>): Promise<NextResponse> {
  const auth = await requireAuth(request);
  if (auth instanceof NextResponse) return auth;
  const denied = await requirePermission(auth, 'servers.provision');
  if (denied) return denied;

  try {
    const body = parsedBody ?? await request.json();
    const instanceProblem = instanceIdProblem(body.instance_id);
    if (instanceProblem) return fail(instanceProblem, 'VALIDATION_ERROR', 400);
    const instanceId: string | null = typeof body.instance_id === 'string' ? body.instance_id : null;
    let {
      hostname,
      port = 22,
      platform = 'linux',
      service_account = DEFAULT_SERVICE_ACCOUNT,
      shell_account = DEFAULT_SHELL_ACCOUNT,
    } = body;
    const { admin_username, replace_keys = true, create_shell_account = true } = body;
    const platformCheck = validatePlatformInput(platform);
    if (!platformCheck.ok) return fail(platformCheck.message, 'VALIDATION_ERROR', 400);
    platform = platformCheck.id;

    const targetServerId: string | null = typeof body.server_id === 'string' && body.server_id ? body.server_id : null;
    let previousAccount: string | null = null;
    if (targetServerId) {
      // Re-provisioning a server the caller may not see (a group denies servers.view for it) is refused.
      const hidden = await requirePermission(auth, 'servers.view', targetServerId);
      if (hidden) return hidden;
      const rec = await rqlite.query(
        'SELECT s.hostname, s.ssh_port, s.platform, s.ssh_user, s.shell_user, k.name FROM servers s LEFT JOIN ssh_keys k ON k.id = s.ssh_key_id WHERE s.id = ?',
        [targetServerId],
      );
      const row = rec.values?.[0] as (string | number | null)[] | undefined;
      if (!row) return fail('Server not found', 'NOT_FOUND', 404);
      hostname = String(row[0]);
      port = Number(row[1]) || 22;
      const recordPlatform = findAdapter(typeof row[2] === 'string' ? row[2] : null);
      if (!recordPlatform) return fail(unknownPlatformMessage(row[2]), 'UNKNOWN_PLATFORM', 409);
      platform = recordPlatform.id;
      const provisioned = !!(row[3] && row[5] === `${row[0]}-${row[3]}`);
      if (provisioned) previousAccount = String(row[3]);
      // A host Bosun used to reach as root is migrated to the service account: root is never a service account name.
      if (provisioned && String(row[3]) !== 'root' && body.service_account === undefined) service_account = String(row[3]);
      if (body.shell_account === undefined) shell_account = row[4] ? String(row[4]) : DEFAULT_SHELL_ACCOUNT;
    }

    if (!hostname || !admin_username) {
      return fail('hostname and admin_username required', 'VALIDATION_ERROR', 400);
    }

    const source = provisionLoginSource(body);
    if (!source.ok) return fail(source.message, 'VALIDATION_ERROR', 400);

    const { adapter, section } = getProvisioningSection(platform);
    const privilegedAccount = service_account;
    if (!SERVICE_ACCOUNT_RE.test(privilegedAccount)) {
      return fail('service_account must be 1-20 characters (letters, digits, dot, dash, underscore)', 'VALIDATION_ERROR', 400);
    }
    if (create_shell_account !== false && (typeof shell_account !== 'string' || !SHELL_ACCOUNT_RE.test(shell_account) || shell_account === privilegedAccount)) {
      return fail('shell_account must be a lowercase unix account name (1-20 characters: letters, digits, dash, underscore) different from the service account', 'VALIDATION_ERROR', 400);
    }

    // Resolve the login after every other request check, so a malformed request never counts a secret use.
    const login = await resolveProvisionLogin({
      source: source.source, hostname, serverId: targetServerId, principal: auth, ip: clientIp(request) ?? undefined,
    });
    if (!login.ok) return fail(login.message, login.code, login.status);
    const admin_password = login.login.password;
    const adminPasswordSecret = login.login.secret;

    const sshConfig: SshAuth = {
      host: hostname, port, username: admin_username, password: admin_password,
      hostKey: await pinnedHostKey({ serverId: targetServerId, host: hostname, port }),
    };

    try {
      await sshExec(sshConfig, commandFor(adapter, section.connectTest, baseValues({
        sshConfig, serviceAccount: privilegedAccount, shellAccount: DEFAULT_SHELL_ACCOUNT, hostname, port,
      }), sshConfig, admin_password), { timeoutMs: section.connectTest.timeoutMs });
    } catch (err) {
      return fail(`Cannot connect: ${String(err)}`, 'SSH_CONNECT_FAILED', 400);
    }
    try {
      if (!(await resolveElevation(sshConfig, section))) return fail(noElevationMessage(section, admin_username), 'NO_ELEVATION', 400);
    } catch (err) {
      return fail(`Cannot connect: ${String(err)}`, 'SSH_CONNECT_FAILED', 400);
    }

    const previous = await rqlite.query(
      'SELECT k.public_key FROM servers s JOIN ssh_keys k ON k.id = s.ssh_key_id '
      + (targetServerId ? 'WHERE s.id = ?' : 'WHERE LOWER(s.hostname) = LOWER(?) AND COALESCE(s.ssh_port, 22) = ?'),
      targetServerId ? [targetServerId] : [hostname, Number(port) || 22],
    );
    const previousServiceKeys: string[] = (previous.values || []).map(v => String(v[0])).filter(Boolean);

    const keyName = `${hostname}-${privilegedAccount}`;
    const { privateKey, publicKey, fingerprint } = generateSSHKeyPair(keyName, 'ed25519');
    const encryptedPrivateKey = encrypt(privateKey, getMasterKey());

    const keyId = crypto.randomUUID();
    const now = new Date().toISOString();
    await rqlite.execute(
      'INSERT INTO ssh_keys (id, name, fingerprint, public_key, private_key_enc, key_type, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)',
      [keyId, keyName, fingerprint, publicKey, encryptedPrivateKey, 'ed25519', now],
    );

    let setupSteps: string[] = [];
    try {
      setupSteps = [];
      await runServiceAccountStep({
        adapter, section, sshConfig, adminPassword: admin_password, serviceAccount: privilegedAccount, publicKey, steps: setupSteps,
      });
    } catch (err) {
      if (err instanceof ProvisioningFatalError) {
        await rqlite.execute(
          'DELETE FROM ssh_keys WHERE id = ? AND NOT EXISTS (SELECT 1 FROM servers WHERE ssh_key_id = ? OR shell_key_id = ?)',
          [keyId, keyId, keyId],
        ).catch(() => undefined);
        return fail(err.message, err.code, 400);
      }
      throw err;
    }
    const steps: string[] = ['Admin SSH connection OK', 'Generated ED25519 SSH key', ...setupSteps];

    let testSuccess = false;
    try {
      const check = await sshExecWithKey(
        { host: hostname, port, username: privilegedAccount, privateKey },
        commandFor(adapter, section.serviceKeyTest, baseValues({
          sshConfig, serviceAccount: privilegedAccount, shellAccount: DEFAULT_SHELL_ACCOUNT, hostname, port, publicKey,
        }), sshConfig, admin_password),
        sshConfig,
        { timeoutMs: section.serviceKeyTest.timeoutMs },
      );
      if (check.connectionLost) throw new Error('the connection dropped before the login could be verified');
      testSuccess = check.exitCode === 0;
      if (!testSuccess) throw new Error(`the login returned exit ${check.exitCode}`);
      steps.push('Key-based connection OK');
    } catch (err) {
      steps.push(`Key test failed: ${String(err)}`);
    }

    const discardUnusedNewKey = async () => {
      await rqlite.execute(
        'DELETE FROM ssh_keys WHERE id = ? AND NOT EXISTS (SELECT 1 FROM servers WHERE ssh_key_id = ? OR shell_key_id = ?)',
        [keyId, keyId, keyId],
      );
    };

    if (!testSuccess) {
      steps.push('Warning: The server record was left unchanged and the earlier Bosun keys were kept, so Bosun still has a working key for this host.');
      await discardUnusedNewKey();
    }

    let existingServer: { id: string; name: string } | null = null;
    let existingRecord: { id: string; oldKeyId: string | null; oldShellKeyId: string | null } | null = null;
    if (testSuccess) {
      const found = await rqlite.query(
        'SELECT id, name, ssh_key_id, shell_key_id FROM servers WHERE '
        + (targetServerId ? 'id = ?' : 'LOWER(hostname) = LOWER(?) AND COALESCE(ssh_port, 22) = ?') + ' LIMIT 1',
        targetServerId ? [targetServerId] : [hostname, Number(port) || 22],
      );
      const row = found.values?.[0] as (string | null)[] | undefined;
      if (row) {
        const [existingId, existingName, oldKeyId, oldShellKeyId] = row as string[];
        await rqlite.execute('UPDATE servers SET ssh_key_id = ?, ssh_user = ?, updated_at = ? WHERE id = ?', [keyId, privilegedAccount, now, existingId]);
        if (sshConfig.hostKey) {
          await rqlite.execute('UPDATE servers SET host_key_fingerprint = ? WHERE id = ? AND host_key_fingerprint IS NULL', [sshConfig.hostKey, existingId]);
        }
        existingRecord = { id: existingId, oldKeyId: oldKeyId ?? null, oldShellKeyId: oldShellKeyId ?? null };
        existingServer = { id: existingId, name: existingName };
        steps.push(`This host is already added as "${existingName}"; it now uses the new key`);
      }
    }

    let keysRemoved: number | null = null;
    let leftoverKeys: KeyCandidate[] = [];
    if (replace_keys !== false) {
      if (!testSuccess) {
        steps.push('Warning: Earlier Bosun keys were not removed because the new key could not be verified.');
      } else {
        try {
          const pruned = await runKeyPruneStep({
            adapter, section, sshConfig, adminPassword: admin_password, serviceAccount: privilegedAccount,
            keyName, publicKey, steps,
          });
          keysRemoved = pruned.keysRemoved;
          leftoverKeys = pruned.leftoverKeys;
        } catch (err) {
          steps.push(`Warning: Could not remove earlier Bosun keys (${String(err).slice(0, 200)}); they are still authorized.`);
        }
      }
    }

    let shell: { user: string; keyId: string } | null = null;
    if (create_shell_account !== false) {
      if (!testSuccess) {
        steps.push('Warning: The non-admin shell account was not created because the service account could not be verified.');
      } else {
        try {
          shell = await runShellAccountStep({
            adapter, section, sshConfig, adminPassword: admin_password, hostname, port,
            privilegedAccount, shellAccount: shell_account, replaceKeys: replace_keys !== false, steps,
          });
        } catch (err) {
          steps.push(`Warning: Could not set up the non-admin shell account (${String(err).slice(0, 200)}); API terminals and shell commands are not enabled for this host.`);
        }
      }
    }

    if (shell && existingRecord) {
      await rqlite.execute('UPDATE servers SET shell_user = ?, shell_key_id = ? WHERE id = ?', [shell.user, shell.keyId, existingRecord.id]);
    }

    let previousKeysRemoved = 0;
    if (testSuccess && replace_keys !== false) {
      const newBody = keyBody(publicKey);
      const oldFileAccount = previousAccount && previousAccount !== privilegedAccount ? previousAccount : privilegedAccount;
      const bodies = previousServiceKeys.map(keyBody).filter(b => b && b !== newBody);
      if (bodies.length) {
        try {
          previousKeysRemoved = await runKeyRemoveStep({
            adapter, section, sshConfig, adminPassword: admin_password, account: oldFileAccount,
            publicKey, bodies, requireKeep: oldFileAccount === privilegedAccount, steps,
          });
        } catch (err) {
          steps.push(`Warning: Could not remove the previous Bosun key (${String(err).slice(0, 160)}); it may still be authorized.`);
        }
      }
    }

    // A host Bosun used to reach as root is migrated silently: the admin login is never a "service account" to delete.
    if (testSuccess && targetServerId && previousAccount && previousAccount !== privilegedAccount && previousAccount !== 'root') {
      const how = renderText(section.serviceAccount.removeAccountHint, baseValues({
        sshConfig, serviceAccount: privilegedAccount, shellAccount: DEFAULT_SHELL_ACCOUNT, hostname, port,
        extra: { previousAccount },
      }));
      steps.push(`Warning: The old service account "${previousAccount}" still exists on this host (its Bosun key was ${replace_keys !== false ? 'retired' : 'not removed'}). It is not deleted automatically: ${how} if nothing else uses it.`);
    }

    if (existingRecord) {
      if (shell && existingRecord.oldShellKeyId && existingRecord.oldShellKeyId !== shell.keyId) {
        await rqlite.execute('DELETE FROM ssh_keys WHERE id = ? AND NOT EXISTS (SELECT 1 FROM servers WHERE ssh_key_id = ? OR shell_key_id = ?)', [existingRecord.oldShellKeyId, existingRecord.oldShellKeyId, existingRecord.oldShellKeyId]);
      }
      if (existingRecord.oldKeyId && existingRecord.oldKeyId !== keyId) {
        await rqlite.execute('DELETE FROM ssh_keys WHERE id = ? AND NOT EXISTS (SELECT 1 FROM servers WHERE ssh_key_id = ? OR shell_key_id = ?)', [existingRecord.oldKeyId, existingRecord.oldKeyId, existingRecord.oldKeyId]);
      }
    }

    await rqlite.execute(
      'INSERT INTO audit_log (id, user_id, action, category, details, created_at) VALUES (?, ?, ?, ?, ?, ?)',
      [crypto.randomUUID(), (auth as any).userId, 'server.provision', 'server', JSON.stringify({ ...instanceDetail(instanceId), steps, service_account: privilegedAccount, platform, replace_keys: replace_keys !== false, keys_removed: keysRemoved, previous_keys_removed: previousKeysRemoved, reprovision: !!targetServerId, existing_server: existingServer?.id ?? null, admin_password_secret: adminPasswordSecret }), now],
    );

    return NextResponse.json({
      data: {
        ssh_key_id: keyId,
        ssh_key_name: keyName,
        service_account: privilegedAccount,
        platform,
        public_key: publicKey,
        test_success: testSuccess,
        existing_server: existingServer,
        keys_removed: keysRemoved,
        previous_keys_removed: previousKeysRemoved,
        leftover_keys: leftoverKeys.map(k => ({ fingerprint: k.fingerprint, comment: k.comment })),
        shell_user: shell?.user ?? null,
        shell_key_id: shell?.keyId ?? null,
        host_key_fingerprint: sshConfig.hostKey ?? null,
        steps,
      },
    });
  } catch (error) {
    if (error instanceof ProvisioningUnsupportedError) return fail(error.message, error.code, error.status);
    console.error('Provision error:', error);
    return fail(String(error), 'PROVISION_ERROR', 500);
  }
}

/** The leftover-key cleanup flow in package mode. */
export async function provisionKeysFromPackages(request: NextRequest, parsedBody?: Record<string, unknown>): Promise<NextResponse> {
  const auth = await requireAuth(request);
  if (auth instanceof NextResponse) return auth;
  const denied = await requirePermission(auth, 'servers.provision');
  if (denied) return denied;

  const bad = (message: string, status = 400, code = 'VALIDATION_ERROR') => fail(message, code, status);
  let body: Record<string, unknown>;
  try { body = parsedBody ?? await request.json(); } catch { return bad('Invalid JSON body'); }
  const parsed = parseProvisionKeysInput(body);
  if (!parsed.ok) return bad(parsed.message);
  const { hostname, port, adminUser, adminPassword, platform, keepKeyId, fingerprints } = parsed.value;

  try {
    const { adapter, section } = getProvisioningSection(platform);
    const account = parsed.value.serviceAccount;
    const label = `${hostname}-${account}`;
    const row = await rqlite.query('SELECT public_key FROM ssh_keys WHERE id = ? AND name = ?', [keepKeyId, label]);
    const publicKey = row.values?.[0]?.[0] as string | undefined;
    if (!publicKey || !keyBody(publicKey)) return bad('The host\'s Bosun key was not found', 404, 'NOT_FOUND');

    const ssh: SshAuth = { host: hostname, port, username: adminUser, password: adminPassword, hostKey: await pinnedHostKey({ host: hostname, port }) };
    try {
      const connectSpec = section.keysConnectTest || section.connectTest;
      await sshExec(ssh, commandFor(adapter, connectSpec, baseValues({
        sshConfig: ssh, serviceAccount: account, shellAccount: DEFAULT_SHELL_ACCOUNT, hostname, port, publicKey,
      }), ssh, adminPassword));
    } catch (err) {
      return bad(`Cannot connect: ${String(err)}`, 400, 'SSH_CONNECT_FAILED');
    }
    try {
      if (!(await resolveElevation(ssh, section))) return bad(noElevationMessage(section, adminUser), 400, 'NO_ELEVATION');
    } catch (err) {
      return bad(`Cannot connect: ${String(err)}`, 400, 'SSH_CONNECT_FAILED');
    }

    const listValues = baseValues({
      sshConfig: ssh, serviceAccount: account, shellAccount: DEFAULT_SHELL_ACCOUNT, hostname, port, publicKey,
      extra: { keyName: label, label, accountSuffix: `-${account}` },
    });
    const listed = await sshExec(ssh, commandFor(adapter, section.keyPrune, listValues, ssh, adminPassword));
    const candidates = parseCandidates(listed.stdout);
    const chosen = candidates.filter(c => (fingerprints as string[]).includes(c.fingerprint));
    if (chosen.length === 0) {
      return NextResponse.json({ data: { removed: 0, remaining: candidates.map(c => ({ fingerprint: c.fingerprint, comment: c.comment })) } });
    }

    const bodies = chosen.map(c => c.body);
    const removeValues = baseValues({
      sshConfig: ssh, serviceAccount: account, shellAccount: DEFAULT_SHELL_ACCOUNT, hostname, port, publicKey,
      extra: { account, oldFileAccount: account, bodies, requireKeep: true, accountSuffix: `-${account}` },
    });
    const removal = await sshExec(ssh, commandFor(adapter, section.keyRemove, removeValues, ssh, adminPassword));
    const removed = removal.stdout.match(/BOSUN_REMOVED=(\d+)/);
    if (!removed) {
      const why = removal.stdout.includes('BOSUN_RESTORED') ? 'a safety check failed, so the original file was restored'
        : removal.stdout.includes('BOSUN_NEWKEY_MISSING') ? 'the host\'s Bosun key was not found in the file'
        : (stripSudo(removal.stderr) || removal.stdout.trim() || `exit ${removal.exitCode}`).slice(0, 200);
      await logAudit({ userId: auth.userId, action: AuditActions.SERVER_PROVISION_KEYS, status: 'failure', details: `${hostname}: ${why}` });
      return bad(`The keys were not removed: ${why}`, 502, 'KEY_REMOVE_FAILED');
    }

    const n = Number(removed[1]);
    await logAudit({
      userId: auth.userId, action: AuditActions.SERVER_PROVISION_KEYS, status: 'success',
      details: JSON.stringify({ host: hostname, account, removed: n, fingerprints: chosen.map(c => c.fingerprint), comments: chosen.map(c => c.comment) }).slice(0, 900),
    });
    const gone = new Set(chosen.map(c => c.fingerprint));
    return NextResponse.json({ data: { removed: n, remaining: candidates.filter(c => !gone.has(c.fingerprint)).map(c => ({ fingerprint: c.fingerprint, comment: c.comment })) } });
  } catch (error) {
    if (error instanceof ProvisioningUnsupportedError) return fail(error.message, error.code, error.status);
    console.error('Key cleanup error:', error);
    return bad(String(error), 500, 'KEY_CLEANUP_ERROR');
  }
}
