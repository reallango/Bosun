// src/app/api/servers/provision/route.ts
import { getMasterKey } from '@/lib/secrets';
import { NextRequest, NextResponse } from 'next/server';
import { requireAuth, requireRole } from '@/lib/auth/middleware';
import { rqlite } from '@/lib/db/rqlite-client';
import { encrypt } from '@/lib/crypto/keys';
import { generateSSHKeyPair } from '@/lib/ssh/keygen';
import { execScript } from '@/lib/collect/windows';
import { pruneWindowsKeysScript } from '@/lib/ssh/windows-keys';
import { linuxPruneScript, linuxRemoveScript, windowsRemoveScript, keyBody, parseCandidates, type KeyCandidate } from '@/lib/ssh/key-cleanup';
import { windowsShellAccountScript, WINDOWS_SHELL_VERIFY_COMMAND, parseWindowsShellVerification } from '@/lib/ssh/windows-shell-account';
import {
    DEFAULT_SHELL_ACCOUNT, SHELL_ACCOUNT_RE, SHELL_VERIFY_COMMAND, parseShellVerification, shellAccountScript,
} from '@/lib/ssh/shell-account';
import { sshExec, sshExecWithKey, pinnedHostKey, stripSudo, shq, asRootCommand, type SshAuth } from '@/lib/ssh/admin-exec';
import { DEFAULT_SERVICE_ACCOUNT, SERVICE_ACCOUNT_RE } from '@/lib/ssh/service-account';
import crypto from 'crypto';
import { sudoersScript, unlockScript } from '@/lib/ssh/provision-scripts';

/** Setup steps that start with this are shown as warnings, not successes. */
const WARNING = 'Warning: ';

/**
 * Every remote step ends, whatever the host does: exec() closes the channel at the timeout and
 * settles even when the server never confirms the close (see collect/ssh.js), so the request
 * always answers instead of hanging mid-provisioning.
 */
const SETUP_STEP_TIMEOUT_MS = 120000;
const KEY_TEST_TIMEOUT_MS = 30000;
const CLEANUP_STEP_TIMEOUT_MS = 60000;

interface SetupResult {
    steps?: string[];
    error?: { message: string; code: string };
}


/** Quote a value for embedding inside a PowerShell single-quoted string. */
function psQuote(value: string): string {
    return `'${value.replace(/'/g, "''")}'`;
}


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
async function setupLinux(
    sshConfig: SshAuth,
    serviceAccount: string,
    adminPassword: string,
    publicKey: string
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

/**
 * Create/verify the service account on a Windows host over OpenSSH, add it to
 * the local Administrators group, hide it from the login screen, and install
 * the Bosun public key in the administrators' authorized keys file.
 *
 * The whole operation is a single PowerShell script; chaining native commands
 * with `&&` (as the Linux path does) is invalid in PowerShell.
 */
async function setupWindows(
    sshConfig: SshAuth,
    serviceAccount: string,
    adminPassword: string,
    publicKey: string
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

/**
 * Create (or repair) the non-admin shell account, log in as it with its new key, and only
 * enable it when it provably has no admin rights. Returns the account and the id of its
 * stored key, or null (with a warning in `steps`) when it was not enabled.
 */
async function setupShellAccount(args: {
    sshConfig: SshAuth; adminPassword: string; hostname: string; port: number;
    privilegedAccount: string; shellAccount: string; replaceKeys: boolean; windows: boolean; steps: string[];
}): Promise<{ user: string; keyId: string } | null> {
    const { sshConfig, adminPassword, hostname, port, privilegedAccount, shellAccount, replaceKeys, windows, steps } = args;
    const keyName = `${hostname}-${shellAccount}`;
    const pair = generateSSHKeyPair(keyName, 'ed25519');

    let run: { stdout: string; stderr: string; exitCode: number };
    if (windows) {
        // The script restarts sshd as its last line, which can cut this connection: the marker it
        // printed before that is what counts, and the login check below is the real proof.
        try {
            run = await sshExec(sshConfig, execScript(windowsShellAccountScript({ account: shellAccount, publicKey: pair.publicKey, replaceKeys })), { timeoutMs: SETUP_STEP_TIMEOUT_MS });
        } catch (err) {
            run = { stdout: '', stderr: String(err), exitCode: -1 };
        }
    } else {
        run = await sshExec(sshConfig, asRootCommand(sshConfig, adminPassword, shellAccountScript({
            account: shellAccount, privilegedAccount, publicKey: pair.publicKey, replaceKeys,
        })), { timeoutMs: SETUP_STEP_TIMEOUT_MS });
    }
    const created = windows ? run.stdout.includes('BOSUN_SHELL_OK') : run.exitCode === 0 && run.stdout.includes('BOSUN_SHELL_OK');
    if (!created) {
        const why = (windows ? run.stderr.trim() || run.stdout.trim() : stripSudo(run.stderr)) || `exit ${run.exitCode}`;
        steps.push(`${WARNING}Could not create the non-admin shell account ${shellAccount} (${why.slice(0, 240)}); API terminals and shell commands are not enabled for this host.`);
        return null;
    }

    // What the host reported about the account: where the key went, and whether sshd will even consider a
    // login. Windows Server 2025 ships "AllowGroups administrators \"openssh users\"", so a standard user
    // has to be in the built-in OpenSSH Users group or sshd refuses it before it reads any key.
    if (windows) {
        const keyFile = run.stdout.match(/BOSUN_KEYFILE (.+)/)?.[1]?.trim();
        const fallback = run.stdout.match(/BOSUN_PROFILE_FALLBACK (.+)/)?.[1]?.trim();
        const allowExcludes = run.stdout.match(/BOSUN_ALLOW_EXCLUDES (.+)/)?.[1]?.trim();
        if (keyFile) steps.push(`Shell account key installed in ${keyFile}`);
        if (/BOSUN_SSH_GROUP added/.test(run.stdout)) {
            steps.push(`Added ${shellAccount} to the OpenSSH Users group (Windows Server 2025 only lets members of administrators and OpenSSH Users log in over SSH)`);
        }
        if (fallback) {
            steps.push(`${WARNING}Windows had no registered profile for ${shellAccount}, so its key was written to ${fallback}; if the login below fails, run Provision again after the account has logged on once.`);
        }
        if (allowExcludes) {
            steps.push(`${WARNING}sshd only lets certain groups or users log in (${allowExcludes.slice(0, 160)}) and ${shellAccount} is not covered by it, so logins as it will be refused until an administrator adds it there. Bosun does not edit that line.`);
        }
    }

    // Log in as the new account with its new key, and prove it is not an administrator.
    // sshd may still be reloading its configuration (Windows restarts it), so give the first logins a few tries.
    let verification;
    let lastError: unknown = null;
    const attempts = windows ? 10 : 6;
    for (let attempt = 0; attempt < attempts && !verification; attempt++) {
        if (attempt > 0) await new Promise(r => setTimeout(r, windows ? 2500 : 1500));
        try {
            const check = await sshExecWithKey(
                { host: hostname, port, username: shellAccount, privateKey: pair.privateKey },
                windows ? execScript(WINDOWS_SHELL_VERIFY_COMMAND) : SHELL_VERIFY_COMMAND,
                sshConfig,
                { timeoutMs: KEY_TEST_TIMEOUT_MS },
            );
            verification = windows ? parseWindowsShellVerification(check.stdout, shellAccount) : parseShellVerification(check.stdout, shellAccount);
        } catch (err) {
            lastError = err;
        }
    }
    if (!verification) {
        steps.push(`${WARNING}Created ${shellAccount} but could not log in as it (${String(lastError).slice(0, 160)}); API terminals and shell commands are not enabled for this host.`);
        return null;
    }
    if (!verification.ok) {
        steps.push(`${WARNING}The shell account ${shellAccount} was NOT enabled because ${verification.problems.join('; ')}. Remove that access from the account (or pick another name) and run Provision again.`);
        return null;
    }

    const keyId = crypto.randomUUID();
    await rqlite.execute(
        'INSERT INTO ssh_keys (id, name, fingerprint, public_key, private_key_enc, key_type, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)',
        [keyId, keyName, pair.fingerprint, pair.publicKey, encrypt(pair.privateKey, getMasterKey()), 'ed25519', new Date().toISOString()]
    );
    steps.push(windows
        ? `Created the non-admin shell account ${shellAccount}: standard user, not an administrator, random password nobody knows, key-only (verified by logging in as it)`
        : `Created the non-admin shell account ${shellAccount}: no sudo, no Docker group, no password, key-only (verified by logging in as it)`);
    if (run.stdout.includes('BOSUN_SSHD_RESTRICTED')) steps.push(`Blocked port, agent, X11 and tunnel forwarding for ${shellAccount} in sshd`);
    else if (windows) steps.push(`${WARNING}sshd was not restricted for ${shellAccount} (the sshd_config change did not validate or could not be checked, so it was left unchanged); the account still has no admin rights.`);
    else steps.push(`${WARNING}sshd was not restricted for ${shellAccount} (${run.stdout.includes('BOSUN_SSHD_NOINCLUDE') ? 'sshd_config does not include sshd_config.d' : 'the new sshd configuration did not validate, so it was left unchanged'}); the account still has no admin rights.`);
    return { user: shellAccount, keyId };
}

export async function POST(request: NextRequest) {
    // Require admin role
    const auth = await requireAuth(request);
    if (auth instanceof NextResponse) return auth;
    const roleCheck = requireRole(auth as any, 'admin');
    if (roleCheck) return roleCheck;

    try {
        const body = await request.json();
        let {
            hostname,
            port = 22,
            platform = 'linux',
            service_account = DEFAULT_SERVICE_ACCOUNT,
            shell_account = DEFAULT_SHELL_ACCOUNT,
        } = body;
        const { admin_username, admin_password, replace_keys = true, create_shell_account = true } = body;

        // Re-provisioning a server that is already added: its address, platform and accounts come from
        // its record (only the administrator login and the options come from the request), and that
        // record is updated in place.
        const targetServerId: string | null = typeof body.server_id === 'string' && body.server_id ? body.server_id : null;
        // The service account Bosun created for this server before (its key is labeled <host>-<account>), when the
        // name is being changed this is where the old key has to be retired from.
        let previousAccount: string | null = null;
        if (targetServerId) {
            const rec = await rqlite.query('SELECT s.hostname, s.ssh_port, s.platform, s.ssh_user, s.shell_user, k.name FROM servers s LEFT JOIN ssh_keys k ON k.id = s.ssh_key_id WHERE s.id = ?', [targetServerId]);
            const row = rec.values?.[0] as (string | number | null)[] | undefined;
            if (!row) return NextResponse.json({ error: { message: 'Server not found', code: 'NOT_FOUND' } }, { status: 404 });
            hostname = String(row[0]);
            port = Number(row[1]) || 22;
            platform = row[2] === 'windows' ? 'windows' : 'linux';
            // Reuse the service account only if Bosun created it (its key is labeled <host>-<account>). A server added
            // with someone's own key and login keeps that login untouched: it gets a proper bosun-svc account instead.
            // An explicit name in the request (changing the account's name) wins over the record's.
            const provisioned = !!(row[3] && row[5] === `${row[0]}-${row[3]}`);
            if (provisioned) previousAccount = String(row[3]);
            if (provisioned && body.service_account === undefined) service_account = String(row[3]);
            if (body.shell_account === undefined) shell_account = row[4] ? String(row[4]) : DEFAULT_SHELL_ACCOUNT;
        }

        if (!hostname || !admin_username || !admin_password) {
            return NextResponse.json({
                error: { message: 'hostname, admin_username, and admin_password required', code: 'VALIDATION_ERROR' },
            }, { status: 400 });
        }

        if (!SERVICE_ACCOUNT_RE.test(service_account)) {
            return NextResponse.json({
                error: { message: 'service_account must be 1-20 characters (letters, digits, dot, dash, underscore)', code: 'VALIDATION_ERROR' },
            }, { status: 400 });
        }

        if (create_shell_account !== false && (typeof shell_account !== 'string' || !SHELL_ACCOUNT_RE.test(shell_account) || shell_account === service_account)) {
            return NextResponse.json({
                error: { message: 'shell_account must be a lowercase unix account name (1-20 characters: letters, digits, dash, underscore) different from the service account', code: 'VALIDATION_ERROR' },
            }, { status: 400 });
        }

        const isWindowsHost = platform === 'windows';
        // A host Bosun already knows is held to its pinned host key; a new one is pinned by the first
        // connection below and every later connection in this request must match it.
        const sshConfig: SshAuth = {
            host: hostname, port, username: admin_username, password: admin_password,
            hostKey: await pinnedHostKey({ serverId: targetServerId, host: hostname, port }),
        };

        // Step 1: Test admin connection
        try {
            await sshExec(sshConfig, isWindowsHost ? execScript('Write-Output connected') : 'echo "connected"');
        } catch (err) {
            return NextResponse.json({
                error: { message: `Cannot connect: ${String(err)}`, code: 'SSH_CONNECT_FAILED' },
            }, { status: 400 });
        }

        // The Bosun key(s) this server uses now, read before anything changes. After the new key is proven
        // they are removed from the host by their exact key (not by label), so re-provisioning really
        // retires the old keys even if they were labeled differently.
        const previous = await rqlite.query(
            'SELECT k.public_key FROM servers s JOIN ssh_keys k ON k.id = s.ssh_key_id '
            + (targetServerId ? 'WHERE s.id = ?' : 'WHERE LOWER(s.hostname) = LOWER(?) AND COALESCE(s.ssh_port, 22) = ?'),
            targetServerId ? [targetServerId] : [hostname, Number(port) || 22]
        );
        const previousServiceKeys: string[] = (previous.values || []).map(v => String(v[0])).filter(Boolean);

        // Step 2: Generate and store the SSH key pair
        const keyName = `${hostname}-${service_account}`;
        const { privateKey, publicKey, fingerprint } = generateSSHKeyPair(keyName, 'ed25519');
        const encryptedPrivateKey = encrypt(privateKey, getMasterKey());

        const keyId = crypto.randomUUID();
        const now = new Date().toISOString();
        await rqlite.execute(
            'INSERT INTO ssh_keys (id, name, fingerprint, public_key, private_key_enc, key_type, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)',
            [keyId, keyName, fingerprint, publicKey, encryptedPrivateKey, 'ed25519', now]
        );

        // Step 3: Create the service account and install the key on the host
        const setup = isWindowsHost
            ? await setupWindows(sshConfig, service_account, admin_password, publicKey)
            : await setupLinux(sshConfig, service_account, admin_password, publicKey);
        if (setup.error) {
            // The host keeps the old key (nothing was removed) and the record is untouched; the key row
            // this run added is unused, so drop it.
            await rqlite.execute(
                'DELETE FROM ssh_keys WHERE id = ? AND NOT EXISTS (SELECT 1 FROM servers WHERE ssh_key_id = ? OR shell_key_id = ?)',
                [keyId, keyId, keyId]
            ).catch(() => undefined);
            return NextResponse.json({ error: setup.error }, { status: 400 });
        }
        const steps: string[] = ['Admin SSH connection OK', 'Generated ED25519 SSH key', ...(setup.steps || [])];

        // Step 4: Prove a fresh login with the new key works. Nothing is removed from the host and the
        // server record is not touched until this succeeds: a failure here must leave the old key
        // authorized and the record as it was, or the host is locked out of Bosun.
        let testSuccess = false;
        try {
            const check = await sshExecWithKey(
                { host: hostname, port, username: service_account, privateKey },
                isWindowsHost ? execScript('Write-Output connected') : 'true',
                sshConfig,
                { timeoutMs: KEY_TEST_TIMEOUT_MS },
            );
            // A connection that dropped after the channel opened proves nothing about the key.
            if (check.connectionLost) throw new Error('the connection dropped before the login could be verified');
            testSuccess = check.exitCode === 0;
            if (!testSuccess) throw new Error(`the login returned exit ${check.exitCode}`);
            steps.push('Key-based connection OK');
        } catch (err) {
            steps.push(`Key test failed: ${String(err)}`);
        }

        // Drop the key row this run added when nothing points at it, so a failed run leaves no unused key.
        const discardUnusedNewKey = async () => {
            await rqlite.execute(
                'DELETE FROM ssh_keys WHERE id = ? AND NOT EXISTS (SELECT 1 FROM servers WHERE ssh_key_id = ? OR shell_key_id = ?)',
                [keyId, keyId, keyId]
            );
        };

        if (!testSuccess) {
            steps.push(`${WARNING}The server record was left unchanged and the earlier Bosun keys were kept, so Bosun still has a working key for this host.`);
            await discardUnusedNewKey();
        }

        // Step 5: Point an existing record at the new key BEFORE any old key is removed. Doing it the
        // other way round is what locked a host out: the new key (or, on Windows, only the new key)
        // was trusted by the host while Bosun still had the old one.
        let existingServer: { id: string; name: string } | null = null;
        let existingRecord: { id: string; oldKeyId: string | null; oldShellKeyId: string | null } | null = null;
        if (testSuccess) {
            const found = await rqlite.query(
                'SELECT id, name, ssh_key_id, shell_key_id FROM servers WHERE '
                + (targetServerId ? 'id = ?' : 'LOWER(hostname) = LOWER(?) AND COALESCE(ssh_port, 22) = ?') + ' LIMIT 1',
                targetServerId ? [targetServerId] : [hostname, Number(port) || 22]
            );
            const row = found.values?.[0] as (string | null)[] | undefined;
            if (row) {
                const [existingId, existingName, oldKeyId, oldShellKeyId] = row as string[];
                await rqlite.execute('UPDATE servers SET ssh_key_id = ?, ssh_user = ?, updated_at = ? WHERE id = ?', [keyId, service_account, now, existingId]);
                if (sshConfig.hostKey) {
                    await rqlite.execute('UPDATE servers SET host_key_fingerprint = ? WHERE id = ? AND host_key_fingerprint IS NULL', [sshConfig.hostKey, existingId]);
                }
                existingRecord = { id: existingId, oldKeyId: oldKeyId ?? null, oldShellKeyId: oldShellKeyId ?? null };
                existingServer = { id: existingId, name: existingName };
                steps.push(`This host is already added as "${existingName}"; it now uses the new key`);
            }
        }

        // Step 6: Replace earlier Bosun keys. Only after the new key is proven to log in AND the record
        // points at it, so a host is never left without a working key.
        let keysRemoved: number | null = null;
        // Other keys on the host that look like an earlier Bosun's but are not labeled for this host: never removed
        // automatically; the person is asked which (if any) to remove.
        let leftoverKeys: KeyCandidate[] = [];
        if (replace_keys !== false) {
            if (!testSuccess) {
                steps.push(`${WARNING}Earlier Bosun keys were not removed because the new key could not be verified.`);
            } else {
                // Never fail the whole provisioning over this step (for example if sshd
                // is still restarting): the host is set up, the old keys just stay.
                try {
                    const plural = (n: number) => `${n} earlier Bosun key${n === 1 ? '' : 's'}`;
                    if (isWindowsHost) {
                        const pruned = await sshExec(sshConfig, execScript(pruneWindowsKeysScript({ account: service_account, label: keyName, publicKey })), { timeoutMs: CLEANUP_STEP_TIMEOUT_MS });
                        const removed = pruned.stdout.match(/BOSUN_REMOVED=(\d+)/);
                        const lookalike = Number(pruned.stdout.match(/BOSUN_LOOKALIKE=(\d+)/)?.[1] ?? 0);
                        if (removed) {
                            keysRemoved = Number(removed[1]);
                            steps.push(keysRemoved > 0
                                ? `Removed ${plural(keysRemoved)} for ${keyName} from administrators_authorized_keys (a backup was saved next to it as .bosun-bak; any other Bosun install using them is revoked)`
                                : 'No earlier Bosun keys to remove');
                            leftoverKeys = parseCandidates(pruned.stdout);
                            if (lookalike > 0) {
                                steps.push(`${WARNING}${lookalike} other key${lookalike === 1 ? '' : 's'} in administrators_authorized_keys end in -${service_account} but are not labeled ${keyName}. They were left alone: you can choose which to remove.`);
                            }
                        } else if (pruned.stdout.includes('BOSUN_RESTORED')) {
                            steps.push(`${WARNING}Removing earlier Bosun keys failed a safety check, so administrators_authorized_keys was restored from its backup; earlier keys are still authorized.`);
                        } else {
                            const why = pruned.stdout.includes('BOSUN_NOFILE') ? 'administrators_authorized_keys was not found'
                                : pruned.stdout.includes('BOSUN_NEWKEY_MISSING') ? 'the new key was not found in administrators_authorized_keys'
                                : (pruned.stderr.trim() || pruned.stdout.trim() || `exit ${pruned.exitCode}`).slice(0, 200);
                            steps.push(`${WARNING}Could not remove earlier Bosun keys (${why}); they are still authorized.`);
                        }
                    } else {
                        const pruned = await sshExec(sshConfig, asRootCommand(sshConfig, admin_password, linuxPruneScript({ account: service_account, label: keyName, publicKey })), { timeoutMs: CLEANUP_STEP_TIMEOUT_MS });
                        const removed = pruned.stdout.match(/BOSUN_REMOVED=(\d+)/);
                        if (pruned.exitCode === 0 && removed) {
                            keysRemoved = Number(removed[1]);
                            steps.push(keysRemoved > 0
                                ? `Removed ${plural(keysRemoved)} for ${keyName} from ${service_account} (a backup was saved next to the file as .bosun-bak; access for any other Bosun install using them is revoked)`
                                : 'No earlier Bosun keys to remove');
                            leftoverKeys = parseCandidates(pruned.stdout);
                            if (leftoverKeys.length > 0) {
                                steps.push(`${WARNING}${leftoverKeys.length} other key${leftoverKeys.length === 1 ? '' : 's'} for ${service_account} end in -${service_account} but are not labeled ${keyName}. They were left alone: you can choose which to remove.`);
                            }
                        } else {
                            steps.push(`${WARNING}Could not remove earlier Bosun keys (${stripSudo(pruned.stderr) || `exit ${pruned.exitCode}`}); they are still authorized.`);
                        }
                    }
                } catch (err) {
                    steps.push(`${WARNING}Could not remove earlier Bosun keys (${String(err).slice(0, 200)}); they are still authorized.`);
                }
            }
        }

        // Step 7: The non-admin shell account (Linux and Windows). API terminals and API shell commands log
        // in as this account with its own key; the privileged account above is never used for them.
        // Nothing here can fail provisioning, and the account is only enabled after Bosun has logged
        // in as it and proven it has no sudo, no admin-like group and no Docker socket access.
        let shell: { user: string; keyId: string } | null = null;
        if (create_shell_account !== false) {
            if (!testSuccess) {
                steps.push(`${WARNING}The non-admin shell account was not created because the service account could not be verified.`);
            } else {
                try {
                    shell = await setupShellAccount({ sshConfig, adminPassword: admin_password, hostname, port, privilegedAccount: service_account, shellAccount: shell_account, replaceKeys: replace_keys !== false, windows: isWindowsHost, steps });
                } catch (err) {
                    steps.push(`${WARNING}Could not set up the non-admin shell account (${String(err).slice(0, 200)}); API terminals and shell commands are not enabled for this host.`);
                }
            }
        }

        // The shell key belongs to the record too, once the account has been proven usable.
        if (shell && existingRecord) {
            await rqlite.execute('UPDATE servers SET shell_user = ?, shell_key_id = ? WHERE id = ?', [shell.user, shell.keyId, existingRecord.id]);
        }

        // Step 8: Retire the key this server used before (exact key, after the new one is proven to work).
        let previousKeysRemoved = 0;
        if (testSuccess && replace_keys !== false) {
            const newBody = keyBody(publicKey);
            // The old key lives in the account Bosun used before: a different one when the account is being renamed.
            const oldFileAccount = previousAccount && previousAccount !== service_account ? previousAccount : service_account;
            const bodies = previousServiceKeys.map(keyBody).filter(b => b && b !== newBody);
            if (bodies.length) {
                try {
                    const gone = isWindowsHost
                        ? await sshExec(sshConfig, execScript(windowsRemoveScript({ publicKey, bodies })), { timeoutMs: CLEANUP_STEP_TIMEOUT_MS })
                        : await sshExec(sshConfig, asRootCommand(sshConfig, admin_password, linuxRemoveScript({ account: oldFileAccount, publicKey, bodies, requireKeep: oldFileAccount === service_account })), { timeoutMs: CLEANUP_STEP_TIMEOUT_MS });
                    const n = gone.stdout.match(/BOSUN_REMOVED=(\d+)/);
                    if (n) {
                        previousKeysRemoved = Number(n[1]);
                        if (previousKeysRemoved > 0) steps.push(`Retired the previous Bosun key for ${oldFileAccount} on this host (${previousKeysRemoved} removed; it can no longer log in)`);
                    } else {
                        steps.push(`${WARNING}Could not check whether the previous Bosun key was removed (${stripSudo(gone.stderr) || gone.stdout.trim().slice(0, 120) || `exit ${gone.exitCode}`}); it may still be authorized.`);
                    }
                } catch (err) {
                    steps.push(`${WARNING}Could not remove the previous Bosun key (${String(err).slice(0, 160)}); it may still be authorized.`);
                }
            }
        }

        // Renaming the service account leaves the old account on the host: it is not deleted automatically.
        if (testSuccess && targetServerId && previousAccount && previousAccount !== service_account) {
            const how = isWindowsHost
                ? 'remove it with Remove-LocalUser'
                : `remove it with userdel -r ${previousAccount} and delete /etc/sudoers.d/zz-bosun-${previousAccount.replace(/[^A-Za-z0-9_-]/g, '_')}`;
            steps.push(`${WARNING}The old service account "${previousAccount}" still exists on this host (its Bosun key was ${replace_keys !== false ? 'retired' : 'not removed'}). It is not deleted automatically: ${how} if nothing else uses it.`);
        }

        // Step 9: Drop key rows nothing uses any more. Kept until the host no longer trusts those keys,
        // so a failed removal can still be retried with the key material Bosun has.
        if (existingRecord) {
            if (shell && existingRecord.oldShellKeyId && existingRecord.oldShellKeyId !== shell.keyId) {
                await rqlite.execute('DELETE FROM ssh_keys WHERE id = ? AND NOT EXISTS (SELECT 1 FROM servers WHERE ssh_key_id = ? OR shell_key_id = ?)', [existingRecord.oldShellKeyId, existingRecord.oldShellKeyId, existingRecord.oldShellKeyId]);
            }
            if (existingRecord.oldKeyId && existingRecord.oldKeyId !== keyId) {
                await rqlite.execute('DELETE FROM ssh_keys WHERE id = ? AND NOT EXISTS (SELECT 1 FROM servers WHERE ssh_key_id = ? OR shell_key_id = ?)', [existingRecord.oldKeyId, existingRecord.oldKeyId, existingRecord.oldKeyId]);
            }
        }

        // Log to audit
        await rqlite.execute(
            'INSERT INTO audit_log (id, user_id, action, category, details, created_at) VALUES (?, ?, ?, ?, ?, ?)',
            [crypto.randomUUID(), (auth as any).userId, 'server.provision', 'server', JSON.stringify({ steps, service_account, platform: isWindowsHost ? 'windows' : 'linux', replace_keys: replace_keys !== false, keys_removed: keysRemoved, previous_keys_removed: previousKeysRemoved, reprovision: !!targetServerId, existing_server: existingServer?.id ?? null }), now]
        );

        return NextResponse.json({
            data: {
                ssh_key_id: keyId,
                ssh_key_name: keyName,
                service_account,
                platform: isWindowsHost ? 'windows' : 'linux',
                public_key: publicKey,
                test_success: testSuccess,
                existing_server: existingServer,
                keys_removed: keysRemoved,
                previous_keys_removed: previousKeysRemoved,
                // Keys that look like an earlier Bosun's (not labeled for this host): the page asks which to remove.
                leftover_keys: leftoverKeys.map(k => ({ fingerprint: k.fingerprint, comment: k.comment })),
                shell_user: shell?.user ?? null,
                shell_key_id: shell?.keyId ?? null,
                // The host key seen while provisioning; pass it when adding the server so it is pinned from the start.
                host_key_fingerprint: sshConfig.hostKey ?? null,
                steps,
            },
        });
    } catch (error) {
        console.error('Provision error:', error);
        return NextResponse.json({
            error: { message: String(error), code: 'PROVISION_ERROR' },
        }, { status: 500 });
    }
}
