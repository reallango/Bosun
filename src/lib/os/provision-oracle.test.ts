/**
 * The oracle for phase 5: every script rendered from an OS package file must be byte-identical to what the
 * legacy generator produces. The legacy code is not changed until phase 7, so it is the reference here.
 */
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { readOsFile } from './loader';
import { renderScript } from './provision-render';
import { sudoersScript, unlockScript } from '@/lib/ssh/provision-scripts';
import { linuxPruneScript, linuxRemoveScript, windowsRemoveScript, keyBody } from '@/lib/ssh/key-cleanup';
import { shellAccountScript, SHELL_VERIFY_COMMAND } from '@/lib/ssh/shell-account';
import { windowsShellAccountScript, WINDOWS_SHELL_VERIFY_COMMAND } from '@/lib/ssh/windows-shell-account';
import { pruneWindowsKeysScript } from '@/lib/ssh/windows-keys';
import { execScript, UTF8_OUTPUT, SCRIPT_END_MARKER } from '@/lib/collect/windows';
import { setupServiceAccount as windowsSetupServiceAccount } from './provision-windows';

const h = vi.hoisted(() => ({ calls: [] as unknown[] }));

vi.mock('@/lib/ssh/admin-exec', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/ssh/admin-exec')>();
  return {
    ...actual,
    sshExec: async (_config: unknown, command: unknown) => {
      h.calls.push(command);
      if (h.calls.length === 1) return { stdout: 'CREATED\nREADY', stderr: '', exitCode: 0 };
      return { stdout: 'OK', stderr: '', exitCode: 0 };
    },
  };
});

const file = (id: 'linux' | 'windows', name: string) => readOsFile(id, `provision/${name}`);
const render = (id: 'linux' | 'windows', name: string, values: Record<string, unknown>) => renderScript(file(id, name), values);

/** The inline Linux scripts, copied from the legacy setupServiceAccount body. */
const legacyInstallKey = (account: string, publicKey: string) =>
  `d=/home/${account}/.ssh; ak="$d/authorized_keys"; KEY='${publicKey}'; `
  + `mkdir -p "$d" && touch "$ak" && { grep -qxF -- "$KEY" "$ak" || echo "$KEY" >> "$ak"; } `
  + `&& chmod 700 "$d" && chmod 600 "$ak" && chown -R ${account}:${account} "$d"`;
const legacyDockerGroup = (account: string) => `getent group docker >/dev/null 2>&1 || exit 3; usermod -aG docker ${account}`;
const legacyCreate = (account: string, password: string, isRoot: boolean, adminGroup: string) => {
  const groupFlag = adminGroup ? `-G ${adminGroup} ` : '';
  const escaped = password.replace(/'/g, "'\\''");
  return isRoot
    ? `useradd -m -s /bin/bash ${groupFlag}${account}`
    : `echo '${escaped}' | sudo -S useradd -m -s /bin/bash ${groupFlag}${account}`;
};

interface Input {
  account: string;
  shellAccount: string;
  privilegedAccount: string;
  publicKey: string;
  adminPassword: string;
  replaceKeys: boolean;
  requireKeep: boolean;
  bodies: string[];
  adminGroup: string;
  adminIsRoot: boolean;
}

const inputs: Input[] = [
  {
    account: 'bosun-svc', shellAccount: 'bosun-user', privilegedAccount: 'bosun-svc',
    publicKey: 'ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIBosunKeyBodyForTests0123456789 bosun-svc@test',
    adminPassword: "p'ass", replaceKeys: true, requireKeep: true,
    bodies: ['AAAAC3NzaC1lZDI1NTE5AAAAIOldKeyBodyForTests0123456789', 'AAAAB3NzaC1yc2EAAAADAQABAAABgOldRsaKeyBody0123456789'],
    adminGroup: 'sudo', adminIsRoot: false,
  },
  {
    account: 'Bosun.Service_9-x', shellAccount: 'a_1-z', privilegedAccount: 'Bosun.Service_9-x',
    publicKey: 'ssh-rsa AAAAB3NzaC1yc2EAAAADAQABAAABgQCUnusualKeyBody0123456789 a comment with spaces',
    adminPassword: 'simple', replaceKeys: false, requireKeep: false,
    bodies: ['AAAAB3NzaC1yc2EAAAADAQABAAABgQCUnusualKeyBody0123456789'],
    adminGroup: 'wheel', adminIsRoot: true,
  },
  {
    account: 'a', shellAccount: 'b', privilegedAccount: 'a',
    publicKey: 'ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIShortKeyBody0123456789',
    adminPassword: "quo'te'ed", replaceKeys: true, requireKeep: true,
    bodies: [], adminGroup: '', adminIsRoot: false,
  },
];

describe('Linux package scripts are byte-identical to the legacy generators', () => {
  it.each(inputs)('every Linux step matches for $account', input => {
    expect(render('linux', 'service-sudoers.sh', { account: input.account })).toBe(sudoersScript(input.account));
    expect(render('linux', 'service-unlock.sh', { account: input.account })).toBe(unlockScript(input.account));
    expect(render('linux', 'key-prune.sh', {
      account: input.account, publicKeyBody: keyBody(input.publicKey), label: `${input.account}-label`, accountSuffix: `-${input.account}`,
    })).toBe(linuxPruneScript({ account: input.account, label: `${input.account}-label`, publicKey: input.publicKey }));
    expect(render('linux', 'key-remove.sh', {
      account: input.account, publicKeyBody: keyBody(input.publicKey), bodies: input.bodies, requireKeep: input.requireKeep,
    })).toBe(linuxRemoveScript({ account: input.account, publicKey: input.publicKey, bodies: input.bodies, requireKeep: input.requireKeep }));
    expect(render('linux', 'shell-account.sh', {
      shellAccount: input.shellAccount, privilegedAccount: input.privilegedAccount, publicKey: input.publicKey, replaceKeys: input.replaceKeys,
    })).toBe(shellAccountScript({
      account: input.shellAccount, privilegedAccount: input.privilegedAccount, publicKey: input.publicKey, replaceKeys: input.replaceKeys,
    }));
    expect(render('linux', 'service-install-key.sh', { account: input.account, publicKey: input.publicKey }))
      .toBe(legacyInstallKey(input.account, input.publicKey));
    expect(render('linux', 'service-docker-group.sh', { account: input.account })).toBe(legacyDockerGroup(input.account));
    expect(render('linux', 'service-create.sh', {
      account: input.account, adminPassword: input.adminPassword, adminIsRoot: input.adminIsRoot,
      groupFlag: input.adminGroup ? `-G ${input.adminGroup} ` : '',
    })).toBe(legacyCreate(input.account, input.adminPassword, input.adminIsRoot, input.adminGroup));
  });

  it('keeps the fixed Linux commands', () => {
    expect(render('linux', 'connect-test.sh', {})).toBe('echo "connected"');
    expect(render('linux', 'keys-connect-test.sh', {})).toBe('echo connected');
    expect(render('linux', 'service-key-test.sh', {})).toBe('true');
    expect(render('linux', 'service-admin-group.sh', {})).toBe('getent group sudo >/dev/null 2>&1 && echo sudo || { getent group wheel >/dev/null 2>&1 && echo wheel; }');
    expect(render('linux', 'service-account-check.sh', { account: 'bosun-svc' })).toBe('id bosun-svc 2>/dev/null && echo EXISTS || echo MISSING');
    expect(render('linux', 'shell-verify.sh', {})).toBe(SHELL_VERIFY_COMMAND);
  });
});

describe('Windows package scripts are byte-identical to the legacy generators', () => {
  beforeEach(() => { h.calls = []; });

  async function legacyServiceScripts(input: Input) {
    h.calls = [];
    const result = await windowsSetupServiceAccount(
      { host: 'win.test', port: 22, username: 'Administrator', password: input.adminPassword },
      input.account,
      input.adminPassword,
      input.publicKey,
    );
    expect(result.error).toBeUndefined();
    // execScript frames the script: the UTF-8 switch in front, the launcher's end marker behind.
    const suffix = `\n${SCRIPT_END_MARKER}\n`;
    const scripts = h.calls.map(command => {
      const stdin = typeof command === 'string' ? command : (command as { stdin: string }).stdin;
      const text = stdin.startsWith(UTF8_OUTPUT) ? stdin.slice(UTF8_OUTPUT.length) : stdin;
      return text.endsWith(suffix) ? text.slice(0, -suffix.length) : text;
    });
    expect(scripts).toHaveLength(3);
    return { accountScript: scripts[0], keyScript: scripts[1], passwordAuthScript: scripts[2] };
  }

  it.each(inputs)('every Windows step matches for $account', async input => {
    const legacy = await legacyServiceScripts(input);
    expect(render('windows', 'service-account.ps1', { account: input.account, adminPassword: input.adminPassword })).toBe(legacy.accountScript);
    expect(render('windows', 'service-install-key.ps1', { publicKey: input.publicKey })).toBe(legacy.keyScript);
    expect(render('windows', 'service-password-auth.ps1', {})).toBe(legacy.passwordAuthScript);

    expect(render('windows', 'shell-account.ps1', {
      account: input.shellAccount, publicKey: input.publicKey, replaceKeys: input.replaceKeys,
    })).toBe(windowsShellAccountScript({ account: input.shellAccount, publicKey: input.publicKey, replaceKeys: input.replaceKeys }));
    expect(render('windows', 'key-prune.ps1', {
      publicKey: input.publicKey, label: `${input.account}-label`, accountSuffix: `-${input.account}`,
    })).toBe(pruneWindowsKeysScript({ account: input.account, label: `${input.account}-label`, publicKey: input.publicKey }));
    expect(render('windows', 'key-remove.ps1', {
      publicKeyBody: keyBody(input.publicKey), bodies: input.bodies,
    })).toBe(windowsRemoveScript({ publicKey: input.publicKey, bodies: input.bodies }));
  });

  it('keeps the fixed Windows commands', () => {
    expect(render('windows', 'connect-test.ps1', {})).toBe('Write-Output connected');
    expect(render('windows', 'service-key-test.ps1', {})).toBe('Write-Output connected');
    expect(render('windows', 'shell-verify.ps1', {})).toBe(WINDOWS_SHELL_VERIFY_COMMAND);
    expect(execScript(render('windows', 'connect-test.ps1', {}))).toEqual(execScript('Write-Output connected'));
  });
});
