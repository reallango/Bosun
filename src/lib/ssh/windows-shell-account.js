'use strict';

/**
 * The non-admin ("shell") account on Windows hosts: the counterpart of shell-account.js.
 * API terminals and API shell commands log in as THIS account with its own key, so a caller
 * has no administrator rights and no key to the service account.
 *
 * Plain CommonJS with no imports (shared by the routes, ws-server.js and the tests). The scripts
 * are PowerShell 5.1 compatible and ASCII only (a BOM-less script is read as ANSI).
 */

/** SIDs of local groups that amount to administrator-like rights on Windows. */
const WINDOWS_ADMIN_LIKE_SIDS = [
  'S-1-5-32-544', // Administrators
  'S-1-5-32-549', // Server Operators
  'S-1-5-32-548', // Account Operators
  'S-1-5-32-551', // Backup Operators
  'S-1-5-32-550', // Print Operators
  'S-1-5-32-578', // Hyper-V Administrators
  'S-1-5-32-580', // Remote Management Users
];

const WINDOWS_ADMIN_LIKE_NAMES = ['administrators', 'server operators', 'account operators', 'backup operators', 'print operators', 'hyper-v administrators', 'remote management users'];

const psq = (s) => `'${String(s).replace(/'/g, "''")}'`;

/**
 * How sshd_config splits an AllowUsers/AllowGroups value: a double-quoted token may contain spaces
 * (`AllowGroups administrators "openssh users"`, the Windows Server 2025 default), so a plain
 * whitespace split would read that as `"openssh` and `users"` and warn on every host.
 */
const ALLOW_TOKEN_PATTERN = '"([^"]*)"|(\\S+)';

/**
 * Script (run by the Windows administrator) that creates or repairs the shell account:
 *  - a local account with a long random password that is never stored or shown (Windows will
 *    not allow a key logon for an account without one, and nobody needs to know it);
 *  - removed from every administrator-like group, a plain member of Users;
 *  - hidden from the login screen;
 *  - a real user profile (OpenSSH cannot find its key without one) holding its authorized_keys,
 *    readable only by it, SYSTEM and Administrators;
 *  - sshd told not to forward ports, agents or X11 for it (validated with `sshd -t` first, the
 *    config restored if it does not validate).
 * Prints BOSUN_SHELL_OK at the end, plus BOSUN_SSHD_RESTRICTED or BOSUN_SSHD_UNCHANGED.
 * sshd is restarted last (this drops the connection that ran the script).
 *
 * @param {{ account: string, publicKey: string, replaceKeys: boolean }} opts
 * @returns {string}
 */
function allowExclusionCheckScript() {
  return `
# AllowGroups/AllowUsers: report an exclusion, never edit it. Who may log in is the administrator's
# decision and Bosun is only guessing at an old or hand-edited config. Reads $cfg, $acct, $myGroups.
$excluded = $null
if (Test-Path $cfg) {
  foreach ($l in ([System.IO.File]::ReadAllLines($cfg))) {
    # Only the global section: after the first Match line everything belongs to that block.
    if ($l -match '^\\s*Match\\s+') { break }
    $t = $l.Trim()
    if ($t -match '^AllowUsers\\s+(.+)$') {
      $value = $matches[1]
      $ok = $false
      foreach ($m in [regex]::Matches($value, '${ALLOW_TOKEN_PATTERN}')) {
        $v = $(if ($m.Groups[1].Success) { $m.Groups[1].Value } else { $m.Groups[2].Value })
        if (($v -split '@')[0] -ieq $acct) { $ok = $true }
      }
      if (-not $ok) { $excluded = $t }
    } elseif ($t -match '^AllowGroups\\s+(.+)$') {
      $value = $matches[1]
      $ok = $false
      foreach ($m in [regex]::Matches($value, '${ALLOW_TOKEN_PATTERN}')) {
        $v = $(if ($m.Groups[1].Success) { $m.Groups[1].Value } else { $m.Groups[2].Value })
        if ($myGroups -contains $v) { $ok = $true }
      }
      if (-not $ok) { $excluded = $t }
    }
  }
}
if ($excluded) { Write-Output ('BOSUN_ALLOW_EXCLUDES ' + $excluded) }
`;
}

function windowsShellAccountScript(opts) {
  const sids = WINDOWS_ADMIN_LIKE_SIDS.map(psq).join(',');
  return `
$ErrorActionPreference = 'Stop'
$acct = ${psq(opts.account)}
$key = ${psq(opts.publicKey)}
$replace = ${opts.replaceKeys ? '$true' : '$false'}
function New-Secret {
  $chars = 'abcdefghijkmnopqrstuvwxyzABCDEFGHJKLMNPQRSTUVWXYZ23456789!#%+-=?'
  $b = New-Object byte[] 40
  $rng = [System.Security.Cryptography.RandomNumberGenerator]::Create(); $rng.GetBytes($b); $rng.Dispose()
  $s = -join ($b | ForEach-Object { $chars[$_ % $chars.Length] })
  'Aa1!' + $s
}
$pw = ConvertTo-SecureString (New-Secret) -AsPlainText -Force
$user = Get-LocalUser -Name $acct -ErrorAction SilentlyContinue
if (-not $user) {
  New-LocalUser -Name $acct -Password $pw -PasswordNeverExpires -AccountNeverExpires -Description 'Bosun non-admin shell account' | Out-Null
} else {
  Set-LocalUser -Name $acct -Password $pw -PasswordNeverExpires $true
  Enable-LocalUser -Name $acct
}
foreach ($sid in @(${sids})) {
  try {
    $g = Get-LocalGroup -SID $sid -ErrorAction Stop
    if (Get-LocalGroupMember -Group $g -ErrorAction SilentlyContinue | Where-Object { $_.Name -like ('*\\' + $acct) }) { Remove-LocalGroupMember -Group $g -Member $acct }
  } catch { }
}
$users = Get-LocalGroup -SID 'S-1-5-32-545'
if (-not (Get-LocalGroupMember -Group $users -ErrorAction SilentlyContinue | Where-Object { $_.Name -like ('*\\' + $acct) })) { Add-LocalGroupMember -Group $users -Member $acct }
# Windows Server 2025's sshd_config ships "AllowGroups administrators \"openssh users\"" and a built-in
# "OpenSSH Users" group: a standard user is in neither, so sshd refuses the login with "none of user's
# groups are listed in AllowGroups" BEFORE it looks at any key. The group is found and joined by SID:
# its name is localised, and a name-based lookup silently fails on a non-English host.
$sshUsers = Get-LocalGroup -SID 'S-1-5-32-585' -ErrorAction SilentlyContinue
$sshInGroup = $false
if ($sshUsers) {
  try {
    if (-not (Get-LocalGroupMember -Group $sshUsers -ErrorAction SilentlyContinue | Where-Object { $_.Name -like ('*\\' + $acct) })) {
      Add-LocalGroupMember -SID 'S-1-5-32-585' -Member $acct -ErrorAction SilentlyContinue
    }
    $sshInGroup = [bool](Get-LocalGroupMember -Group $sshUsers -ErrorAction SilentlyContinue | Where-Object { $_.Name -like ('*\\' + $acct) })
  } catch { }
}
$winlogon = 'HKLM:\\SOFTWARE\\Microsoft\\Windows NT\\CurrentVersion\\Winlogon\\SpecialAccounts\\UserList'
New-Item -Path $winlogon -Force | Out-Null
New-ItemProperty -Path $winlogon -Name $acct -Value 0 -PropertyType DWord -Force | Out-Null

# A real profile, created the supported way (a hand-made folder makes Windows create "name.HOST" later).
$sid = (Get-LocalUser -Name $acct).SID.Value
Add-Type -Namespace Bosun -Name Profile -MemberDefinition @'
[System.Runtime.InteropServices.DllImport("userenv.dll", CharSet = System.Runtime.InteropServices.CharSet.Unicode)]
public static extern int CreateProfile([System.Runtime.InteropServices.MarshalAs(System.Runtime.InteropServices.UnmanagedType.LPWStr)] string sid, [System.Runtime.InteropServices.MarshalAs(System.Runtime.InteropServices.UnmanagedType.LPWStr)] string name, [System.Runtime.InteropServices.Out] [System.Runtime.InteropServices.MarshalAs(System.Runtime.InteropServices.UnmanagedType.LPWStr)] System.Text.StringBuilder path, uint size);
'@ -ErrorAction SilentlyContinue
# sshd resolves a non-admin user's key through the profile Windows has registered for its SID, so the
# profile has to be a real one (a hand-made folder makes Windows create "name.HOST" later and sshd then
# looks somewhere else). Both views are tried: the profile service and the ProfileList registry entry.
function Get-ProfilePath {
  $p = Get-CimInstance Win32_UserProfile -Filter ("SID='" + $sid + "'") -ErrorAction SilentlyContinue | Select-Object -First 1
  if ($p -and $p.LocalPath -and (Test-Path $p.LocalPath)) { return $p.LocalPath }
  $reg = Get-ItemProperty ('HKLM:\\SOFTWARE\\Microsoft\\Windows NT\\CurrentVersion\\ProfileList\\' + $sid) -ErrorAction SilentlyContinue
  if ($reg -and $reg.ProfileImagePath -and (Test-Path $reg.ProfileImagePath)) { return $reg.ProfileImagePath }
  return $null
}
$home1 = Get-ProfilePath
if (-not $home1) {
  $sb = New-Object System.Text.StringBuilder 260
  $hr = [Bosun.Profile]::CreateProfile($sid, $acct, $sb, 260)
  # 0x800700B7: the profile is already registered; the registry entry is what sshd reads, so keep it.
  if ($hr -ne 0 -and $hr -ne -2147024713) { throw ('CreateProfile failed: 0x' + $hr.ToString('X')) }
  $home1 = Get-ProfilePath
}
if (-not $home1) {
  # Last resort, and only when Windows has no entry at all: the folder sshd would fall back to.
  $home1 = Join-Path (Join-Path $env:SystemDrive 'Users') $acct
  New-Item -ItemType Directory -Force -Path $home1 | Out-Null
  Write-Output ('BOSUN_PROFILE_FALLBACK ' + $home1)
}
$dir = Join-Path $home1 '.ssh'
New-Item -ItemType Directory -Force -Path $dir | Out-Null
$ak = Join-Path $dir 'authorized_keys'
# Compare by key body, not by line: the comment carries the host label and changes across runs.
$body = ($key.Trim() -split '\\s+')[1]
$lines = @()
if (-not $replace -and (Test-Path $ak)) {
  $lines = @([System.IO.File]::ReadAllLines($ak, (New-Object System.Text.UTF8Encoding $false)) | Where-Object { $_.Trim() -ne '' -and -not $_.Contains($body) })
}
$lines += $key
# UTF-8 WITHOUT a BOM. What ">" and Out-File write is UTF-16, and sshd silently finds no key in such a file.
[System.IO.File]::WriteAllText($ak, (($lines -join [Environment]::NewLine) + [Environment]::NewLine), (New-Object System.Text.UTF8Encoding $false))
$acl = New-Object System.Security.AccessControl.FileSecurity
$acl.SetAccessRuleProtection($true, $false)
$userSid = New-Object System.Security.Principal.SecurityIdentifier($sid)
$adminsSid = New-Object System.Security.Principal.SecurityIdentifier('S-1-5-32-544')
$systemSid = New-Object System.Security.Principal.SecurityIdentifier('S-1-5-18')
$acl.SetOwner($userSid)
foreach ($s in @($userSid, $adminsSid, $systemSid)) { $acl.AddAccessRule((New-Object System.Security.AccessControl.FileSystemAccessRule($s, 'FullControl', 'Allow'))) }
Set-Acl -Path $ak -AclObject $acl
$dacl = New-Object System.Security.AccessControl.DirectorySecurity
$dacl.SetAccessRuleProtection($true, $false)
$dacl.SetOwner($userSid)
foreach ($s in @($userSid, $adminsSid, $systemSid)) { $dacl.AddAccessRule((New-Object System.Security.AccessControl.FileSystemAccessRule($s, 'FullControl', 'ContainerInherit,ObjectInherit', 'None', 'Allow'))) }
Set-Acl -Path $dir -AclObject $dacl
# icacls as well: it is what sshd's check effectively looks at, and it drops inherited ACEs the managed
# objects can miss. Granting the same three principals again is idempotent.
try {
  $null = icacls $dir /inheritance:r /grant:r ($acct + ':F') /grant:r 'SYSTEM:F' /grant:r 'Administrators:F' 2>&1
  $null = icacls $ak /inheritance:r /grant:r ($acct + ':F') /grant:r 'SYSTEM:F' /grant:r 'Administrators:F' 2>&1
} catch { }
$adminsOf = Get-LocalGroupMember -Group (Get-LocalGroup -SID 'S-1-5-32-544') -ErrorAction SilentlyContinue | Where-Object { $_.Name -like ('*\\' + $acct) }
if ($adminsOf) { throw ($acct + ' is still in Administrators, so sshd reads administrators_authorized_keys and ignores this account''s own key file') }

# sshd: no forwarding for this account.
$cfg = Join-Path $env:ProgramData 'ssh\\sshd_config'
$sshd = Join-Path $env:windir 'System32\\OpenSSH\\sshd.exe'
$marker = '# bosun-shell-' + $acct
$restricted = $false
# Everything above is the account itself. Tightening sshd is a bonus that must never undo it: whatever
# goes wrong below is swallowed and only means "not restricted". (Under 'Stop' a native command that
# writes to stderr becomes a terminating error in Windows PowerShell 5.1, so sshd is run with 'Continue'.)
function Test-SshdConfig {
  $old = $ErrorActionPreference
  $ErrorActionPreference = 'Continue'
  try { $null = & $sshd -t -f $cfg 2>&1; return ($LASTEXITCODE -eq 0) } finally { $ErrorActionPreference = $old }
}
try {
  if ((Test-Path $cfg) -and (Test-Path $sshd)) {
    Copy-Item -Path $cfg -Destination ($cfg + '.bosun-bak') -Force
    # Our earlier block is dropped first: it may point at a profile path from an older run. It is the marker,
    # the "Match User <acct>" line right after it and that line's settings, up to the next Match line (a Match
    # block runs to the next Match or the end). An unmarked "Match User <acct>" block holding only settings this
    # script writes is ours as well (left by an earlier version) and goes too; any other block is kept as it is.
    $ours = '^\\s*(AuthorizedKeysFile|AllowTcpForwarding|AllowAgentForwarding|X11Forwarding|PermitTunnel|GatewayPorts)\\s'
    $matchUs = '^\\s*Match\\s+User\\s+' + [regex]::Escape($acct) + '\\s*$'
    $lines = [System.IO.File]::ReadAllLines($cfg)
    $kept = New-Object System.Collections.Generic.List[string]
    $i = 0
    while ($i -lt $lines.Length) {
      $l = $lines[$i]
      $start = $i
      if ($l.Trim() -eq $marker) { $i++; if ($i -lt $lines.Length -and $lines[$i] -match $matchUs) { $i++ } }
      elseif ($l -match $matchUs) { $i++ }
      else { $kept.Add($l); $i++; continue }
      $body = New-Object System.Collections.Generic.List[string]
      while ($i -lt $lines.Length -and $lines[$i] -notmatch '^\\s*Match\\s+' -and $lines[$i].Trim() -ne $marker) { $body.Add($lines[$i]); $i++ }
      $foreign = @($body | Where-Object { $_.Trim() -ne '' -and $_ -notmatch $ours })
      if ($lines[$start].Trim() -ne $marker -and $foreign.Count -gt 0) { for ($j = $start; $j -lt $i; $j++) { $kept.Add($lines[$j]) } }
    }
    # AuthorizedKeysFile is pinned to the file written above: an account that is not in Administrators is
    # not covered by the shipped "Match Group administrators" block, and this leaves nothing to resolve.
    # Each concatenation is in parentheses: in PowerShell the comma binds tighter than +, so a bare
    # "'Match User ' + $acct, ..." appends $acct as its own element and splits the line in two.
    $block = @($marker, ('Match User ' + $acct), ('    AuthorizedKeysFile ' + $ak.Replace('\\', '/')), '    AllowTcpForwarding no', '    AllowAgentForwarding no', '    X11Forwarding no', '    PermitTunnel no', '    GatewayPorts no')
    foreach ($l in $block) { $kept.Add($l) }
    [System.IO.File]::WriteAllText($cfg, (($kept -join [Environment]::NewLine) + [Environment]::NewLine), (New-Object System.Text.UTF8Encoding $false))
    if (Test-SshdConfig) { $restricted = $true }
    else { Copy-Item -Path ($cfg + '.bosun-bak') -Destination $cfg -Force }
  }
} catch { $restricted = $false }

# Diagnostics, all printed together immediately before the result markers (nothing here may abort the
# script: a live run lost these lines when they sat earlier in the output).
Write-Output ('BOSUN_KEYFILE ' + $ak)
try { Write-Output ('BOSUN_KEYOWNER ' + (Get-Acl -LiteralPath $ak).Owner) } catch { }
Write-Output ('BOSUN_ADMINS ' + [bool]$adminsOf)
Write-Output ('BOSUN_SSH_GROUP ' + $(if ($sshInGroup) { 'added' } else { 'absent' }))
$myGroups = @('Users', 'Everyone', 'Authenticated Users')
if ($sshInGroup) { $myGroups += @($sshUsers.Name) }
try { $myGroups += @(([ADSI]('WinNT://' + $env:COMPUTERNAME + '/' + $acct + ',user')).Groups() | ForEach-Object { $_.Name }) } catch { }
${allowExclusionCheckScript()}
Write-Output 'BOSUN_SHELL_OK'
if ($restricted) { Write-Output 'BOSUN_SSHD_RESTRICTED' } else { Write-Output 'BOSUN_SSHD_UNCHANGED' }
Restart-Service sshd -ErrorAction SilentlyContinue
`.trim();
}

/**
 * Command run as the shell account (with its own key) to prove it has no administrator
 * rights: not in an administrator-like group, not elevated, cannot write to the Windows
 * folder, cannot read the administrators' authorized keys.
 */
const WINDOWS_SHELL_VERIFY_COMMAND = `
$ErrorActionPreference = 'Stop'
$id = [System.Security.Principal.WindowsIdentity]::GetCurrent()
Write-Output ('WHOAMI ' + $id.Name)
Write-Output ('ADMIN ' + ([System.Security.Principal.WindowsPrincipal]$id).IsInRole([System.Security.Principal.WindowsBuiltInRole]::Administrator))
$names = @()
foreach ($g in $id.Groups) { try { $names += $g.Translate([System.Security.Principal.NTAccount]).Value } catch { $names += $g.Value } }
Write-Output ('GROUPS ' + ($names -join ';'))
Write-Output ('HIGH ' + [bool](whoami /groups | Select-String 'S-1-16-12288' -Quiet))
try { $f = Join-Path $env:windir 'bosun-write-test.tmp'; [System.IO.File]::WriteAllText($f, 'x'); Remove-Item $f -Force; Write-Output 'WRITE_WINDIR YES' } catch { Write-Output 'WRITE_WINDIR NO' }
try { [System.IO.File]::ReadAllText((Join-Path $env:ProgramData 'ssh\\administrators_authorized_keys')) | Out-Null; Write-Output 'READ_ADMIN_KEYS YES' } catch { Write-Output 'READ_ADMIN_KEYS NO' }
`.trim();

/**
 * Interpret WINDOWS_SHELL_VERIFY_COMMAND's output. Unknown is never safe: anything missing is a problem.
 * @param {string} stdout
 * @param {string} expectedAccount
 * @returns {{ ok: boolean, problems: string[] }}
 */
function parseWindowsShellVerification(stdout, expectedAccount) {
  const text = String(stdout).replace(/\u001b\[[0-9;]*[A-Za-z]/g, '');
  const line = (k) => {
    const m = text.match(new RegExp(`^${k} ?(.*)$`, 'm'));
    return m ? m[1].trim() : undefined;
  };
  const problems = [];
  const who = line('WHOAMI');
  if (!who || who.split('\\').pop().toLowerCase() !== String(expectedAccount).toLowerCase()) problems.push(`it logged in as "${who ?? '?'}", not "${expectedAccount}"`);
  const admin = line('ADMIN');
  if (admin === undefined) problems.push('its administrator status could not be checked');
  else if (/^true$/i.test(admin)) problems.push('it is an administrator');
  const groups = (line('GROUPS') ?? '').split(';').map(s => s.trim()).filter(Boolean);
  if (line('GROUPS') === undefined) problems.push('its groups could not be read');
  const bad = groups.filter(g => WINDOWS_ADMIN_LIKE_NAMES.includes(g.split('\\').pop().toLowerCase()) || WINDOWS_ADMIN_LIKE_SIDS.includes(g));
  if (bad.length) problems.push(`it is in the ${bad.map(g => g.split('\\').pop()).join(', ')} group${bad.length === 1 ? '' : 's'}`);
  const high = line('HIGH');
  if (high === undefined) problems.push('its integrity level could not be checked');
  else if (/^true$/i.test(high)) problems.push('it runs at High integrity (elevated)');
  const w = line('WRITE_WINDIR');
  if (w === 'YES') problems.push('it can write to the Windows folder');
  else if (w !== 'NO') problems.push('write access to the Windows folder could not be checked');
  const r = line('READ_ADMIN_KEYS');
  if (r === 'YES') problems.push('it can read the administrators\' authorized keys');
  else if (r !== 'NO') problems.push('access to the administrators\' authorized keys could not be checked');
  return { ok: problems.length === 0, problems };
}

module.exports = {
  WINDOWS_ADMIN_LIKE_SIDS, WINDOWS_ADMIN_LIKE_NAMES, ALLOW_TOKEN_PATTERN, allowExclusionCheckScript,
  windowsShellAccountScript, WINDOWS_SHELL_VERIFY_COMMAND, parseWindowsShellVerification,
};
