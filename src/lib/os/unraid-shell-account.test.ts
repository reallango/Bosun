/**
 * os/unraid/provision/shell-account.sh runs for real with `sh`, against a sandbox that looks like an Unraid host:
 * /etc and /boot are ordinary folders under BOSUN_ROOT, and `useradd`, `usermod`, `gpasswd`, `getent`, `id`, `chown`
 * and `sshd` are small shell stubs on PATH that read and write that sandbox. The sandbox starts with the parts of
 * Unraid 7.4.1 that matter here: `AllowUsers root`, `PermitRootLogin yes`, a trailing `Match Group root`, /boot as
 * the only persistent place, and a `go` file that ends with the emhttp line.
 *
 * NOT a substitute for the throwaway Unraid VM: no real sshd, no vfat, no reboot.
 */
import { afterEach, describe, expect, it } from 'vitest';
import fs from 'fs';
import path from 'path';
import { spawnSync } from 'child_process';
import { readOsFile } from './loader';
import { renderScript } from './provision-render';
import {
  UNRAID_GO, UNRAID_SSHD, cleanupSandboxes, homeOf, lines, makeSandbox, passwdLine, run, shellPath, type Sandbox,
} from './unraid-account-sandbox';

const KEY = 'ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIBosunTestKey000000000000000000000000 bosun-test';
const OTHER_KEY = 'ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIOtherKey11111111111111111111111111 other';
const ACCOUNT = 'bosun-user';

afterEach(cleanupSandboxes);

/** The package script as provisioning renders it, with the values core passes for the shell account step. */
function shellAccountScript(opts: { replaceKeys?: boolean; publicKey?: string } = {}): string {
  return renderScript(readOsFile('unraid', 'provision/shell-account.sh'), {
    shellAccount: ACCOUNT,
    privilegedAccount: 'root',
    publicKey: opts.publicKey ?? KEY,
    replaceKeys: opts.replaceKeys ?? true,
  });
}

describe('Unraid shell account: fresh host', () => {
  it('creates the account in RAM, records it on /boot, edits sshd and installs the boot hook', () => {
    const sb = makeSandbox();
    const r = run(sb, shellAccountScript());
    expect(r.stderr).toBe('');
    expect(r.status).toBe(0);
    expect(r.stdout).toContain('BOSUN_SHELL_OK');
    expect(r.stdout).toContain('BOSUN_SSHD_RESTRICTED');
    expect(r.stdout).toContain('BOSUN_UNRAID_PERSISTED');

    // The account: first free uid from 1001, bash, home in RAM, in the shares group, no password.
    expect(passwdLine(sb, ACCOUNT)).toBe(`${ACCOUNT}:x:1001:100::${homeOf(sb)}:${shellPath()}`);
    expect(sb.file('log/calls')).toContain(`usermod ${ACCOUNT}`);
    expect(sb.file('log/calls')).toContain(`useradd ${ACCOUNT} uid=1001 grp=users extra= home=${homeOf(sb)} shell=${shellPath()}`);
    expect(sb.file(`home/${ACCOUNT}/.ssh/authorized_keys`)).toBe(`${KEY}\n`);
    expect(fs.statSync(path.join(sb.root, `home/${ACCOUNT}/.ssh/authorized_keys`)).mode & 0o777).toBe(0o600);
    expect(fs.statSync(path.join(sb.root, `home/${ACCOUNT}/.ssh`)).mode & 0o777).toBe(0o700);

    // The record on the flash.
    expect(sb.file(`boot/config/bosun/shell-account/${ACCOUNT}.conf`))
      .toBe(`user=${ACCOUNT}\nuid=1001\ngroup=users\nshell=${shellPath()}\n`);
    expect(sb.file(`boot/config/bosun/shell-account/${ACCOUNT}.authorized_keys`)).toBe(`${KEY}\n`);
    expect(sb.file('boot/config/bosun/restore-accounts.sh')).toContain('bosun_restore_main');

    // sshd: the account is allowed, the forwarding block is last, root is still allowed.
    const sshd = sb.file('etc/ssh/sshd_config');
    expect(sshd).toContain('AllowUsers root bosun-user\n');
    expect(sshd).toContain('Match Group root');
    expect(sshd.trimEnd().endsWith('# BOSUN-SHELL-END bosun-user')).toBe(true);
    expect(sshd).toContain(`Match User ${ACCOUNT}\n    AllowTcpForwarding no\n`);
    expect(sshd.match(/^AllowUsers /gm)).toHaveLength(1);
    expect(sshd.match(new RegExp(`^Match User ${ACCOUNT}$`, 'gm'))).toHaveLength(1);
    expect(sb.exists('log/reloaded')).toBe(true);

    // The boot hook, before emhttp, and the one-time backup.
    expect(sb.file('boot/config/go')).toBe(
      '#!/bin/bash\n# Start the Management Utility\n'
      + '# BOSUN-ACCOUNTS-BEGIN\n'
      + '# Recreate the Bosun accounts recorded in /boot/config/bosun (shell-account and service-account).\n'
      + 'if [ -f /boot/config/bosun/restore-accounts.sh ]; then /bin/sh /boot/config/bosun/restore-accounts.sh >/dev/null 2>&1; fi\n'
      + '# BOSUN-ACCOUNTS-END\n'
      + '/usr/local/sbin/emhttp &\n',
    );
    expect(sb.file('boot/config/bosun/go.orig')).toBe(UNRAID_GO);
  });

  it('is idempotent: a second run changes no file it already wrote', () => {
    const sb = makeSandbox();
    expect(run(sb, shellAccountScript()).status).toBe(0);
    const first = {
      go: sb.file('boot/config/go'),
      sshd: sb.file('etc/ssh/sshd_config'),
      conf: sb.file(`boot/config/bosun/shell-account/${ACCOUNT}.conf`),
      backup: sb.file('boot/config/bosun/go.orig'),
    };
    const again = run(sb, shellAccountScript());
    expect(again.status).toBe(0);
    expect(again.stdout).toContain('BOSUN_SHELL_OK');
    expect(sb.file('boot/config/go')).toBe(first.go);
    expect(sb.file('etc/ssh/sshd_config')).toBe(first.sshd);
    expect(sb.file(`boot/config/bosun/shell-account/${ACCOUNT}.conf`)).toBe(first.conf);
    expect(sb.file('boot/config/bosun/go.orig')).toBe(first.backup);
    expect(lines(sb.file('etc/ssh/sshd_config')).filter(l => l.startsWith('AllowUsers '))).toHaveLength(1);
    expect(lines(sb.file('boot/config/go')).filter(l => l === '# BOSUN-ACCOUNTS-BEGIN')).toHaveLength(1);
    expect(passwdLine(sb, ACCOUNT)).toBe(`${ACCOUNT}:x:1001:100::${homeOf(sb)}:${shellPath()}`);
  });

  it('replaces the key with replaceKeys and adds it without', () => {
    const sb = makeSandbox();
    expect(run(sb, shellAccountScript({ replaceKeys: false, publicKey: KEY })).status).toBe(0);
    expect(run(sb, shellAccountScript({ replaceKeys: false, publicKey: OTHER_KEY })).status).toBe(0);
    expect(sb.file(`home/${ACCOUNT}/.ssh/authorized_keys`)).toBe(`${KEY}\n${OTHER_KEY}\n`);
    expect(sb.file(`boot/config/bosun/shell-account/${ACCOUNT}.authorized_keys`)).toBe(`${KEY}\n${OTHER_KEY}\n`);
    expect(run(sb, shellAccountScript({ replaceKeys: true, publicKey: OTHER_KEY })).status).toBe(0);
    expect(sb.file(`home/${ACCOUNT}/.ssh/authorized_keys`)).toBe(`${OTHER_KEY}\n`);
    expect(sb.file(`boot/config/bosun/shell-account/${ACCOUNT}.authorized_keys`)).toBe(`${OTHER_KEY}\n`);
  });

  it('keeps an existing account and its uid instead of creating a second one', () => {
    const sb = makeSandbox({
      passwd: 'root:x:0:0:root:/root:/bin/bash\nbosun-user:x:1005:100::/home/bosun-user:/bin/sh\n',
    });
    expect(run(sb, shellAccountScript()).status).toBe(0);
    expect(passwdLine(sb, ACCOUNT)).toBe(`${ACCOUNT}:x:1005:100::${homeOf(sb)}:${shellPath()}`);
    expect(sb.file('log/calls')).not.toContain('useradd');
    expect(sb.file(`boot/config/bosun/shell-account/${ACCOUNT}.conf`)).toContain('uid=1005');
    expect(sb.file(`home/${ACCOUNT}/.ssh/authorized_keys`)).toBe(`${KEY}\n`);
  });

  it('drops admin-like group memberships, keeping the shares group', () => {
    const sb = makeSandbox({
      passwd: 'root:x:0:0:root:/root:/bin/bash\nbosun-user:x:1001:100::/home/bosun-user:/bin/sh\n',
      group: 'root:x:0:\nusers:x:100:bosun-user\ndocker:x:281:bosun-user\nsudo:x:10:bosun-user\nwheel:x:10:\n',
    });
    expect(run(sb, shellAccountScript()).status).toBe(0);
    const group = sb.file('etc/group');
    expect(group).toContain('docker:x:281:\n');
    expect(group).toContain('sudo:x:10:\n');
    expect(group).toContain('users:x:100:bosun-user\n');
    expect(sb.file('log/calls')).toContain(`gpasswd -d ${ACCOUNT} docker`);
  });
});

describe('Unraid shell account: the account shell', () => {
  it('falls back to /bin/sh when bash is not installed', () => {
    const sb = makeSandbox();
    const r = run(sb, shellAccountScript(), { BOSUN_ACCOUNT_SHELL: '/bin/sh' });
    expect(r.status).toBe(0);
    expect(passwdLine(sb, ACCOUNT)).toBe(`${ACCOUNT}:x:1001:100::${homeOf(sb)}:/bin/sh`);
    expect(sb.file(`boot/config/bosun/shell-account/${ACCOUNT}.conf`)).toContain('shell=/bin/sh\n');
    expect(sb.file('log/calls')).toContain('shell=/bin/sh');
  });
});

describe('Unraid shell account: both shells', () => {
  // Unraid's /bin/sh is bash; the image that builds Bosun ships BusyBox sh only, so this is skipped there.
  it.skipIf(!fs.existsSync('/bin/bash'))('runs under bash (Unraid\'s /bin/sh) as well as sh', () => {
    const sb = makeSandbox();
    const r = spawnSync('/bin/bash', ['-c', shellAccountScript()], {
      env: { ...sb.env, BOSUN_SSHD_RELOAD: '' } as NodeJS.ProcessEnv,
      encoding: 'utf8',
      timeout: 60000,
    });
    expect(r.stderr).toBe('');
    expect(r.status).toBe(0);
    expect(r.stdout).toContain('BOSUN_SHELL_OK');
    expect(r.stdout).toContain('BOSUN_UNRAID_PERSISTED');
    expect(passwdLine(sb, ACCOUNT)).toBe(`${ACCOUNT}:x:1001:100::${homeOf(sb)}:${shellPath()}`);
    expect(sb.file('etc/ssh/sshd_config')).toContain('AllowUsers root bosun-user\n');
    expect(sb.file('boot/config/go')).toContain('# BOSUN-ACCOUNTS-BEGIN');
  });
});

describe('Unraid shell account: the go file', () => {
  it('inserts the hook before emhttp and leaves a manual BOSUN-BEGIN block alone', () => {
    const manual = [
      '#!/bin/bash',
      '# Start the Management Utility',
      '# BOSUN-BEGIN',
      'bash /boot/config/bosun/provision.sh',
      '# BOSUN-END',
      '/usr/local/sbin/emhttp &',
      '',
    ].join('\n');
    const sb = makeSandbox({ go: manual });
    fs.chmodSync(path.join(sb.root, 'boot/config/go'), 0o700);
    expect(run(sb, shellAccountScript()).status).toBe(0);
    // The go file's mode is preserved (it is rewritten in place, never replaced).
    expect(fs.statSync(path.join(sb.root, 'boot/config/go')).mode & 0o777).toBe(0o700);
    const go = sb.file('boot/config/go');
    expect(go).toContain('# BOSUN-BEGIN\nbash /boot/config/bosun/provision.sh\n# BOSUN-END\n');
    expect(lines(go).filter(l => l === '# BOSUN-ACCOUNTS-BEGIN')).toHaveLength(1);
    const linesOfGo = lines(go);
    const hook = linesOfGo.indexOf('# BOSUN-ACCOUNTS-BEGIN');
    expect(linesOfGo[hook + 3]).toBe('# BOSUN-ACCOUNTS-END');
    expect(linesOfGo[hook + 4]).toBe('/usr/local/sbin/emhttp &');
    expect(sb.file('boot/config/bosun/go.orig')).toBe(manual);

    // A second run rewrites the same file and never replaces the backup.
    expect(run(sb, shellAccountScript()).status).toBe(0);
    expect(sb.file('boot/config/go')).toBe(go);
    expect(sb.file('boot/config/bosun/go.orig')).toBe(manual);
  });

  it('appends the hook when the go file has no emhttp line', () => {
    const sb = makeSandbox({ go: '#!/bin/bash\necho custom boot\n' });
    expect(run(sb, shellAccountScript()).status).toBe(0);
    const go = sb.file('boot/config/go');
    expect(go.startsWith('#!/bin/bash\necho custom boot\n# BOSUN-ACCOUNTS-BEGIN\n')).toBe(true);
    expect(go.trimEnd().endsWith('# BOSUN-ACCOUNTS-END')).toBe(true);
    expect(sb.file('boot/config/bosun/go.orig')).toBe('#!/bin/bash\necho custom boot\n');
  });

  it('refuses to run when the go file is missing, and says why', () => {
    const sb = makeSandbox({ go: null });
    const r = run(sb, shellAccountScript());
    expect(r.status).toBe(16);
    expect(r.stderr).toContain('/boot/config/go not found');
    expect(r.stdout).not.toContain('BOSUN_SHELL_OK');
  });
});

describe('Unraid shell account: sshd validation and rollback', () => {
  it('restores sshd_config exactly when sshd -t rejects the edit', () => {
    const sb = makeSandbox();
    sb.write('sshd-fail', '1');
    const r = run(sb, shellAccountScript());
    expect(r.status).toBe(0);
    expect(r.stdout).toContain('BOSUN_SSHD_UNCHANGED');
    expect(r.stdout).not.toContain('BOSUN_SSHD_RESTRICTED');
    expect(r.stdout).toContain('BOSUN_SHELL_OK');
    expect(sb.file('etc/ssh/sshd_config')).toBe(UNRAID_SSHD);
    // The account and the boot hook are still there: the run does not lose the account over a bad sshd edit.
    expect(passwdLine(sb, ACCOUNT)).toContain(homeOf(sb));
    expect(sb.exists('boot/config/bosun/restore-accounts.sh')).toBe(true);
  });

  it('does not touch a config that has no AllowUsers line (no way to lock other accounts out)', () => {
    const sb = makeSandbox({ sshd: 'PermitRootLogin yes\nMatch Group root\n    AllowTcpForwarding yes\n' });
    const r = run(sb, shellAccountScript());
    expect(r.status).toBe(0);
    expect(r.stdout).toContain('BOSUN_SSHD_RESTRICTED');
    const sshd = sb.file('etc/ssh/sshd_config');
    expect(sshd).not.toContain('AllowUsers');
    expect(sshd).toContain(`Match User ${ACCOUNT}`);
  });

  it('keeps the other users already listed in AllowUsers', () => {
    const sb = makeSandbox({ sshd: 'AllowUsers root backup\nMatch Group root\n' });
    expect(run(sb, shellAccountScript()).status).toBe(0);
    expect(sb.file('etc/ssh/sshd_config')).toContain('AllowUsers root backup bosun-user\n');
  });
});

describe('Unraid shell account: the restore script', () => {
  const reboot = (sb: Sandbox) => {
    sb.write('etc/passwd', 'root:x:0:0:root:/root:/bin/bash\n');
    sb.write('etc/group', 'root:x:0:\nusers:x:100:\ndocker:x:281:\n');
    sb.write('etc/ssh/sshd_config', UNRAID_SSHD);
    fs.rmSync(path.join(sb.root, `home/${ACCOUNT}`), { recursive: true, force: true });
    fs.rmSync(path.join(sb.root, 'log/reloaded'), { force: true });
    fs.rmSync(path.join(sb.root, 'log/calls'), { force: true });
  };

  it('rebuilds the account from /boot after a simulated reboot, twice without harm', () => {
    const sb = makeSandbox();
    expect(run(sb, shellAccountScript()).status).toBe(0);
    reboot(sb);
    expect(passwdLine(sb, ACCOUNT)).toBe('');

    const r = run(sb, '/bin/sh "$BOSUN_ROOT/boot/config/bosun/restore-accounts.sh"');
    expect(r.status).toBe(0);
    expect(passwdLine(sb, ACCOUNT)).toBe(`${ACCOUNT}:x:1001:100::${homeOf(sb)}:${shellPath()}`);
    expect(sb.file(`home/${ACCOUNT}/.ssh/authorized_keys`)).toBe(`${KEY}\n`);
    expect(fs.statSync(path.join(sb.root, `home/${ACCOUNT}/.ssh/authorized_keys`)).mode & 0o777).toBe(0o600);
    expect(sb.file('etc/ssh/sshd_config')).toContain('AllowUsers root bosun-user\n');
    expect(sb.file('etc/ssh/sshd_config')).toContain(`Match User ${ACCOUNT}`);
    expect(sb.exists('log/reloaded')).toBe(true);
    expect(sb.file('var/log/bosun-accounts.log')).toContain(`restored ${ACCOUNT}`);

    const second = run(sb, '/bin/sh "$BOSUN_ROOT/boot/config/bosun/restore-accounts.sh"');
    expect(second.status).toBe(0);
    expect(passwdLine(sb, ACCOUNT)).toBe(`${ACCOUNT}:x:1001:100::${homeOf(sb)}:${shellPath()}`);
    expect(lines(sb.file('etc/ssh/sshd_config')).filter(l => l.startsWith('AllowUsers '))).toHaveLength(1);
    expect(lines(sb.file('etc/ssh/sshd_config')).filter(l => l === `Match User ${ACCOUNT}`)).toHaveLength(1);
  });

  it('logs and carries on when the record folder is empty, and never fails the boot script', () => {
    const sb = makeSandbox();
    expect(run(sb, shellAccountScript()).status).toBe(0);
    for (const file of fs.readdirSync(path.join(sb.root, 'boot/config/bosun/shell-account'))) {
      fs.rmSync(path.join(sb.root, 'boot/config/bosun/shell-account', file));
    }
    const r = run(sb, '/bin/sh "$BOSUN_ROOT/boot/config/bosun/restore-accounts.sh"');
    expect(r.status).toBe(0);
    expect(r.stdout).toBe('');
    expect(sb.file('var/log/bosun-accounts.log')).toContain('restore: no accounts');
  });

  it('leaves sshd_config unchanged when sshd -t rejects the rebuilt configuration', () => {
    const sb = makeSandbox();
    expect(run(sb, shellAccountScript()).status).toBe(0);
    reboot(sb);
    sb.write('sshd-fail', '1');
    const r = run(sb, '/bin/sh "$BOSUN_ROOT/boot/config/bosun/restore-accounts.sh"');
    expect(r.status).toBe(0);
    expect(sb.file('etc/ssh/sshd_config')).toBe(UNRAID_SSHD);
    expect(sb.file('var/log/bosun-accounts.log')).toContain('restored');
    expect(passwdLine(sb, ACCOUNT)).toContain(homeOf(sb));
  });
});

describe('Unraid shell account: removal', () => {
  const removeScript = () => fs.readFileSync(path.join(process.cwd(), 'os/unraid/provision/shell-account-remove.sh'), 'utf8');

  it('removes the account, the record, the sshd entries and (as the last account) the boot hook', () => {
    const sb = makeSandbox();
    expect(run(sb, shellAccountScript()).status).toBe(0);
    const r = run(sb, removeScript(), { BOSUN_SHELL_ACCOUNT: ACCOUNT });
    expect(r.status).toBe(0);
    expect(r.stdout).toContain('BOSUN_SHELL_REMOVED');
    expect(passwdLine(sb, ACCOUNT)).toBe('');
    expect(sb.exists(`home/${ACCOUNT}`)).toBe(false);
    expect(sb.exists(`boot/config/bosun/shell-account/${ACCOUNT}.conf`)).toBe(false);
    expect(sb.exists(`boot/config/bosun/shell-account/${ACCOUNT}.authorized_keys`)).toBe(false);
    const sshd = sb.file('etc/ssh/sshd_config');
    expect(sshd).toContain('AllowUsers root\n');
    expect(sshd).not.toContain(ACCOUNT);
    expect(sb.file('boot/config/go')).toBe(UNRAID_GO);
    expect(sb.file('boot/config/bosun/go.orig')).toBe(UNRAID_GO);
  });

  it('says so when there is nothing to remove', () => {
    const sb = makeSandbox();
    const r = run(sb, removeScript(), { BOSUN_SHELL_ACCOUNT: ACCOUNT });
    expect(r.status).toBe(0);
    expect(r.stdout).toContain('BOSUN_SHELL_ABSENT');
  });
});
