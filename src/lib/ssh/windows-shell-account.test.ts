import { describe, it, expect } from 'vitest';
import { spawnSync } from 'child_process';
import { mkdtempSync, writeFileSync, rmSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import {
  windowsShellAccountScript, WINDOWS_SHELL_VERIFY_COMMAND, parseWindowsShellVerification, WINDOWS_ADMIN_LIKE_SIDS,
  WINDOWS_ADMIN_LIKE_NAMES, ALLOW_TOKEN_PATTERN, allowExclusionCheckScript,
} from './windows-shell-account';

const opts = { account: 'bosun-user', publicKey: 'ssh-ed25519 AAAAC3NzaC1 host-bosun-user', replaceKeys: true };

describe('windowsShellAccountScript', () => {
  const s = windowsShellAccountScript(opts);

  it('creates a plain local account with a random password that is never in the script', () => {
    expect(s).toContain('New-LocalUser');
    expect(s).toContain('RandomNumberGenerator');
    expect(s).not.toMatch(/ConvertTo-SecureString '[^']/);   // the secret is generated on the host, not sent
  });

  it('removes the account from every administrator-like group and never adds it to Administrators', () => {
    for (const sid of WINDOWS_ADMIN_LIKE_SIDS) expect(s).toContain(`'${sid}'`);
    expect(s).toContain('Remove-LocalGroupMember');
    expect(s).not.toMatch(/Add-LocalGroupMember[^\n]*544/);
    expect(s).toContain("Get-LocalGroup -SID 'S-1-5-32-545'");     // Users
  });

  it('creates a real profile and locks the key file to the account, SYSTEM and Administrators', () => {
    expect(s).toContain('CreateProfile');
    expect(s).toContain('SetAccessRuleProtection($true, $false)');
    expect(s).toContain("'S-1-5-18'");
    expect(s).toContain('authorized_keys');
  });

  it('forbids forwarding in sshd, validates the config and restores it if it does not validate', () => {
    for (const d of ['AllowTcpForwarding no', 'AllowAgentForwarding no', 'X11Forwarding no', 'PermitTunnel no', 'GatewayPorts no']) expect(s).toContain(d);
    expect(s.indexOf('-t -f')).toBeGreaterThan(-1);
    expect(s.indexOf('-t -f')).toBeLessThan(s.indexOf('Restart-Service sshd'));
    expect(s).toContain('.bosun-bak');
    expect(s.trim().split('\n').slice(-1)[0]).toContain('Restart-Service sshd');   // restart last: it drops the connection
  });

  it('writes each sshd Match line as one string (a bare + inside @(...) splits it: the comma binds tighter)', () => {
    const line = s.split('\n').find(l => l.includes('$block = @('));
    expect(line).toBeDefined();
    const inner = (line as string).slice((line as string).indexOf('@(') + 2, (line as string).lastIndexOf(')'));
    // Split the array on top-level commas and check that no element is an unparenthesised concatenation.
    const elements: string[] = []; let depth = 0, quote = '', cur = '';
    for (const ch of inner) {
      if (quote) { if (ch === quote) quote = ''; cur += ch; continue; }
      if (ch === "'" || ch === '"') { quote = ch; cur += ch; continue; }
      if (ch === '(') depth++; if (ch === ')') depth--;
      if (ch === ',' && depth === 0) { elements.push(cur.trim()); cur = ''; continue; }
      cur += ch;
    }
    elements.push(cur.trim());
    expect(elements.length).toBe(8);
    for (const e of elements) {
      if (/\s\+\s/.test(e)) expect(e.startsWith('(') && e.endsWith(')'), e).toBe(true);
    }
    expect(line).toContain("('Match User ' + $acct)");
    expect(line).toContain("('    AuthorizedKeysFile ' + $ak.Replace(");
  });

  it('replaces its earlier sshd block instead of adding another (the Match line after the marker is ours too)', () => {
    // Skipping only "up to the next Match" stopped at our own "Match User" line right after the marker, so each
    // run left the old block behind and added a new one (four copies after three runs, live on Windows Server 2025).
    expect(s).toContain("if ($l.Trim() -eq $marker) { $i++; if ($i -lt $lines.Length -and $lines[$i] -match $matchUs) { $i++ } }");
    expect(s).toContain("$matchUs = '^\\s*Match\\s+User\\s+' + [regex]::Escape($acct)");
    // An unmarked block for the account goes only when it holds nothing but settings this script writes.
    expect(s).toContain('(AuthorizedKeysFile|AllowTcpForwarding|AllowAgentForwarding|X11Forwarding|PermitTunnel|GatewayPorts)');
    expect(s).toContain("if ($lines[$start].Trim() -ne $marker -and $foreign.Count -gt 0)");
  });

  it('never lets the optional sshd tightening abort account creation (a native command that writes to stderr is fatal under Stop in PowerShell 5.1)', () => {
    expect(s).not.toMatch(/sshd -T/);                  // the effective-config query cannot resolve a local user and threw
    expect(s).not.toContain('-C (');
    expect(s).toContain("$ErrorActionPreference = 'Continue'");
    expect(s).toMatch(/try \{[\s\S]*Test-SshdConfig[\s\S]*\} catch \{ \$restricted = \$false \}/);
    expect(s.indexOf('BOSUN_SHELL_OK')).toBeGreaterThan(s.indexOf('catch { $restricted = $false }'));
  });

  it('resolves the profile the way sshd does, and creates it only when Windows has no entry', () => {
    expect(s).toContain('Win32_UserProfile');
    expect(s).toContain('ProfileImagePath');
    expect(s).toContain('function Get-ProfilePath');
    expect(s).toContain('$home1 = Get-ProfilePath');
    expect(s).toContain('CreateProfile');
    expect(s).toContain('BOSUN_PROFILE_FALLBACK');   // a fallback is reported, never silent
  });

  it('writes the key as UTF-8 without a BOM and dedupes by key body', () => {
    expect(s).toContain('[System.IO.File]::WriteAllText($ak,');
    expect(s).toContain('(New-Object System.Text.UTF8Encoding $false)');
    expect(s).not.toMatch(/Out-File[^\n]*authorized_keys/);
    expect(s).not.toContain('Add-Content -Path $ak');
    expect(s).toContain("$body = ($key.Trim() -split '\\s+')[1]");
  });

  it('removes inherited ACLs explicitly for the file and its folder', () => {
    expect(s).toContain('icacls $ak /inheritance:r');
    expect(s).toContain('icacls $dir /inheritance:r');
    for (const p of [`($acct + ':F')`, "'SYSTEM:F'", "'Administrators:F'"]) expect(s).toContain(p);
  });

  it('pins AuthorizedKeysFile for the account and refuses to continue while it is an administrator', () => {
    expect(s).toContain("'    AuthorizedKeysFile '");
    expect(s).toContain('BOSUN_KEYFILE');
    expect(s).toContain('BOSUN_KEYOWNER');
    expect(s).toContain('BOSUN_ADMINS');
    expect(s).toContain("if ($adminsOf) { throw");
  });

  it('joins the built-in OpenSSH Users group by SID so sshd accepts a standard user', () => {
    // Windows Server 2025 ships AllowGroups administrators "openssh users": a user in neither is refused.
    expect(s).toContain("Get-LocalGroup -SID 'S-1-5-32-585'");
    expect(s).toContain("Add-LocalGroupMember -SID 'S-1-5-32-585' -Member $acct");
    expect(s).toContain('BOSUN_SSH_GROUP');
  });

  it('reports an AllowGroups/AllowUsers line that would exclude the account instead of editing it', () => {
    expect(s).toContain('BOSUN_ALLOW_EXCLUDES');
    expect(s).toMatch(/AllowUsers/);
    expect(s).toMatch(/AllowGroups/);
    // Never writes to sshd_config's Allow* lines: only our own Match block is added.
    expect(s).not.toMatch(/Set-Content[^\n]*AllowGroups/);
  });

  it('splits Allow* values with quote awareness and stops at the first Match line', () => {
    // A whitespace split would read the Server 2025 default as `"openssh` + `users"` and warn on every host.
    expect(s).toContain(`[regex]::Matches($value, '${ALLOW_TOKEN_PATTERN}')`);
    expect(s).not.toMatch(/Allow(Users|Groups)[^\n]*-split/);
    expect(s).toContain("if ($l -match '^\\s*Match\\s+') { break }");
  });

  it('tokenises quoted group names the way sshd_config does', () => {
    const tokens = (value: string) => Array.from(value.matchAll(new RegExp(ALLOW_TOKEN_PATTERN, 'g')), m => m[1] ?? m[2]);
    expect(tokens('administrators "openssh users"')).toEqual(['administrators', 'openssh users']);
    expect(tokens('alice bob@host "bosun user"')).toEqual(['alice', 'bob@host', 'bosun user']);
  });

  it('replaces or appends the key as asked', () => {
    expect(s).toContain('$replace = $true');
    expect(windowsShellAccountScript({ ...opts, replaceKeys: false })).toContain('$replace = $false');
  });

  it('quotes values safely', () => {
    const evil = windowsShellAccountScript({ ...opts, publicKey: "ssh-ed25519 AAAA host'; Remove-Item C:\\ -Recurse #" });
    expect(evil).toContain("$key = 'ssh-ed25519 AAAA host''; Remove-Item C:\\ -Recurse #'");
  });

  it('is ASCII only (PowerShell 5.1 reads a script without a BOM as ANSI)', () => {
    expect(/^[\x00-\x7f]*$/.test(s)).toBe(true);
    expect(/^[\x00-\x7f]*$/.test(WINDOWS_SHELL_VERIFY_COMMAND)).toBe(true);
  });
});

describe('parseWindowsShellVerification', () => {
  const clean = 'WHOAMI DESKTOP-1\\bosun-user\nADMIN False\nGROUPS DESKTOP-1\\None;Everyone;BUILTIN\\Users;NT AUTHORITY\\NETWORK\nHIGH False\nWRITE_WINDIR NO\nREAD_ADMIN_KEYS NO\n';

  it('accepts a standard user', () => {
    expect(parseWindowsShellVerification(clean, 'bosun-user')).toEqual({ ok: true, problems: [] });
    expect(parseWindowsShellVerification(clean.replace(/\n/g, '\r\n'), 'BOSUN-USER').ok).toBe(true);
  });

  it('flags administrators, admin-like groups (even deny-only), elevation, and write or read access', () => {
    const bad = (from: string, to: string) => parseWindowsShellVerification(clean.replace(from, to), 'bosun-user');
    expect(bad('ADMIN False', 'ADMIN True').problems.join(' ')).toMatch(/administrator/);
    expect(bad('BUILTIN\\Users', 'BUILTIN\\Administrators').problems.join(' ')).toMatch(/Administrators group/);
    expect(bad('BUILTIN\\Users', 'BUILTIN\\Backup Operators').ok).toBe(false);
    expect(bad('BUILTIN\\Users', 'S-1-5-32-544').ok).toBe(false);
    expect(bad('HIGH False', 'HIGH True').problems.join(' ')).toMatch(/High integrity/);
    expect(bad('WRITE_WINDIR NO', 'WRITE_WINDIR YES').problems.join(' ')).toMatch(/Windows folder/);
    expect(bad('READ_ADMIN_KEYS NO', 'READ_ADMIN_KEYS YES').problems.join(' ')).toMatch(/authorized keys/);
    expect(bad('DESKTOP-1\\bosun-user', 'DESKTOP-1\\bosun-svc').problems.join(' ')).toMatch(/not "bosun-user"/);
  });

  it('accepts a member of the built-in OpenSSH Users group (it grants no admin rights)', () => {
    const withSshGroup = clean.replace('BUILTIN\\Users', 'BUILTIN\\Users;BUILTIN\\OpenSSH Users');
    expect(parseWindowsShellVerification(withSshGroup, 'bosun-user')).toEqual({ ok: true, problems: [] });
    expect(WINDOWS_ADMIN_LIKE_SIDS).not.toContain('S-1-5-32-585');
    expect(WINDOWS_ADMIN_LIKE_NAMES).not.toContain('openssh users');
  });

  it('treats missing output as a problem: unknown is never safe', () => {
    const r = parseWindowsShellVerification('', 'bosun-user');
    expect(r.ok).toBe(false);
    expect(r.problems.length).toBeGreaterThanOrEqual(5);
  });

  it('the verify command prints every marker the parser reads', () => {
    for (const m of ['WHOAMI', 'ADMIN', 'GROUPS', 'HIGH', 'WRITE_WINDIR', 'READ_ADMIN_KEYS']) expect(WINDOWS_SHELL_VERIFY_COMMAND).toContain(m);
  });
});

// pwsh is not on every machine (CI has no PowerShell); a pwsh that cannot even start (no libicu) counts as absent.
const pwsh = (() => {
  const probe = spawnSync('pwsh', ['-NoLogo', '-NoProfile', '-NonInteractive', '-Command', 'exit 0'], {
    env: { ...process.env, DOTNET_SYSTEM_GLOBALIZATION_INVARIANT: '1' }, timeout: 20000,
  });
  return probe.status === 0 ? 'pwsh' : null;
})();

/** Run the real Allow* snippet against a config file, as the host would. */
function runAllowCheck(config: string, groups: string[], account = 'bosun-user'): string {
  const dir = mkdtempSync(join(tmpdir(), 'bosun-sshd-'));
  const cfg = join(dir, 'sshd_config');
  writeFileSync(cfg, config);
  // Run from a file, the way sshd sees the script Bosun sends (one parsed block): `-Command -` on a
  // multi-line block is unreliable on some pwsh builds.
  const ps1 = join(dir, 'check.ps1');
  writeFileSync(ps1, `$cfg = '${cfg.replace(/'/g, "''")}'
$acct = '${account}'
$myGroups = @(${groups.map(g => `'${g}'`).join(', ')})
${allowExclusionCheckScript()}`);
  try {
    const r = spawnSync(pwsh!, ['-NoLogo', '-NoProfile', '-NonInteractive', '-File', ps1], {
      encoding: 'utf8', timeout: 30000,
      env: { ...process.env, DOTNET_SYSTEM_GLOBALIZATION_INVARIANT: '1' },
    });
    expect(r.status).toBe(0);
    // pwsh on a non-tty still writes terminal control sequences; they are not part of the answer.
    return (r.stdout || '').replace(/\x1b\[[0-9;?]*[a-zA-Z]/g, '').trim();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

describe('AllowGroups/AllowUsers check', () => {
  const server2025 = 'AllowGroups administrators "openssh users"\n';

  it.skipIf(!pwsh)('does not warn on the Server 2025 default line once the account is in OpenSSH Users', () => {
    expect(runAllowCheck(server2025, ['Users', 'OpenSSH Users'])).toBe('');
  });

  it.skipIf(!pwsh)('warns on the Server 2025 default line when the account is not in OpenSSH Users', () => {
    expect(runAllowCheck(server2025, ['Users'])).toBe('BOSUN_ALLOW_EXCLUDES AllowGroups administrators "openssh users"');
  });

  it.skipIf(!pwsh)('understands AllowUsers, including quoted names and user@host', () => {
    expect(runAllowCheck('AllowUsers alice bosun-user\n', ['Users'])).toBe('');
    expect(runAllowCheck('AllowUsers alice bob@host\n', ['Users'])).toBe('BOSUN_ALLOW_EXCLUDES AllowUsers alice bob@host');
    expect(runAllowCheck('AllowUsers alice "bosun user"\n', ['Users'])).toBe('BOSUN_ALLOW_EXCLUDES AllowUsers alice "bosun user"');
  });

  it.skipIf(!pwsh)('ignores Allow* lines that belong to a Match block', () => {
    const cfg = 'Match Group administrators\n    AllowGroups administrators\n';
    expect(runAllowCheck(cfg, ['Users'])).toBe('');
  });
});
