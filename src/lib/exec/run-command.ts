/**
 * Running one command on a host for the MCP `server_command` and `container_exec` tools, and for approved one-time
 * command requests.
 *
 * Deliberately neutral (no access-request or MCP imports) so approval code can run a command without a cycle. It uses
 * the same library functions as the REST exec routes: the non-admin shell account for `user`, the privileged service
 * account for `service`, the same rate limit and the same audit actions.
 */
import { loadShellTarget, assertShellAccountSafe, runOnShellTarget } from '@/lib/ssh/shell-target';
import { loadServerTarget, runOnServerId } from '@/lib/ssh/connection-pool';
import { logAudit, AuditActions } from '@/lib/audit/logger';
import { consumeActionRateLimit } from '@/lib/utils/rate-limiter';
import { redactCommandText } from '@/lib/security/redact-command';
import { getAdapter } from '@/lib/os/registry';
import type { PlatformId } from '@/lib/os/platforms';

export const MAX_COMMAND_LENGTH = 4000;
export const CONTAINER_NAME_RE = /^[A-Za-z0-9][A-Za-z0-9_.-]{0,127}$/;

export type CommandAccount = 'user' | 'service';

export interface RunCommandOptions {
  serverId: string;
  command: string;
  as: CommandAccount;
  timeoutMs?: number;
  /** Who the audit entry names (the requester, for an approved request). */
  userId?: string;
  ip?: string;
  approvedBy?: string;
  requestId?: string;
}

export interface RunCommandResult {
  stdout: string;
  stderr: string;
  exitCode: number;
  timedOut: boolean;
  account: string;
  as: CommandAccount;
}

export class CommandError extends Error {
  constructor(message: string, readonly status = 400, readonly code = 'COMMAND_FAILED') {
    super(message);
  }
}

function validate(command: string): string {
  const trimmed = command.trim();
  if (!trimmed) throw new CommandError('command is required', 400, 'COMMAND_REQUIRED');
  if (trimmed.length > MAX_COMMAND_LENGTH) throw new CommandError(`command is longer than ${MAX_COMMAND_LENGTH} characters`, 400, 'COMMAND_TOO_LONG');
  return trimmed;
}

function noteOf(opts: RunCommandOptions): string {
  return opts.approvedBy ? ` approved by ${opts.approvedBy}${opts.requestId ? ` (request ${opts.requestId})` : ''}` : '';
}

/**
 * How long the SSH channel stays open past the command's own deadline. The host stops the command itself (timeout /
 * taskkill) and then still reports what it printed and that it was stopped; closing the channel at the same moment lost
 * all of that ("(no output)" for a command that had printed lines). Only a host that ignores its deadline hits this.
 */
export const REMOTE_TIMEOUT_GRACE_MS = 15_000;

function timeoutOf(ms: number | undefined, fallback = 60_000): number {
  return Math.min(Math.max(Math.round(ms ?? fallback), 1000), 300_000);
}

/**
 * Give the command itself a deadline on the host. Closing the SSH channel from here does not reliably stop the remote
 * process (a `sleep 20` keeps the channel open until it exits), so a command that ignores the timeout would hold the
 * call — and an approved one-time run — open far longer than declared. `timeout` also kills the children it started.
 * `bash` runs the command when the host has it (so bash-only syntax such as `[[ ]]` works), `sh` otherwise.
 * Hosts without `timeout` run the command as before (no stronger guarantee than the channel close).
 * On Windows the command runs as a child `powershell.exe -EncodedCommand` (no quoting to get wrong); when it outlives the
 * deadline its whole process tree is ended with `taskkill /T /F` and the call exits 124, like `timeout` does.
 */
export function withRemoteTimeout(platform: PlatformId, command: string, timeoutMs: number): string {
  return getAdapter(platform).remoteTimeout(command, timeoutMs);
}

/**
 * `timeout` exits 124 when it stopped the command, and 137 (128 + KILL) when the command ignored TERM and was killed
 * `-k 5` seconds later; the channel close is the local backstop. A 137 counts only once the deadline has passed, so a
 * command killed for another reason (out of memory) is not reported as a timeout.
 */
function stoppedByTimeout(r: { exitCode: number; timedOut?: boolean }, elapsedMs = 0, timeoutMs = Infinity): boolean {
  return !!r.timedOut || r.exitCode === 124 || (r.exitCode === 137 && elapsedMs >= timeoutMs);
}

/** Run one command as the host's non-admin shell account (or the privileged service account). */
export async function runServerCommand(opts: RunCommandOptions): Promise<RunCommandResult> {
  const command = validate(opts.command);
  const timeoutMs = timeoutOf(opts.timeoutMs);
  const started = Date.now();
  const note = noteOf(opts);

  try {
    if (opts.as === 'user') {
      const target = await loadShellTarget(opts.serverId);
      await assertShellAccountSafe(target);
      const r = await runOnShellTarget(target, withRemoteTimeout(target.platform, command, timeoutMs), { timeoutMs: timeoutMs + REMOTE_TIMEOUT_GRACE_MS });
      await logAudit({
        userId: opts.userId, serverId: opts.serverId, ipAddress: opts.ip,
        action: AuditActions.SERVER_SHELL_EXEC, status: r.exitCode === 0 ? 'success' : 'failure',
        details: `${target.config.username}: ${redactCommandText(command).slice(0, 500)}${note}`.slice(0, 900), durationMs: Date.now() - started,
      });
      return { stdout: r.stdout.slice(0, 256 * 1024), stderr: r.stderr.slice(0, 64 * 1024), exitCode: r.exitCode, timedOut: stoppedByTimeout(r, Date.now() - started, timeoutMs), account: target.config.username, as: 'user' };
    }
    const target = await loadServerTarget(opts.serverId);
    const r = await runOnServerId(opts.serverId, withRemoteTimeout(target.platform, command, timeoutMs), { timeoutMs: timeoutMs + REMOTE_TIMEOUT_GRACE_MS });
    await logAudit({
      userId: opts.userId, serverId: opts.serverId, ipAddress: opts.ip,
      action: AuditActions.SERVER_EXEC, status: r.exitCode === 0 ? 'success' : 'failure',
      details: `${redactCommandText(command).slice(0, 500)}${note}`.slice(0, 900), durationMs: Date.now() - started,
    });
    return { stdout: r.stdout.slice(0, 256 * 1024), stderr: r.stderr.slice(0, 64 * 1024), exitCode: r.exitCode, timedOut: stoppedByTimeout(r, Date.now() - started, timeoutMs), account: target.config.username, as: 'service' };
  } catch (error) {
    await logAudit({
      userId: opts.userId, serverId: opts.serverId, ipAddress: opts.ip,
      action: opts.as === 'user' ? AuditActions.SERVER_SHELL_EXEC : AuditActions.SERVER_EXEC, status: 'failure',
      details: `refused or failed: ${String(error).slice(0, 200)}${note}`.slice(0, 900), durationMs: Date.now() - started,
    }).catch(() => undefined);
    throw error;
  }
}

interface ContainerExec {
  line: string;
  /** True when the command travels as base64 and the container must decode it. */
  viaBase64: boolean;
}

/**
 * The `docker exec` line for one command, quoted for the shell that parses it on the host.
 *
 * POSIX hosts get the command as one single-quoted argument. A Windows host parses the line as PowerShell, where
 * `'\''` does not escape a quote: a command holding a quote (or a typographic one, U+2018-U+201B) would end the string
 * and run on the host, as the service account. So there the command is base64-encoded and decoded inside the
 * container, leaving only the container name (checked by CONTAINER_NAME_RE) and base64 characters in the line.
 * An unknown platform is refused rather than guessed: the adapter lookup throws.
 */
function buildContainerExec(platform: PlatformId, container: string, command: string): ContainerExec {
  const adapter = getAdapter(platform);
  if (adapter.family === 'powershell') {
    const encoded = Buffer.from(command, 'utf8').toString('base64');
    // `set -f` and an empty IFS keep the decoded command one word for `sh -c` (no globbing, no word splitting).
    // `&&` means a missing base64 runs nothing and exits non-zero; `exec` passes the command's exit code on and
    // leaves it the container's stdin, which piping the script into `sh` would take for the rest of the script.
    return { line: `docker exec ${shq(container)} sh -c 'set -f;IFS=;x=$(echo ${encoded}|base64 -d)&&exec sh -c $x'`, viaBase64: true };
  }
  if (adapter.family !== 'posix') {
    throw new CommandError(`A container command cannot be run on platform "${adapter.id}"`, 409, 'CONTAINER_COMMAND_UNSUPPORTED');
  }
  return { line: `docker exec ${shq(container)} sh -c ${shq(command)}`, viaBase64: false };
}

/** The `docker exec` line for a command in a container on `platform` (see buildContainerExec). */
export function containerExecLine(platform: PlatformId, container: string, command: string): string {
  return buildContainerExec(platform, container, command).line;
}

/**
 * Run one command inside a container as the host's service account.
 *
 * The command is passed to a shell *inside* the container (`docker exec <c> sh -c <command>`), never left in the host
 * command line: anything unquoted after the container name would run on the host, as an account that may have sudo and
 * Docker access, for a caller who only holds a grant for that one container. buildContainerExec keeps caller text out
 * of the host's own parser on Windows too.
 */
export async function runContainerCommand(opts: { serverId: string; container: string; command: string; timeoutMs?: number; userId?: string; ip?: string }): Promise<RunCommandResult> {
  const container = opts.container.trim();
  if (!CONTAINER_NAME_RE.test(container)) throw new CommandError('container must be a container name or id', 400, 'INVALID_CONTAINER');
  const command = validate(opts.command);
  const timeoutMs = timeoutOf(opts.timeoutMs);
  const started = Date.now();
  try {
    const target = await loadServerTarget(opts.serverId);
    const { line: run, viaBase64 } = buildContainerExec(target.platform, container, command);
    const r = await runOnServerId(opts.serverId, withRemoteTimeout(target.platform, run, timeoutMs), { timeoutMs: timeoutMs + REMOTE_TIMEOUT_GRACE_MS });
    if (r.exitCode !== 0 && /executable file not found|no such file or directory: sh\b/i.test(r.stderr)) {
      throw new CommandError('This container has no POSIX shell (sh), so a command cannot be run in it', 409, 'CONTAINER_NO_SHELL');
    }
    // A shell says "base64: not found" (dash, BusyBox) or "base64: command not found" (bash) and exits 127; the 127
    // keeps a command that prints those words from being reported as a missing base64.
    const noBase64 = viaBase64 && (
      (r.exitCode === 127 && /base64: (command )?not found/i.test(r.stderr)) ||
      /exec: "?base64"?:? executable file not found/i.test(r.stderr)
    );
    if (noBase64) {
      throw new CommandError('This container has no base64, which a command run on this platform is passed through; install it (coreutils or busybox)', 409, 'CONTAINER_NO_BASE64');
    }
    await logAudit({
      userId: opts.userId, serverId: opts.serverId, ipAddress: opts.ip,
      action: AuditActions.SERVER_EXEC, status: r.exitCode === 0 ? 'success' : 'failure',
      details: `docker exec ${container}: ${redactCommandText(command).slice(0, 400)}`, durationMs: Date.now() - started,
    });
    return { stdout: r.stdout.slice(0, 256 * 1024), stderr: r.stderr.slice(0, 64 * 1024), exitCode: r.exitCode, timedOut: stoppedByTimeout(r, Date.now() - started, timeoutMs), account: 'service', as: 'service' };
  } catch (error) {
    await logAudit({
      userId: opts.userId, serverId: opts.serverId, ipAddress: opts.ip,
      action: AuditActions.SERVER_EXEC, status: 'failure',
      details: `docker exec ${container}: refused or failed: ${String(error).slice(0, 200)}`, durationMs: Date.now() - started,
    }).catch(() => undefined);
    throw error;
  }
}

/** Single-quote a value for a POSIX shell. */
function shq(s: string): string {
  return `'${s.replace(/'/g, `'\\''`)}'`;
}

/** The same rate limit the REST exec routes use. */
export function commandRateLimited(userId: string): boolean {
  return !consumeActionRateLimit(userId).allowed;
}
