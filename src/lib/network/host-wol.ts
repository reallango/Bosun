/**
 * Wake-on-LAN via a managed "local server".
 *
 * A magic packet only reaches a powered-off host when it is sent from the same
 * L2 segment. The Bosun container is usually NAT'd away from the target, but a
 * managed server (typically the Docker host) sits on the right subnet, so Bosun
 * runs the `wakeonlan` utility there over SSH instead of emitting the packet
 * itself.
 *
 * The utility is optional: callers run the wake command first and only fall
 * back to probing for an installed binary when it fails, so the common path
 * costs a single SSH command.
 */
import { CommandResult } from '@/lib/ssh/connection-pool';
import type { OsWol } from '@/lib/os/adapter';

export type WolRun = (command: string) => Promise<CommandResult>;
export type WolRunPS = (script: string) => Promise<CommandResult>;

const WOL_BIN = 'wakeonlan';

export interface WolInstallPlan {
  /** Whether Bosun can install the utility itself on this platform. */
  supported: boolean;
  /** Command to run (via sudo -n) to install the utility; null when unsupported. */
  command: string | null;
  /** Human note when installation is not automatable. */
  note?: string;
}

export interface HostWakeOutcome {
  ok: boolean;
  /** The utility is missing on the host; the caller should offer to install it. */
  needsInstall: boolean;
  broadcast: string;
  port: number;
  stdout: string;
  stderr: string;
  error?: string;
}

function wakeArgs(mac: string, broadcast: string, port: number, hostFlag = '-i'): string {
  // wakeonlan sends to the default port 9 unless -p overrides it.
  return port === 9 ? `${hostFlag} ${broadcast} ${mac}` : `${hostFlag} ${broadcast} -p ${port} ${mac}`;
}

/**
 * True when the tool rejected the send flag itself. wakeonlan 4.0.0 renamed `-i` to `-o`/`--host` and argparse
 * refuses the old flag with "unrecognized arguments: -i" before it sends anything, so only that failure earns a retry.
 */
function rejectedSendFlag(result: CommandResult): boolean {
  const text = `${result.stderr}\n${result.stdout}`;
  return text.split(/\r?\n/).some(line => line.includes('unrecognized arguments:') && /(?:^|\s)-i(?=\s|$)/.test(line));
}

function failureDetail(result: CommandResult): string {
  return (result.stderr || result.stdout).trim() || `wakeonlan exited with code ${result.exitCode}`;
}

/** Does the package's check command report INSTALLED? */
export async function isWolInstalled(run: WolRun, checkCommand: string): Promise<boolean> {
  const r = await run(checkCommand);
  return r.stdout.includes('INSTALLED');
}

/**
 * The install plan for an os_type, selected from the package's `wol.installPlans` data.
 * `osTypes` are substrings of the lowercased os_type; the single `default` plan is the fallback.
 */
export function selectWolInstallPlan(wol: OsWol, osType: string | null): WolInstallPlan {
  const type = (osType || '').toLowerCase();
  const plan = wol.installPlans.find(entry => {
    if (entry.match.default) return true;
    return (entry.match.osTypes || []).some(value => type.includes(value.toLowerCase()));
  });
  if (!plan) return { supported: false, command: null };
  return {
    supported: plan.canInstall,
    command: plan.canInstall ? plan.command : null,
    ...(plan.note ? { note: plan.note } : {}),
  };
}

/**
 * Run the wake command on a host. On failure, probe for the utility so the
 * caller can distinguish "not installed" from "installed but the send failed".
 * `wakeRun` sends only the wake command, for a platform that needs its exit code
 * reported; the check command always runs through `run`, since it is judged by
 * its output.
 */
export async function wakeViaHost(
  run: WolRun,
  mac: string,
  broadcast: string,
  port: number,
  checkCommand: string,
  wakeRun: WolRun = run,
): Promise<HostWakeOutcome> {
  const first = await wakeRun(`${WOL_BIN} ${wakeArgs(mac, broadcast, port)}`);
  // Version 4 of the tool takes -o; nothing was sent when it refused -i, so one retry cannot send twice.
  const result = first.exitCode !== 0 && rejectedSendFlag(first)
    ? await wakeRun(`${WOL_BIN} ${wakeArgs(mac, broadcast, port, '-o')}`)
    : first;
  if (result.exitCode === 0) {
    return { ok: true, needsInstall: false, broadcast, port, stdout: result.stdout, stderr: result.stderr };
  }
  const installed = await isWolInstalled(run, checkCommand);
  return {
    ok: false,
    needsInstall: !installed,
    broadcast,
    port,
    stdout: result.stdout,
    stderr: result.stderr,
    error: failureDetail(result),
  };
}

