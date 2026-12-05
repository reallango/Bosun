/**
 * The Windows half of provisioning, moved from api/servers/provision/route.ts and provision/keys/route.ts
 * essentially verbatim. The route keeps the generic order, retries and messages; this module owns the
 * commands and scripts.
 */
import { sshExec, type SshAuth } from '@/lib/ssh/admin-exec';
import { execScript } from '@/lib/collect/windows';
import { pruneWindowsKeysScript } from '@/lib/ssh/windows-keys';
import { windowsRemoveScript } from '@/lib/ssh/key-cleanup';
import {
  windowsShellAccountScript, WINDOWS_SHELL_VERIFY_COMMAND, parseWindowsShellVerification,
} from '@/lib/ssh/windows-shell-account';
import type { SetupResult, RunResult, KeyCommand, ShellAccountCommand } from './provision-types';

const WARNING = 'Warning: ';
const SETUP_STEP_TIMEOUT_MS = 120000;

/** Quote a value for embedding inside a PowerShell single-quoted string. */
function psQuote(value: string): string {
  return `'${value.replace(/'/g, "''")}'`;
}

/**
 * Create/verify the service account on a Windows host over OpenSSH, add it to
 * the local Administrators group, hide it from the login screen, and install
 * the Bosun public key in the administrators' authorized keys file.
 *
 * The whole operation is a single PowerShell script; chaining native commands
 * with `&&` (as the Linux path does) is invalid in PowerShell.
 */
export async function setupServiceAccount(
  sshConfig: SshAuth,
  serviceAccount: string,
  adminPassword: string,
  publicKey: string,
): Promise<SetupResult> {
  const steps: string[] = [];
  const acct = psQuote(serviceAccount);

  const accountScript = `
$ErrorActionPreference = 'Stop'
$acct = ${acct}
$user = Get-LocalUser -Name $acct -ErrorAction SilentlyContinue
if (-not $user) {
  $sec = ConvertTo-SecureString ${psQuote(adminPassword)} -AsPlainText -Force
  New-LocalUser -Name $acct -Password $sec -PasswordNeverExpires -AccountNeverExpires -Description 'Bosun service account' | Out-Null
  Write-Output 'CREATED'
} else {
  Write-Output 'EXISTS'
}
$admins = Get-LocalGroup -SID 'S-1-5-32-544'
$isMember = Get-LocalGroupMember -Group $admins | Where-Object { $_.Name -eq $acct -or $_.Name -like ('*\\' + $acct) }
if (-not $isMember) { Add-LocalGroupMember -Group $admins -Member $acct }
# Hide the account from the local login screen (Winlogon SpecialAccounts)
$winlogon = 'HKLM:\\SOFTWARE\\Microsoft\\Windows NT\\CurrentVersion\\Winlogon\\SpecialAccounts\\UserList'
New-Item -Path $winlogon -Force | Out-Null
New-ItemProperty -Path $winlogon -Name $acct -Value 0 -PropertyType DWord -Force | Out-Null
Write-Output 'READY'
`.trim();

  const accountResult = await sshExec(sshConfig, execScript(accountScript), { timeoutMs: SETUP_STEP_TIMEOUT_MS });
  if (accountResult.exitCode !== 0 || !accountResult.stdout.includes('READY')) {
    return { error: { message: `Failed to create account: ${accountResult.stderr.trim() || accountResult.stdout.trim()}`, code: 'ACCOUNT_CREATE_FAILED' } };
  }
  steps.push(accountResult.stdout.includes('CREATED')
    ? `Created service account: ${serviceAccount}`
    : `Service account exists: ${serviceAccount}`);
  steps.push('Added service account to Administrators and hid it from the login screen');

  const keyScript = `
$ErrorActionPreference = 'Stop'
$dir = Join-Path $env:ProgramData 'ssh'
New-Item -ItemType Directory -Force -Path $dir | Out-Null
$ak = Join-Path $dir 'administrators_authorized_keys'
$key = ${psQuote(publicKey)}
$existing = if (Test-Path $ak) { Get-Content $ak -Raw } else { '' }
if (-not $existing.Contains($key)) { Add-Content -Path $ak -Value $key }
# sshd requires this file to be owned by and readable only by SYSTEM/Administrators
$acl = Get-Acl $ak
$acl.SetAccessRuleProtection($true, $false)
foreach ($rule in @($acl.Access)) { $acl.RemoveAccessRule($rule) | Out-Null }
$adminsSid = New-Object System.Security.Principal.SecurityIdentifier('S-1-5-32-544')
$systemSid = New-Object System.Security.Principal.SecurityIdentifier('S-1-5-18')
$acl.SetOwner($adminsSid)
$acl.AddAccessRule((New-Object System.Security.AccessControl.FileSystemAccessRule($adminsSid, 'FullControl', 'Allow')))
$acl.AddAccessRule((New-Object System.Security.AccessControl.FileSystemAccessRule($systemSid, 'FullControl', 'Allow')))
Set-Acl -Path $ak -AclObject $acl
Write-Output 'OK'
`.trim();

  const keyResult = await sshExec(sshConfig, execScript(keyScript), { timeoutMs: SETUP_STEP_TIMEOUT_MS });
  if (keyResult.exitCode !== 0 || !keyResult.stdout.includes('OK')) {
    return { error: { message: `Failed to install key: ${keyResult.stderr.trim() || keyResult.stdout.trim()}`, code: 'KEY_INSTALL_FAILED' } };
  }
  steps.push('Public key installed');

  // The terminal's "log in as yourself" flow uses a nested `ssh -t <user>@localhost`
  // (runas cannot attach a console over an SSH PTY). That needs sshd to accept
  // password auth, so ensure PasswordAuthentication yes and reload sshd.
  // Idempotent. Done last: Restart-Service sshd briefly drops this connection.
  const passwordAuthScript = `
$cfg = Join-Path $env:ProgramData 'ssh\\sshd_config'
$lines = if (Test-Path $cfg) { Get-Content $cfg } else { @() }
$found = $false
$out = foreach ($l in $lines) {
  if ($l -match '^\\s*#?\\s*PasswordAuthentication\\s') { $found = $true; 'PasswordAuthentication yes' }
  else { $l }
}
if (-not $found) { $out += 'PasswordAuthentication yes' }
Set-Content -Path $cfg -Value $out
Write-Output 'OK'
Restart-Service sshd -ErrorAction SilentlyContinue
`.trim();
  const passwordAuthResult = await sshExec(sshConfig, execScript(passwordAuthScript), { timeoutMs: SETUP_STEP_TIMEOUT_MS });
  if (passwordAuthResult.stdout.includes('OK')) {
    steps.push('Enabled password authentication for sshd');
  } else {
    steps.push(`sshd password authentication not enabled: ${passwordAuthResult.stderr.trim() || 'config unavailable'}`);
  }

  return { steps };
}

export const connectTestCommand = execScript('Write-Output connected');
export const keysConnectTestCommand = execScript('Write-Output connected');
export const keyTestCommand = execScript('Write-Output connected');

export function shellAccountCommand(args: {
  sshConfig: SshAuth; account: string; publicKey: string; replaceKeys: boolean;
}): ShellAccountCommand {
  return { ...execScript(windowsShellAccountScript({ account: args.account, publicKey: args.publicKey, replaceKeys: args.replaceKeys })), catchDropped: true };
}

export const shellAccountCatchDropped = true;
export const shellVerifyAttempts = 10;
export const shellVerifyDelayMs = 2500;
export const shellVerifyCommand = execScript(WINDOWS_SHELL_VERIFY_COMMAND);
export const parseShellVerify = parseWindowsShellVerification;

export function shellAccountCreated(run: RunResult): boolean {
  return run.stdout.includes('BOSUN_SHELL_OK');
}

export function shellAccountFailure(run: RunResult): string {
  return run.stderr.trim() || run.stdout.trim() || `exit ${run.exitCode}`;
}

export function shellAccountDiagnostics(run: RunResult, account: string, steps: string[]): void {
  const keyFile = run.stdout.match(/BOSUN_KEYFILE (.+)/)?.[1]?.trim();
  const fallback = run.stdout.match(/BOSUN_PROFILE_FALLBACK (.+)/)?.[1]?.trim();
  const allowExcludes = run.stdout.match(/BOSUN_ALLOW_EXCLUDES (.+)/)?.[1]?.trim();
  if (keyFile) steps.push(`Shell account key installed in ${keyFile}`);
  if (/BOSUN_SSH_GROUP added/.test(run.stdout)) {
    steps.push(`Added ${account} to the OpenSSH Users group (Windows Server 2025 only lets members of administrators and OpenSSH Users log in over SSH)`);
  }
  if (fallback) {
    steps.push(`${WARNING}Windows had no registered profile for ${account}, so its key was written to ${fallback}; if the login below fails, run Provision again after the account has logged on once.`);
  }
  if (allowExcludes) {
    steps.push(`${WARNING}sshd only lets certain groups or users log in (${allowExcludes.slice(0, 160)}) and ${account} is not covered by it, so logins as it will be refused until an administrator adds it there. Bosun does not edit that line.`);
  }
}

export function shellAccountSuccessMessage(account: string): string {
  return `Created the non-admin shell account ${account}: standard user, not an administrator, random password nobody knows, key-only (verified by logging in as it)`;
}

export function sshdRestrictionStep(run: RunResult, account: string): string {
  return run.stdout.includes('BOSUN_SSHD_RESTRICTED')
    ? `Blocked port, agent, X11 and tunnel forwarding for ${account} in sshd`
    : `${WARNING}sshd was not restricted for ${account} (the sshd_config change did not validate or could not be checked, so it was left unchanged); the account still has no admin rights.`;
}

export function pruneKeysCommand(args: { account: string; label: string; publicKey: string }): KeyCommand {
  return execScript(pruneWindowsKeysScript({ account: args.account, label: args.label, publicKey: args.publicKey }));
}

export function removeKeysCommand(args: { publicKey: string; bodies: string[] }): KeyCommand {
  return execScript(windowsRemoveScript({ publicKey: args.publicKey, bodies: args.bodies }));
}

/** The key-prune/remove scripts are PowerShell, not sudo; the caller reports stderr directly. */
export const keyCommandUsesSudo = false;
