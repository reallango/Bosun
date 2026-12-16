/**
 * The Unraid service account: the same non-root account as on Linux (bosun-svc, passwordless sudo through wheel, the
 * docker group, key only), made to survive Unraid's RAM filesystem by recording it in /boot/config/bosun and
 * reinstalling it at every boot.
 *
 * The real package scripts run with `sh` against the shared sandbox (see unraid-account-sandbox.ts). NOT a substitute
 * for the throwaway Unraid VM: no real sshd, no vfat, no reboot.
 */
import { afterEach, describe, expect, it } from 'vitest';
import { spawnSync } from 'child_process';
import fs from 'fs';
import path from 'path';
import { readOsFile } from './loader';
import { renderScript } from './provision-render';
import {
  UNRAID_GO, UNRAID_SSHD, cleanupSandboxes, homeOf, lines, makeSandbox, passwdLine, rootHomeOf, run, shellPath,
  type Sandbox,
} from './unraid-account-sandbox';

const KEY = 'ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIBosunSvcKey0000000000000000000000000 bosun-test';
const KEY_BODY = 'AAAAC3NzaC1lZDI1NTE5AAAAIBosunSvcKey0000000000000000000000000';
const SVC = 'bosun-svc';
const SHELL = 'bosun-user';

afterEach(cleanupSandboxes);

/** visudo and sudo: the sandbox has neither, and a rule that fails validation must never be installed. */
function addSudoStubs(sb: Sandbox) {
  sb.write('bin/visudo', `#!/bin/sh
echo "visudo $*" >> "$BOSUN_ROOT/log/calls"
for a in "$@"; do case "$a" in -c*) ;; esac; done
[ -f "$BOSUN_ROOT/visudo-fail" ] && exit 1
f=''; prev=''
for a in "$@"; do [ "$prev" = "-f" ] && f=$a; prev=$a; done
[ -n "$f" ] && grep -q BROKEN "$f" && exit 1
exit 0`);
  sb.write('bin/sudo', `#!/bin/sh
echo "sudo $*" >> "$BOSUN_ROOT/log/calls"
[ -f "$BOSUN_ROOT/sudo-fail" ] && exit 1
exit 0`);
  for (const name of ['visudo', 'sudo']) fs.chmodSync(path.join(sb.root, 'bin', name), 0o755);
}

/** Every service-account script, rendered with the values core passes for that step. */
function serviceScripts(publicKey = KEY, replaceKeys = true) {
  const values = {
    account: SVC, serviceAccount: SVC, privilegedAccount: SVC, shellAccount: SHELL,
    publicKey, publicKeyBody: KEY_BODY, adminUser: 'root', adminIsRoot: true, adminPassword: 'pw',
    adminGroup: 'wheel', groupFlag: '-G wheel ', hostname: 'host', port: 22,
    replaceKeys, requireKeep: true, label: `host-${SVC}`, accountSuffix: `-${SVC}`,
  };
  const render = (file: string) => renderScript(readOsFile('unraid', file), values);
  return {
    create: render('provision/service-create.sh'),
    unlock: render('provision/service-unlock.sh'),
    docker: render('provision/service-docker-group.sh'),
    sudoers: render('provision/service-sudoers.sh'),
    key: render('provision/service-install-key.sh'),
  };
}

/** The manifest order: create, unlock, docker group, sudoers, key. */
function provisionService(sb: Sandbox, publicKey = KEY) {
  const scripts = serviceScripts(publicKey);
  const results = {
    create: run(sb, scripts.create),
    unlock: run(sb, scripts.unlock),
    docker: run(sb, scripts.docker),
    sudoers: run(sb, scripts.sudoers),
    key: run(sb, scripts.key),
  };
  return results;
}

const confOf = (sb: Sandbox, user = SVC) => sb.file(`boot/config/bosun/service-account/${user}.conf`);

describe('Unraid service account: fresh host', () => {
  it('creates bosun-svc with wheel and docker, saves the account, key and sudo rule, and hooks the boot', () => {
    const sb = makeSandbox();
    addSudoStubs(sb);
    const r = provisionService(sb);

    for (const [name, result] of Object.entries(r)) expect(result.stderr, name).toBe('');
    for (const [name, result] of Object.entries(r)) expect(result.status, name).toBe(0);

    // The account: uid from useradd, primary group users (gid 100), bash when the host has it, home in RAM.
    const passwd = passwdLine(sb, SVC);
    expect(passwd).toContain(`:100:`);
    expect(passwd).toBe(`${SVC}:x:1000:100::${homeOf(sb, SVC)}:${shellPath()}`);
    expect(sb.file('log/calls')).toContain(`useradd ${SVC} uid= grp= extra=wheel home= shell=${shellPath()}`);
    expect(sb.file('log/calls')).toContain(`usermod ${SVC}`);
    expect(sb.file('log/calls')).toContain(`usermod ${SVC} home= shell= addgrp=docker`);
    // Admin groups are NOT stripped from the service account (unlike the shell account).
    expect(sb.file('log/calls')).not.toContain(`gpasswd -d ${SVC}`);

    // The key: 700/600 under the account's home, owned by it.
    expect(sb.file(`home/${SVC}/.ssh/authorized_keys`)).toBe(`${KEY}\n`);
    expect(fs.statSync(path.join(sb.root, `home/${SVC}/.ssh`)).mode & 0o777).toBe(0o700);
    expect(fs.statSync(path.join(sb.root, `home/${SVC}/.ssh/authorized_keys`)).mode & 0o777).toBe(0o600);

    // The sudo rule, checked by visudo before it is installed, and copied to the flash.
    expect(sb.file('etc/sudoers.d/zz-bosun-bosun-svc')).toBe(`${SVC} ALL=(ALL) NOPASSWD:ALL\n`);
    expect(fs.statSync(path.join(sb.root, 'etc/sudoers.d/zz-bosun-bosun-svc')).mode & 0o777).toBe(0o440);
    expect(r.sudoers.stdout).toContain('BOSUN_SUDOERS_PERSISTED');
    expect(sb.file(`boot/config/bosun/service-account/${SVC}.sudoers`)).toBe(`${SVC} ALL=(ALL) NOPASSWD:ALL\n`);

    // The flash record: kind, user, uid, primary group, shell and the groups that exist here.
    expect(confOf(sb)).toBe(`kind=service\nuser=${SVC}\nuid=1000\ngroup=users\nshell=${shellPath()}\ngroups=wheel,docker\n`);
    expect(sb.file(`boot/config/bosun/service-account/${SVC}.authorized_keys`)).toBe(`${KEY}\n`);

    // sshd accepts the account now, and the boot hook is in place.
    expect(lines(sb.file('etc/ssh/sshd_config')).filter(l => l.startsWith('AllowUsers'))).toEqual(['AllowUsers root bosun-svc']);
    expect(r.key.stdout).toContain('BOSUN_SSHD_ADDED');
    expect(r.key.stdout).toContain('BOSUN_UNRAID_PERSISTED');
    expect(sb.file('boot/config/bosun/restore-accounts.sh')).toContain('bosun_restore_main');
    expect(sb.file('boot/config/go')).toBe(UNRAID_GO.replace(
      '/usr/local/sbin/emhttp &\n',
      '# BOSUN-ACCOUNTS-BEGIN\n'
      + '# Recreate the Bosun accounts recorded in /boot/config/bosun (shell-account and service-account).\n'
      + 'if [ -f /boot/config/bosun/restore-accounts.sh ]; then /bin/sh /boot/config/bosun/restore-accounts.sh >/dev/null 2>&1; fi\n'
      + '# BOSUN-ACCOUNTS-END\n'
      + '/usr/local/sbin/emhttp &\n',
    ));
    // No forwarding restriction for the service account: Bosun opens direct-tcpip channels with this key (the VM
    // console), so a Match block would break it. The shell account keeps its block.
    expect(sb.file('etc/ssh/sshd_config')).not.toContain(`Match User ${SVC}`);
  });

  it('records only the groups the host has', () => {
    const sb = makeSandbox({ group: 'root:x:0:\nusers:x:100:\nwheel:x:10:\n' });
    addSudoStubs(sb);
    const r = provisionService(sb);
    expect(r.docker.status).toBe(3);
    expect(r.key.status).toBe(0);
    expect(confOf(sb)).toContain('groups=wheel\n');
    expect(confOf(sb)).not.toContain('docker');
  });

  it('never touches root\'s authorized_keys', () => {
    const sb = makeSandbox();
    addSudoStubs(sb);
    sb.write('root/.ssh/authorized_keys', 'ssh-ed25519 AAAAAdminKey root-admin\n');
    const before = sb.file('root/.ssh/authorized_keys');
    provisionService(sb);
    expect(sb.file('root/.ssh/authorized_keys')).toBe(before);
  });

  it('is idempotent: a second run changes nothing it already wrote', () => {
    const sb = makeSandbox();
    addSudoStubs(sb);
    provisionService(sb);
    const conf = confOf(sb);
    const sshd = sb.file('etc/ssh/sshd_config');
    const go = sb.file('boot/config/go');
    const restore = sb.file('boot/config/bosun/restore-accounts.sh');

    provisionService(sb);
    expect(confOf(sb)).toBe(conf);
    expect(sb.file('etc/ssh/sshd_config')).toBe(sshd);
    expect(sb.file('boot/config/go')).toBe(go);
    expect(sb.file('boot/config/bosun/restore-accounts.sh')).toBe(restore);
    expect(sb.file(`home/${SVC}/.ssh/authorized_keys`)).toBe(`${KEY}\n`);
    expect(lines(sb.file('etc/ssh/sshd_config')).filter(l => l.startsWith('AllowUsers'))).toEqual(['AllowUsers root bosun-svc']);
  });
});

describe('Unraid service account: the sudo rule', () => {
  it('is not installed when visudo rejects it, and nothing is saved to the flash', () => {
    const sb = makeSandbox();
    addSudoStubs(sb);
    sb.write('visudo-fail', '');
    const r = provisionService(sb);
    expect(r.sudoers.status).toBe(1);
    expect(r.sudoers.stdout).not.toContain('BOSUN_SUDOERS_PERSISTED');
    expect(sb.exists('etc/sudoers.d/zz-bosun-bosun-svc')).toBe(false);
    expect(sb.exists(`boot/config/bosun/service-account/${SVC}.sudoers`)).toBe(false);
    // The rest of the step still succeeds: a missing sudo rule is reported, not a broken /etc/sudoers.d.
    expect(r.key.status).toBe(0);
  });

});

describe('Unraid service account: sshd', () => {
  it('leaves sshd_config exactly as it was when sshd -t rejects the edit', () => {
    const sb = makeSandbox();
    addSudoStubs(sb);
    const before = sb.file('etc/ssh/sshd_config');
    sb.write('sshd-fail', '');
    const r = provisionService(sb);
    expect(r.key.status).toBe(0);
    expect(r.key.stdout).toContain('BOSUN_SSHD_UNCHANGED');
    expect(sb.file('etc/ssh/sshd_config')).toBe(before);
  });

  it('adds both accounts to one AllowUsers line and only the shell account gets a Match block', () => {
    const sb = makeSandbox();
    addSudoStubs(sb);
    provisionService(sb);
    const shellScript = renderScript(readOsFile('unraid', 'provision/shell-account.sh'), {
      shellAccount: SHELL, privilegedAccount: SVC, publicKey: KEY, replaceKeys: true,
    });
    expect(run(sb, shellScript).status).toBe(0);

    const sshd = sb.file('etc/ssh/sshd_config');
    expect(lines(sshd).filter(l => l.startsWith('AllowUsers'))).toEqual([`AllowUsers root ${SVC} ${SHELL}`]);
    expect(sshd).toContain(`Match User ${SHELL}`);
    expect(sshd).not.toContain(`Match User ${SVC}`);
    // Still one Match Group root block, still before the appended ones.
    expect(lines(sshd).filter(l => l === 'Match Group root')).toHaveLength(1);
    expect(sshd.indexOf('Match Group root')).toBeLessThan(sshd.indexOf(`Match User ${SHELL}`));
  });
});

describe('Unraid service account: the earlier root key', () => {
  const OLD = 'AAAAOldRootKey000000000000000000000000000000000';
  const rootKeyFile = (sb: Sandbox) => path.join(rootHomeOf(sb), '.ssh/authorized_keys');

  it('removes only the exact <host>-root key, keeps a backup and reports it', () => {
    const sb = makeSandbox();
    addSudoStubs(sb);
    const before = [
      'ssh-ed25519 AAAAAdminKey admin-key',
      `ssh-ed25519 ${OLD} host-root`,
      'ssh-ed25519 AAAAOtherHost other-host-root',
      'ssh-ed25519 AAAAFinal final-key',
      'ssh-ed25519 AAAAL27 l27-key',
      '',
    ].join('\n');
    sb.write('root/.ssh/authorized_keys', before);

    const r = provisionService(sb);
    expect(r.key.status).toBe(0);
    // Only the line whose comment is exactly this host's root label is gone; other hosts and other people's keys stay.
    expect(fs.readFileSync(rootKeyFile(sb), 'utf8')).toBe([
      'ssh-ed25519 AAAAAdminKey admin-key',
      'ssh-ed25519 AAAAOtherHost other-host-root',
      'ssh-ed25519 AAAAFinal final-key',
      'ssh-ed25519 AAAAL27 l27-key',
      '',
    ].join('\n'));
    expect(fs.readFileSync(`${rootKeyFile(sb)}.bosun-bak`, 'utf8')).toBe(before);
    expect(r.key.stdout).toContain('BOSUN_ROOT_KEYS=1');
    expect(r.key.stdout).toContain('BOSUN_REMOVED=1');
  });

  it('leaves a file with no such key byte-identical and writes no backup', () => {
    const sb = makeSandbox();
    addSudoStubs(sb);
    const before = 'ssh-ed25519 AAAAAdminKey admin-key\nssh-ed25519 AAAAOther other-host-root\n';
    sb.write('root/.ssh/authorized_keys', before);

    const r = provisionService(sb);
    expect(r.key.stdout).toContain('BOSUN_ROOT_KEYS=0');
    expect(r.key.stdout).not.toContain('BOSUN_REMOVED=');
    expect(fs.readFileSync(rootKeyFile(sb), 'utf8')).toBe(before);
    expect(fs.existsSync(`${rootKeyFile(sb)}.bosun-bak`)).toBe(false);
  });

  it('is idempotent: the second run finds nothing and touches nothing', () => {
    const sb = makeSandbox();
    addSudoStubs(sb);
    sb.write('root/.ssh/authorized_keys', `ssh-ed25519 ${OLD} host-root\nssh-ed25519 AAAAFinal final-key\n`);
    provisionService(sb);
    const after = fs.readFileSync(rootKeyFile(sb), 'utf8');
    const bak = fs.readFileSync(`${rootKeyFile(sb)}.bosun-bak`, 'utf8');

    const second = provisionService(sb);
    expect(second.key.stdout).toContain('BOSUN_ROOT_KEYS=0');
    expect(fs.readFileSync(rootKeyFile(sb), 'utf8')).toBe(after);
    expect(fs.readFileSync(`${rootKeyFile(sb)}.bosun-bak`, 'utf8')).toBe(bak);
  });

  it('removes it through the /root/.ssh symlink into /boot, like the real host', () => {
    const sb = makeSandbox();
    addSudoStubs(sb);
    sb.write('boot/config/ssh/root/authorized_keys', `ssh-ed25519 ${OLD} host-root\nssh-ed25519 AAAAFinal final-key\n`);
    fs.mkdirSync(rootHomeOf(sb), { recursive: true });
    fs.symlinkSync(path.join(sb.root, 'boot/config/ssh/root'), path.join(rootHomeOf(sb), '.ssh'));

    const r = provisionService(sb);
    expect(r.key.stdout).toContain('BOSUN_ROOT_KEYS=1');
    expect(sb.file('boot/config/ssh/root/authorized_keys')).toBe('ssh-ed25519 AAAAFinal final-key\n');
    expect(sb.file('boot/config/ssh/root/authorized_keys.bosun-bak')).toContain('host-root');
    expect(fs.lstatSync(path.join(rootHomeOf(sb), '.ssh')).isSymbolicLink()).toBe(true);
  });

  it('keeps the key when sshd does not accept the service account: it is the way back in', () => {
    const sb = makeSandbox();
    addSudoStubs(sb);
    const before = `ssh-ed25519 ${OLD} host-root\n`;
    sb.write('root/.ssh/authorized_keys', before);
    sb.write('sshd-fail', '');

    const r = provisionService(sb);
    expect(r.key.stdout).toContain('BOSUN_SSHD_UNCHANGED');
    expect(r.key.stdout).toContain('BOSUN_ROOT_KEYS_DEFERRED');
    expect(r.key.stdout).not.toContain('BOSUN_REMOVED=');
    expect(fs.readFileSync(rootKeyFile(sb), 'utf8')).toBe(before);
  });

  it('retires it with replace_keys off too: a root key is not an earlier key of the service account', () => {
    const sb = makeSandbox();
    addSudoStubs(sb);
    sb.write('root/.ssh/authorized_keys', `ssh-ed25519 ${OLD} host-root\nssh-ed25519 AAAAFinal final-key\n`);

    const scripts = serviceScripts(KEY, false);
    const results = Object.entries(scripts).map(([name, script]) => [name, run(sb, script)] as const);
    for (const [name, r] of results) expect(r.status, name).toBe(0);
    expect(results.find(([name]) => name === 'key')![1].stdout).toContain('BOSUN_ROOT_KEYS=1');
    expect(fs.readFileSync(rootKeyFile(sb), 'utf8')).toBe('ssh-ed25519 AAAAFinal final-key\n');
    expect(fs.readFileSync(`${rootKeyFile(sb)}.bosun-bak`, 'utf8')).toContain('host-root');
  });

  it('keeps a missing final newline missing', () => {
    const sb = makeSandbox();
    addSudoStubs(sb);
    sb.write('root/.ssh/authorized_keys', `ssh-ed25519 ${OLD} host-root\nssh-ed25519 AAAAFinal final-key`);

    const r = provisionService(sb);
    expect(r.key.stdout).toContain('BOSUN_ROOT_KEYS=1');
    expect(fs.readFileSync(rootKeyFile(sb), 'utf8')).toBe('ssh-ed25519 AAAAFinal final-key');
  });
});

describe('Unraid service account: after a reboot', () => {
  it('rebuilds both accounts, the sudo rule and the keys from /boot, twice without harm', () => {
    const sb = makeSandbox();
    addSudoStubs(sb);
    provisionService(sb);
    const shellScript = renderScript(readOsFile('unraid', 'provision/shell-account.sh'), {
      shellAccount: SHELL, privilegedAccount: SVC, publicKey: KEY, replaceKeys: true,
    });
    expect(run(sb, shellScript).status).toBe(0);
    const restore = sb.file('boot/config/bosun/restore-accounts.sh');
    const confs = confOf(sb);

    // Reboot: everything but /boot is gone.
    sb.write('etc/passwd', 'root:x:0:0:root:/root:/bin/bash\nnobody:x:99:99::/:/bin/false\n');
    sb.write('etc/group', 'root:x:0:\nusers:x:100:\ndocker:x:281:\nwheel:x:10:\n');
    sb.write('etc/shadow', 'root:*:19000:0:99999:7:::\n');
    sb.write('etc/ssh/sshd_config', UNRAID_SSHD);
    fs.rmSync(path.join(sb.root, 'etc/sudoers.d'), { recursive: true, force: true });
    fs.rmSync(path.join(sb.root, 'home'), { recursive: true, force: true });
    fs.rmSync(path.join(sb.root, 'log/calls'), { force: true });

    const r = run(sb, restore);
    expect(r.stderr).toBe('');
    expect(r.status).toBe(0);

    expect(passwdLine(sb, SVC)).toBe(`${SVC}:x:1000:100::${homeOf(sb, SVC)}:${shellPath()}`);
    expect(passwdLine(sb, SHELL)).toContain(`:${homeOf(sb, SHELL)}:`);
    expect(confOf(sb)).toBe(confs);
    expect(sb.file(`home/${SVC}/.ssh/authorized_keys`)).toBe(`${KEY}\n`);
    expect(sb.file(`home/${SHELL}/.ssh/authorized_keys`)).toBe(`${KEY}\n`);
    expect(sb.file('etc/sudoers.d/zz-bosun-bosun-svc')).toBe(`${SVC} ALL=(ALL) NOPASSWD:ALL\n`);
    expect(sb.file('log/calls')).toContain(`usermod ${SVC} home= shell= addgrp=docker`);
    expect(sb.file('log/calls')).toContain(`usermod ${SVC} home= shell= addgrp=wheel`);
    // The shell account is stripped of admin groups at boot, the service account is not.
    expect(sb.file('log/calls')).toContain(`gpasswd -d ${SHELL} wheel`);
    expect(sb.file('log/calls')).not.toContain(`gpasswd -d ${SVC}`);

    const sshd = sb.file('etc/ssh/sshd_config');
    expect(lines(sshd).filter(l => l.startsWith('AllowUsers'))).toEqual([`AllowUsers root ${SVC} ${SHELL}`]);
    expect(sshd).toContain(`Match User ${SHELL}`);
    expect(sshd).not.toContain(`Match User ${SVC}`);
    expect(sb.file('var/log/bosun-accounts.log')).toContain('restore: done');

    // Twice: nothing changes, nothing is duplicated.
    const second = run(sb, restore);
    expect(second.status).toBe(0);
    expect(sb.file('etc/ssh/sshd_config')).toBe(sshd);
    expect(lines(sb.file('etc/ssh/sshd_config')).filter(l => l.startsWith('AllowUsers'))).toHaveLength(1);
    expect(sb.file(`home/${SVC}/.ssh/authorized_keys`)).toBe(`${KEY}\n`);
  });

  it('never installs a sudo rule visudo rejects at boot, and logs it', () => {
    const sb = makeSandbox();
    addSudoStubs(sb);
    provisionService(sb);
    const restore = sb.file('boot/config/bosun/restore-accounts.sh');
    sb.write('etc/passwd', 'root:x:0:0:root:/root:/bin/bash\n');
    fs.rmSync(path.join(sb.root, 'etc/sudoers.d'), { recursive: true, force: true });
    sb.write('visudo-fail', '');

    expect(run(sb, restore).status).toBe(0);
    expect(sb.exists('etc/sudoers.d/zz-bosun-bosun-svc')).toBe(false);
    expect(sb.file('var/log/bosun-accounts.log')).toContain('was NOT installed');
    // The account itself is still restored.
    expect(passwdLine(sb, SVC)).not.toBe('');
  });

  it('restores nothing and stays quiet when /boot has no accounts', () => {
    const sb = makeSandbox();
    addSudoStubs(sb);
    provisionService(sb);
    const restore = sb.file('boot/config/bosun/restore-accounts.sh');
    fs.rmSync(path.join(sb.root, 'boot/config/bosun/service-account'), { recursive: true, force: true });
    sb.write('etc/passwd', 'root:x:0:0:root:/root:/bin/bash\n');
    const r = run(sb, restore);
    expect(r.status).toBe(0);
    expect(r.stderr).toBe('');
    expect(sb.file('var/log/bosun-accounts.log')).toContain('restore: no accounts');
  });
});

describe('Unraid service account: removal by hand', () => {
  it('removes the account, the sudo rule, the flash records and the boot hook when it was the last one', () => {
    const sb = makeSandbox();
    addSudoStubs(sb);
    provisionService(sb);
    const r = spawnSync('sh', [path.join(process.cwd(), 'os/unraid/provision/service-account-remove.sh'), SVC], {
      env: sb.env, encoding: 'utf8',
    });
    expect(r.stderr).not.toContain('could not');
    expect(r.status).toBe(0);
    expect(r.stdout).toContain('BOSUN_ACCOUNT_REMOVED');

    expect(passwdLine(sb, SVC)).toBe('');
    expect(sb.exists(`home/${SVC}`)).toBe(false);
    expect(sb.exists('etc/sudoers.d/zz-bosun-bosun-svc')).toBe(false);
    expect(sb.exists(`boot/config/bosun/service-account/${SVC}.conf`)).toBe(false);
    expect(sb.exists(`boot/config/bosun/service-account/${SVC}.authorized_keys`)).toBe(false);
    expect(sb.exists(`boot/config/bosun/service-account/${SVC}.sudoers`)).toBe(false);
    expect(sb.exists('boot/config/bosun/restore-accounts.sh')).toBe(false);
    // The boot hook is gone, every other line of the go file is intact.
    expect(sb.file('boot/config/go')).toBe(UNRAID_GO);
    expect(lines(sb.file('etc/ssh/sshd_config')).filter(l => l.startsWith('AllowUsers'))).toEqual(['AllowUsers root']);
    expect(sb.exists('boot/config/bosun/go.orig')).toBe(true);
  });

  it('keeps the boot hook while another account is recorded', () => {
    const sb = makeSandbox();
    addSudoStubs(sb);
    provisionService(sb);
    const shellScript = renderScript(readOsFile('unraid', 'provision/shell-account.sh'), {
      shellAccount: SHELL, privilegedAccount: SVC, publicKey: KEY, replaceKeys: true,
    });
    expect(run(sb, shellScript).status).toBe(0);

    const r = spawnSync('sh', [path.join(process.cwd(), 'os/unraid/provision/service-account-remove.sh'), SVC], {
      env: sb.env, encoding: 'utf8',
    });
    expect(r.status).toBe(0);
    expect(sb.exists(`boot/config/bosun/service-account/${SVC}.conf`)).toBe(false);
    expect(sb.exists('boot/config/bosun/restore-accounts.sh')).toBe(true);
    expect(sb.file('boot/config/go')).toContain('# BOSUN-ACCOUNTS-BEGIN');
    expect(lines(sb.file('etc/ssh/sshd_config')).filter(l => l.startsWith('AllowUsers'))).toEqual([`AllowUsers root ${SHELL}`]);
    expect(passwdLine(sb, SHELL)).not.toBe('');
  });

  it('reports an account that is not there', () => {
    const sb = makeSandbox();
    const r = spawnSync('sh', [path.join(process.cwd(), 'os/unraid/provision/service-account-remove.sh'), 'nobody-here'], {
      env: sb.env, encoding: 'utf8',
    });
    expect(r.status).toBe(0);
    expect(r.stdout).toContain('BOSUN_ACCOUNT_ABSENT');
  });

  it('refuses an unsafe account name', () => {
    const sb = makeSandbox();
    const r = spawnSync('sh', [path.join(process.cwd(), 'os/unraid/provision/service-account-remove.sh'), '../etc'], {
      env: sb.env, encoding: 'utf8',
    });
    expect(r.status).toBe(20);
    expect(r.stderr).toContain('usage');
  });
});
