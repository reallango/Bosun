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
export function withRemoteTimeout(platform: 'linux' | 'windows', command: string, timeoutMs: number): string {
  const seconds = Math.max(1, Math.ceil(timeoutMs / 1000));
  if (platform === 'windows') {
    const encoded = Buffer.from(command, 'utf16le').toString('base64');
    return [
      `$bt = [IO.Path]::GetTempFileName(); $bo = "$bt.out"; $be = "$bt.err"`,
      `$bp = Start-Process -FilePath powershell.exe -ArgumentList '-NoProfile','-NonInteractive','-EncodedCommand','${encoded}' -NoNewWindow -PassThru -RedirectStandardOutput $bo -RedirectStandardError $be`,
      `$null = $bp.Handle`, // without this ExitCode stays empty for a redirected process
      // taskkill ends the whole tree, but a standard account logged in with a key is refused it ("Access denied", it
      // needs WMI): the command then kept running and held its output files. Process.Kill() always works on our own
      // child (only that process, so the tree is not covered there).
      `if ($bp.WaitForExit(${seconds * 1000})) { $bx = $bp.ExitCode } else { & taskkill.exe /PID $bp.Id /T /F 2>&1 | Out-Null; if (-not $bp.WaitForExit(1000)) { try { $bp.Kill() } catch {}; $null = $bp.WaitForExit(3000) }; $bx = 124 }`,
      // The child shares this console, so it writes its redirected output in the console's output encoding (UTF-8
      // once the transport preamble switched it); Get-Content would read the file as ANSI and double-encode "é". The
      // files are opened shared: a process the command started may still hold them open for writing.
      `$benc = [Console]::OutputEncoding`,
      `function Read-BosunFile($p) { try { $fs = [IO.File]::Open($p, 'Open', 'Read', 'ReadWrite, Delete'); try { (New-Object IO.StreamReader($fs, $benc)).ReadToEnd() } finally { $fs.Dispose() } } catch { $null } }`,
      `$bout = Read-BosunFile $bo; if ($bout) { [Console]::Out.Write($bout) }`,
      `$berr = Read-BosunFile $be; if ($berr) { [Console]::Error.Write($berr) }`,
      `if ($bx -eq 124) { [Console]::Error.WriteLine('Stopped after ${seconds} s (timeout)') }`,
      `Remove-Item -LiteralPath $bt, $bo, $be -Force -ErrorAction SilentlyContinue`,
      `exit $bx`,
    ].join('\n');
  }
  const shell = 'if command -v bash >/dev/null 2>&1; then S=bash; else S=sh; fi';
  return `${shell}; if command -v timeout >/dev/null 2>&1; then timeout -k 5 ${seconds} "$S" -c ${shq(command)}; else "$S" -c ${shq(command)}; fi`;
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

/**
 * Run one command inside a container as the host's service account.
 *
 * The command is passed to a shell *inside* the container (`docker exec <c> sh -c <command>`), never left in the host
 * command line: anything unquoted after the container name would run on the host, as an account that may have sudo and
 * Docker access, for a caller who only holds a grant for that one container.
 */
export async function runContainerCommand(opts: { serverId: string; container: string; command: string; timeoutMs?: number; userId?: string; ip?: string }): Promise<RunCommandResult> {
  const container = opts.container.trim();
  if (!CONTAINER_NAME_RE.test(container)) throw new CommandError('container must be a container name or id', 400, 'INVALID_CONTAINER');
  const command = validate(opts.command);
  const timeoutMs = timeoutOf(opts.timeoutMs);
  const started = Date.now();
  const run = `docker exec ${shq(container)} sh -c ${shq(command)}`;
  try {
    const target = await loadServerTarget(opts.serverId);
    const r = await runOnServerId(opts.serverId, withRemoteTimeout(target.platform, run, timeoutMs), { timeoutMs: timeoutMs + REMOTE_TIMEOUT_GRACE_MS });
    if (r.exitCode !== 0 && /executable file not found|no such file or directory: sh\b/i.test(r.stderr)) {
      throw new CommandError('This container has no POSIX shell (sh), so a command cannot be run in it', 409, 'CONTAINER_NO_SHELL');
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
