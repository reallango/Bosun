/**
 * The Linux half of provisioning, moved from api/servers/provision/route.ts and provision/keys/route.ts
 * essentially verbatim. The route keeps the generic order, retries and messages; this module owns the
 * commands and scripts.
 */
import { sshExec, stripSudo, shq, asRootCommand, type SshAuth } from '@/lib/ssh/admin-exec';
import { sudoersScript, unlockScript } from '@/lib/ssh/provision-scripts';
import { linuxPruneScript, linuxRemoveScript } from '@/lib/ssh/key-cleanup';
import {
  SHELL_VERIFY_COMMAND, parseShellVerification, shellAccountScript,
} from '@/lib/ssh/shell-account';
import type { SetupResult, RunResult, KeyCommand, ShellAccountCommand } from './provision-types';

const WARNING = 'Warning: ';
const SETUP_STEP_TIMEOUT_MS = 120000;

/** Add the Bosun public key to the service account's authorized_keys (idempotent). */
function installKeyScript(serviceAccount: string, publicKey: string): string {
  return `d=/home/${serviceAccount}/.ssh; ak="$d/authorized_keys"; KEY=${shq(publicKey)}; `
    + `mkdir -p "$d" && touch "$ak" && { grep -qxF -- "$KEY" "$ak" || echo "$KEY" >> "$ak"; } `
    + `&& chmod 700 "$d" && chmod 600 "$ak" && chown -R ${serviceAccount}:${serviceAccount} "$d"`;
}

/** Add the service account to the docker group; exit 3 when Docker is not installed (no such group). */
function dockerGroupScript(serviceAccount: string): string {
  return `getent group docker >/dev/null 2>&1 || exit 3; usermod -aG docker ${serviceAccount}`;
}

/**
 * Create/verify the service account on a Linux host, grant it passwordless sudo
 * + docker, and install the Bosun public key.
 */
export async function setupServiceAccount(
  sshConfig: SshAuth,
  serviceAccount: string,
  adminPassword: string,
  publicKey: string,
): Promise<SetupResult> {
  const steps: string[] = [];
  const isRoot = sshConfig.username === 'root';
  const escapedPassword = adminPassword.replace(/'/g, "'\\''");
  const asRoot = (script: string) => asRootCommand(sshConfig, adminPassword, script);

  // The admin group is `sudo` on Debian/Ubuntu and `wheel` on RHEL-family hosts.
  // If neither exists the sudoers rule below still grants access.
  const groupCheck = await sshExec(sshConfig, 'getent group sudo >/dev/null 2>&1 && echo sudo || { getent group wheel >/dev/null 2>&1 && echo wheel; }', { timeoutMs: SETUP_STEP_TIMEOUT_MS });
  const adminGroup = /^(sudo|wheel)$/.test(groupCheck.stdout.trim()) ? groupCheck.stdout.trim() : '';
  const groupFlag = adminGroup ? `-G ${adminGroup} ` : '';

  const userCheck = await sshExec(sshConfig, `id ${serviceAccount} 2>/dev/null && echo EXISTS || echo MISSING`, { timeoutMs: SETUP_STEP_TIMEOUT_MS });
  if (!userCheck.stdout.includes('EXISTS')) {
    const createCmd = isRoot
      ? `useradd -m -s /bin/bash ${groupFlag}${serviceAccount}`
      : `echo '${escapedPassword}' | sudo -S useradd -m -s /bin/bash ${groupFlag}${serviceAccount}`;
    const createResult = await sshExec(sshConfig, createCmd, { timeoutMs: SETUP_STEP_TIMEOUT_MS });
    if (createResult.exitCode !== 0 && !createResult.stderr.includes('already exists')) {
      return { error: { message: `Failed to create account: ${stripSudo(createResult.stderr)}`, code: 'ACCOUNT_CREATE_FAILED' } };
    }
    steps.push(`Created service account: ${serviceAccount}`);
  } else {
    steps.push(`Service account exists: ${serviceAccount}`);
  }
  // A new (or earlier, locked) account without a password: key login must work on hosts without PAM too.
  const unlock = await sshExec(sshConfig, asRoot(unlockScript(serviceAccount)), { timeoutMs: SETUP_STEP_TIMEOUT_MS });
  if (unlock.exitCode !== 0) steps.push(`${WARNING}Could not unlock the service account for key login (${stripSudo(unlock.stderr) || `exit ${unlock.exitCode}`})`);

  // Only join the docker group if Docker is installed (the group exists). Without
  // it this is a warning, not an error: run Provision again once Docker is installed.
  const dockerResult = await sshExec(sshConfig, asRoot(dockerGroupScript(serviceAccount)), { timeoutMs: SETUP_STEP_TIMEOUT_MS });
  if (dockerResult.exitCode === 0) {
    steps.push('Added service account to docker group');
  } else if (dockerResult.exitCode === 3) {
    steps.push(`${WARNING}Docker is not set up on this host (no docker group), so the service account was not added to it. Docker widgets will not work until Docker is installed; run Provision again afterwards.`);
  } else {
    steps.push(`${WARNING}Could not add the service account to the docker group (${stripSudo(dockerResult.stderr) || `exit ${dockerResult.exitCode}`}). Docker widgets may not work.`);
  }

  // Not fatal: an unusual host (no visudo, no /etc/sudoers.d) can still be used,
  // but actions that need root will ask for sudo to be configured by hand.
  const sudoersResult = await sshExec(sshConfig, asRoot(sudoersScript(serviceAccount)), { timeoutMs: SETUP_STEP_TIMEOUT_MS });
  steps.push(sudoersResult.exitCode === 0
    ? 'Enabled passwordless sudo for the service account (checked with sudo -n)'
    : sudoersResult.exitCode === 4
      ? `${WARNING}Installed the sudo rule, but sudo -n still asks the service account for a password (another rule in /etc/sudoers or /etc/sudoers.d wins); restart, shut down and OS updates need it`
      : `${WARNING}Could not enable passwordless sudo (${stripSudo(sudoersResult.stderr) || `exit ${sudoersResult.exitCode}`}); restart, shut down and OS updates need it`);

  const installResult = await sshExec(sshConfig, asRoot(installKeyScript(serviceAccount, publicKey)), { timeoutMs: SETUP_STEP_TIMEOUT_MS });
  if (installResult.exitCode !== 0) {
    return { error: { message: `Failed to install key: ${stripSudo(installResult.stderr)}`, code: 'KEY_INSTALL_FAILED' } };
  }
  steps.push('Public key installed');

  return { steps };
}

export const connectTestCommand = 'echo "connected"';
export const keysConnectTestCommand = 'echo connected';
export const keyTestCommand = 'true';

export function shellAccountCommand(args: {
  sshConfig: SshAuth; adminPassword: string; account: string; privilegedAccount: string; publicKey: string; replaceKeys: boolean;
}): ShellAccountCommand {
  return asRootCommand(args.sshConfig, args.adminPassword, shellAccountScript({
    account: args.account, privilegedAccount: args.privilegedAccount, publicKey: args.publicKey, replaceKeys: args.replaceKeys,
  }));
}

export const shellAccountCatchDropped = false;
export const shellVerifyAttempts = 6;
export const shellVerifyDelayMs = 1500;
export const shellVerifyCommand = SHELL_VERIFY_COMMAND;
export const parseShellVerify = parseShellVerification;

export function shellAccountCreated(run: RunResult): boolean {
  return run.exitCode === 0 && run.stdout.includes('BOSUN_SHELL_OK');
}

export function shellAccountFailure(run: RunResult): string {
  return stripSudo(run.stderr) || `exit ${run.exitCode}`;
}

export function shellAccountDiagnostics(_run: RunResult, _account: string, _steps: string[]): void {
  // Linux prints no extra diagnostics; the generic steps are enough.
}

export function shellAccountSuccessMessage(account: string): string {
  return `Created the non-admin shell account ${account}: no sudo, no Docker group, no password, key-only (verified by logging in as it)`;
}

export function sshdRestrictionStep(run: RunResult, account: string): string {
  return run.stdout.includes('BOSUN_SSHD_RESTRICTED')
    ? `Blocked port, agent, X11 and tunnel forwarding for ${account} in sshd`
    : `${WARNING}sshd was not restricted for ${account} (${run.stdout.includes('BOSUN_SSHD_NOINCLUDE') ? 'sshd_config does not include sshd_config.d' : 'the new sshd configuration did not validate, so it was left unchanged'}); the account still has no admin rights.`;
}

export function pruneKeysCommand(args: {
  sshConfig: SshAuth; adminPassword: string; account: string; label: string; publicKey: string;
}): KeyCommand {
  return asRootCommand(args.sshConfig, args.adminPassword, linuxPruneScript({ account: args.account, label: args.label, publicKey: args.publicKey }));
}

export function removeKeysCommand(args: {
  sshConfig: SshAuth; adminPassword: string; account: string; publicKey: string; bodies: string[]; requireKeep?: boolean;
}): KeyCommand {
  return asRootCommand(args.sshConfig, args.adminPassword, linuxRemoveScript({
    account: args.account, publicKey: args.publicKey, bodies: args.bodies, requireKeep: args.requireKeep,
  }));
}

/** The key-prune/remove scripts are run through sudo; the caller reports `stripSudo` on failure. */
export const keyCommandUsesSudo = true;
