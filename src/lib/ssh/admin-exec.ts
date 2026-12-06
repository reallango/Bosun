/**
 * Running commands on a host as the administrator whose password the person typed (provisioning
 * and key cleanup). The password is used for this one call and never stored.
 *
 * Host keys: a host Bosun already knows is held to its pinned fingerprint
 * (servers.host_key_fingerprint), so a spoofed host never sees the password.
 * A new host is trusted on first use, and every later connection in the same
 * request is held to the key seen first (`hostKey` is filled in then).
 */
import { rqlite } from '@/lib/db/rqlite-client';
import * as sshHelpers from '@/lib/collect/ssh';

export interface SshAuth {
  host: string;
  port: number;
  username: string;
  password: string;
  /** Expected host key fingerprint (SHA256:...). Filled in by the first connection when unset. */
  hostKey?: string;
}

/** A command plus what to feed it on stdin (keeps the sudo password off the host's process list). */
export interface RootCommand { command: string; stdin: string }

type ExecResult = { stdout: string; stderr: string; exitCode: number; connectionLost?: boolean; truncated?: boolean };

/**
 * The fingerprint pinned for this host, if Bosun has one: by server id, else
 * by address. Throws when the database cannot be read (never fails open).
 */
export async function pinnedHostKey(target: { serverId?: string | null; host: string; port: number }): Promise<string | undefined> {
  const res = target.serverId
    ? await rqlite.query('SELECT host_key_fingerprint FROM servers WHERE id = ?', [target.serverId])
    : await rqlite.query(
      'SELECT host_key_fingerprint FROM servers WHERE LOWER(hostname) = LOWER(?) AND COALESCE(ssh_port, 22) = ? AND host_key_fingerprint IS NOT NULL LIMIT 1',
      [target.host, Number(target.port) || 22]);
  const fp = res.values?.[0]?.[0];
  return typeof fp === 'string' && fp ? fp : undefined;
}

/** Connect with the host key check: pinned when known, else trust on first use (recorded in `pin.hostKey`). */
export async function connectPinned(
  opts: { host: string; port: number; username: string; password?: string; privateKey?: string },
  pin: { hostKey?: string },
): Promise<import('ssh2').Client> {
  return sshHelpers.connect({
    ...opts,
    readyTimeout: 10000,
    keepaliveInterval: 0,
    expectedFingerprint: pin.hostKey,
    onNewFingerprint: (fp: string) => { if (!pin.hostKey) pin.hostKey = fp; },
  });
}

/** How long a remote step may run before the channel is closed and the call returns. */
export interface ExecOptions {
  /** Defaults to the command timeout below; exec() settles at the timeout even if the host never confirms the close. */
  timeoutMs?: number;
  /** How long to wait for the server to answer the exec request itself (default 15 s). */
  startTimeoutMs?: number;
}

/** Run a command (or a command with stdin) over SSH with a password. */
export async function sshExec(config: SshAuth, command: string | RootCommand, opts: ExecOptions = {}): Promise<ExecResult> {
  const cmd = typeof command === 'string' ? { command, stdin: undefined } : command;
  return runWithRetry(() => connectPinned(config, config), cmd, opts, 120000);
}

/** Run one command (or a command with stdin) over SSH with a private key, held to `pin.hostKey` the same way. */
export async function sshExecWithKey(
  target: { host: string; port: number; username: string; privateKey: string },
  command: string | RootCommand,
  pin: { hostKey?: string },
  opts: ExecOptions = {},
): Promise<ExecResult> {
  const cmd = typeof command === 'string' ? { command, stdin: undefined } : command;
  return runWithRetry(() => connectPinned(target, pin), cmd, opts, 30000);
}

/**
 * Run one command on its own connection, retrying once on a fresh connection when the command
 * provably never started (see isRetryableExecError). A Windows OpenSSH server can stay silent on
 * the exec request until the child exits, and the child (a script fed on stdin) waits for that
 * stdin: ending the stuck connection makes sshd tear the child down, and the retry is clean.
 */
async function runWithRetry(
  connect: () => Promise<import('ssh2').Client>,
  cmd: { command: string; stdin: string | undefined },
  opts: ExecOptions,
  defaultTimeoutMs: number,
): Promise<ExecResult> {
  const execOpts = { stdin: cmd.stdin, timeoutMs: opts.timeoutMs ?? defaultTimeoutMs, startTimeoutMs: opts.startTimeoutMs };
  const conn = await withTimeout(connect(), 15000, 'SSH connection timeout');
  try {
    const r = await sshHelpers.execRetrying(conn, cmd.command, execOpts, async () => {
      try { conn.end(); } catch { /* ignore */ }
      return withTimeout(connect(), 15000, 'SSH connection timeout');
    });
    return { stdout: r.stdout, stderr: r.stderr, exitCode: r.exitCode, connectionLost: r.connectionLost === true, truncated: r.truncated === true };
  } finally {
    try { conn.end(); } catch { /* ignore */ }
  }
}

function withTimeout<T>(p: Promise<T>, ms: number, message: string): Promise<T> {
  let timer: ReturnType<typeof setTimeout>;
  return Promise.race([
    p.finally(() => clearTimeout(timer)),
    new Promise<T>((_, reject) => { timer = setTimeout(() => reject(new Error(message)), ms); }),
  ]);
}

export function stripSudo(stderr: string): string {
  return stderr.replace(/^\[sudo\]/gm, '').trim();
}

/** Single-quote a value for a POSIX shell. */
export const shq = (s: string) => `'${s.replace(/'/g, `'\\''`)}'`;

/**
 * How an administrator who is not root becomes root for provisioning. An OS package may declare an ordered list
 * (`provisioning.elevation.methods` in os.json); a package that declares none gets `SUDO_ELEVATION`, which is what
 * every package did before the list existed.
 */
export interface ElevationMethod {
  /** A short name, shown in errors. */
  id: string;
  /** A POSIX shell test that exits 0 when this method can be used by the admin account (it must not prompt). */
  check: string;
  /** The command that runs the script as root. `{{run}}` stands for the script's own `sh -c "..."` command. */
  command: string;
  /** `password`: the admin password goes in on stdin (sudo -S). `none`: nothing is fed in (doas -n, a NOPASSWD rule). */
  stdin: 'password' | 'none';
}

/** sudo with the admin password on stdin: the behaviour that provisioning always had. */
export const SUDO_ELEVATION: ElevationMethod = {
  id: 'sudo',
  check: "sudo -S -p '' true",
  command: "sudo -S -p '' {{run}}",
  stdin: 'password',
};

/** The placeholder in an elevation command that the script's own command replaces. */
export const ELEVATION_RUN_PLACEHOLDER = '{{run}}';

/** `sh -c` of a script that travels base64-encoded, so it can contain any quoting and runs under sh, not the admin's login shell. */
function shRun(script: string): string {
  return `sh -c "$(printf %s '${Buffer.from(script).toString('base64')}' | base64 -d)"`;
}

/**
 * Wrap a script so it runs as root on the host: directly when the admin user is
 * root, otherwise through the elevation method (sudo with the admin password by default), whose password, when it
 * needs one, goes in on stdin (never on the command line, where other users of the host could see it). The
 * script travels base64-encoded so it can contain any quoting.
 */
export function asRootCommand(sshConfig: SshAuth, adminPassword: string, script: string, method: ElevationMethod = SUDO_ELEVATION): RootCommand {
  // The script's own stdin is closed first, so it can never read the password
  // (sudo may not ask for it: NOPASSWD, or a cached sudo timestamp).
  const run = shRun(`exec </dev/null\n${script}`);
  if (sshConfig.username === 'root') return { command: run, stdin: '' };
  return {
    command: method.command.split(ELEVATION_RUN_PLACEHOLDER).join(run),
    stdin: method.stdin === 'password' ? `${adminPassword}\n` : '',
  };
}

/** The marker the elevation probe prints for the method it picked. */
const ELEVATION_MARKER = 'BOSUN_ELEVATION=';

/** One command that tests each method in order and prints the id of the first usable one (or `none`). */
export function elevationProbeCommand(methods: readonly ElevationMethod[], adminPassword = ''): RootCommand {
  // The admin password reaches the probe on stdin only (never in the command text): a method whose `stdin` is
  // "password" has its check fed that line, so "sudo is installed" and "sudo works for this admin" are told apart.
  const lines = ['IFS= read -r BOSUN_PW'];
  for (const m of methods) {
    const run = m.stdin === 'password' ? `printf '%s\\n' "$BOSUN_PW" | ( ${m.check} )` : `( ${m.check} ) </dev/null`;
    lines.push(`if ${run} >/dev/null 2>&1; then echo ${ELEVATION_MARKER}${m.id}; exit 0; fi`);
  }
  lines.push(`echo ${ELEVATION_MARKER}none`);
  return { command: shRun(lines.join('\n')), stdin: `${adminPassword}\n` };
}

/** The method the probe picked, or null when none of them works for this admin. */
export function parseElevationProbe(stdout: string, methods: readonly ElevationMethod[]): ElevationMethod | null {
  const found = stdout.match(/BOSUN_ELEVATION=([A-Za-z0-9_-]+)/);
  if (!found) return null;
  return methods.find(m => m.id === found[1]) || null;
}
