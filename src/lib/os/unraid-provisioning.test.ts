/**
 * The Unraid package as provisioning uses it: the same non-root service account as Linux, the child files that make it
 * survive a reboot win over Linux's, Linux itself is untouched, and every script the manifest names renders with the
 * real renderer.
 *
 * NOT verified on a real Unraid host.
 */
import { afterEach, describe, expect, it } from 'vitest';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { spawnSync } from 'child_process';
import { loadImageOsPackages, readOsFile } from './loader';
import { renderScript } from './provision-render';
import { packageOnlyProvisioning } from './provisioning-mode';

const KEY = 'ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIBosunTestKey000000000000000000000000 bosun-test';
const tempDirs: string[] = [];

afterEach(() => {
  for (const dir of tempDirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});

const unraid = () => loadImageOsPackages().find(p => p.id === 'unraid')!;
const linux = () => loadImageOsPackages().find(p => p.id === 'linux')!;

interface Steps {
  api: number;
  mode?: string;
  serviceAccount: { removeAccountHint: string; actions: { id: string; file?: string }[] };
  connectTest: { file: string };
  serviceKeyTest: { file: string };
  shellAccount: { file: string };
  shellVerify: { file: string };
  keyPrune: { file: string };
  keyRemove: { file: string };
}

const stepsOf = (manifest: unknown) => (manifest as { provisioning: Steps }).provisioning;

describe('the Unraid package overrides the Linux provisioning files', () => {
  it('reads the Unraid file first and leaves the Linux one unchanged', () => {
    const shell = readOsFile('unraid', 'provision/shell-account.sh');
    expect(shell).toContain('BOSUN_UNRAID_PERSISTED');
    expect(shell).toContain('BOSUN_ROOT');
    expect(shell).not.toBe(readOsFile('linux', 'provision/shell-account.sh'));
    const linuxShell = readOsFile('linux', 'provision/shell-account.sh');
    expect(linuxShell).toContain('BOSUN_SSHD_NOINCLUDE');
    expect(linuxShell).not.toContain('BOSUN_ROOT');
    for (const file of [
      'provision/key-prune.sh', 'provision/key-remove.sh', 'provision/service-install-key.sh',
      'provision/service-sudoers.sh', 'provision/service-create.sh',
    ]) {
      expect(readOsFile('unraid', file), file).not.toBe(readOsFile('linux', file));
    }
    // Linux hard-codes /bin/bash for the service account; Unraid falls back to /bin/sh when bash is not installed.
    expect(readOsFile('linux', 'provision/service-create.sh')).toContain('-s /bin/bash');
    expect(readOsFile('unraid', 'provision/service-create.sh')).toContain('[ -x /bin/bash ] && sh_path=/bin/bash');
    // The key scripts resolve the home through getent, so they also work for root (/root, a symlink into /boot).
    for (const file of ['provision/key-prune.sh', 'provision/key-remove.sh']) {
      expect(readOsFile('unraid', file), file).toContain('getent passwd');
      expect(readOsFile('linux', file), file).toContain('/home/{{account}}');
    }
  });

  it('creates the same non-root service account as Linux and forces the package path', () => {
    const manifest = unraid().manifest;
    expect(manifest.extends).toBe('linux');
    expect(manifest.version).toBe('1.2.0');
    expect(manifest.requires.api).toBe(5);
    const p = stepsOf(manifest);
    const parent = stepsOf(linux().manifest);
    expect(p.api).toBe(1);
    expect(p.mode).toBe('package');
    // The Linux steps in the Linux order: nothing about the account model changes, only where it is kept.
    expect(p.serviceAccount.actions.map(a => a.id)).toEqual(parent.serviceAccount.actions.map(a => a.id));
    expect(p.serviceAccount.actions.map(a => a.file)).toEqual(parent.serviceAccount.actions.map(a => a.file));
    // The steps the child does not name come from Linux.
    expect(p.connectTest).toEqual(parent.connectTest);
    expect(p.serviceKeyTest).toEqual(parent.serviceKeyTest);
    expect(p.shellAccount).toEqual(parent.shellAccount);
    expect(p.shellAccount.file).toBe('provision/shell-account.sh');
    expect(p.shellVerify).toEqual(parent.shellVerify);
    expect(p.keyPrune.file).toBe('provision/key-prune.sh');
    expect(p.keyRemove.file).toBe('provision/key-remove.sh');
    // Only the removal hint is Unraid's, and it names the flash records too.
    expect(p.serviceAccount.removeAccountHint).not.toBe(parent.serviceAccount.removeAccountHint);
    expect(p.serviceAccount.removeAccountHint).toContain('/boot/config/bosun/service-account/');
    expect(p.serviceAccount.removeAccountHint).toContain('zz-bosun-');
    expect((parent as { mode?: string }).mode).toBeUndefined();
  });

  it('retires the earlier root key after the service account works, and says why when it does not', () => {
    const p = stepsOf(unraid().manifest);
    const installKey = p.serviceAccount.actions.find(a => a.id === 'install-key')!;
    const texts = (installKey as unknown as { onSuccess: { when?: { stdoutIncludes?: string }; text?: string }[] })
      .onSuccess.map(o => `${o.when?.stdoutIncludes ?? ''} ${o.text ?? ''}`);
    // Removed N earlier Bosun root key(s): the count comes from the same BOSUN_REMOVED= token the prune step uses.
    expect(texts.some(t => t.includes('BOSUN_REMOVED=') && t.includes('Removed {{removedCount}} earlier Bosun root')
      && t.includes('{{hostname}}-root'))).toBe(true);
    // Deferred (sshd did not accept the account) and failed are warnings, never silent.
    expect(texts.some(t => t.includes('BOSUN_ROOT_KEYS_DEFERRED') && t.includes('Left the earlier Bosun key for root'))).toBe(true);
    expect(texts.some(t => t.includes('BOSUN_ROOT_KEYS_FAILED'))).toBe(true);
  });

  it('only Unraid needs the package provisioning path', () => {
    expect(packageOnlyProvisioning('unraid')).toBe(true);
    expect(packageOnlyProvisioning('linux')).toBe(false);
    expect(packageOnlyProvisioning('windows')).toBe(false);
    expect(packageOnlyProvisioning(null)).toBe(false);
  });

  it('ships every file the manifest names, in the package or in the parent', () => {
    const named: string[] = [];
    const walk = (value: unknown) => {
      if (Array.isArray(value)) return value.forEach(walk);
      if (value && typeof value === 'object') {
        const spec = value as { file?: unknown };
        if (typeof spec.file === 'string') named.push(spec.file);
        for (const child of Object.values(value as Record<string, unknown>)) walk(child);
      }
    };
    walk(stepsOf(unraid().manifest));
    expect(named).toEqual(expect.arrayContaining([
      'provision/connect-test.sh', 'provision/service-key-test.sh', 'provision/service-admin-group.sh',
      'provision/service-account-check.sh', 'provision/service-create.sh', 'provision/service-unlock.sh',
      'provision/service-docker-group.sh', 'provision/service-sudoers.sh', 'provision/service-install-key.sh',
      'provision/shell-account.sh', 'provision/shell-verify.sh', 'provision/key-prune.sh', 'provision/key-remove.sh',
    ]));
    for (const file of named) expect(() => readOsFile('unraid', file), file).not.toThrow();
    // The Unraid-only scripts exist in the child; the rest come from Linux unchanged.
    for (const file of [
      'provision/service-create.sh', 'provision/service-sudoers.sh', 'provision/service-install-key.sh',
    ]) {
      expect(() => fs.accessSync(path.join(process.cwd(), 'os/unraid', file)), file).not.toThrow();
    }
  });

  it('renders every Unraid provisioning script with the real renderer', () => {
    const values = {
      shellAccount: 'bosun-user', privilegedAccount: 'bosun-svc', account: 'bosun-svc', publicKey: KEY,
      publicKeyBody: 'AAAAC3NzaC1lZDI1NTE5AAAAIBosunTestKey000000000000000000000000',
      bodies: ['AAAAOldKey'], replaceKeys: true, requireKeep: true, label: 'host-bosun-svc', accountSuffix: '-bosun-svc',
      adminUser: 'root', hostname: 'host', port: 22, adminIsRoot: true, adminPassword: 'pw', adminGroup: 'wheel',
      groupFlag: '-G wheel ',
    };
    for (const file of [
      'provision/shell-account.sh', 'provision/service-create.sh', 'provision/service-sudoers.sh',
      'provision/service-install-key.sh', 'provision/key-prune.sh', 'provision/key-remove.sh',
    ]) {
      const text = renderScript(readOsFile('unraid', file), values);
      expect(text, file).not.toContain('{{');
      expect(text, file).not.toContain('}}');
    }
  });
});

describe('the Unraid service-create step picks a shell the host has', () => {
  const render = (adminIsRoot: boolean) => renderScript(readOsFile('unraid', 'provision/service-create.sh'), {
    account: 'bosun-svc', serviceAccount: 'bosun-svc', privilegedAccount: 'bosun-svc', shellAccount: 'bosun-user',
    publicKey: KEY, publicKeyBody: 'AAAA', adminUser: 'root', adminPassword: 'pw', adminGroup: 'wheel',
    groupFlag: '-G wheel ', replaceKeys: true, adminIsRoot,
  });

  it('uses bash when it exists and /bin/sh otherwise, as root and through sudo', () => {
    for (const adminIsRoot of [true, false]) {
      const text = render(adminIsRoot);
      expect(text).not.toContain('{{');
      expect(text).toContain('sh_path=/bin/sh; [ -x /bin/bash ] && sh_path=/bin/bash');
      expect(text).toContain('useradd -m -s "$sh_path" -G wheel bosun-svc');
      expect(text.includes('sudo -S useradd')).toBe(!adminIsRoot);
    }
  });
});

/** A sandbox where `getent passwd` reports root's home as a symlink into a fake /boot. */
function sandbox(): { root: string; env: NodeJS.ProcessEnv; file(rel: string): string; exists(rel: string): boolean; write(rel: string, text: string): void } {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'bosun-unraid-service-'));
  tempDirs.push(root);
  const write = (rel: string, text: string) => {
    const full = path.join(root, rel);
    fs.mkdirSync(path.dirname(full), { recursive: true });
    fs.writeFileSync(full, text);
  };
  fs.mkdirSync(path.join(root, 'bin'), { recursive: true });
  write('etc/passwd', `root:x:0:0:root:${root}/root:/bin/bash\n`);
  write('etc/group', 'root:x:0:\nusers:x:100:\n');
  write('bin/getent', `#!/bin/sh
db=$BOSUN_ROOT/etc/$1
[ -f "$db" ] || exit 2
if [ -n "$2" ]; then grep "^$2:" "$db"; else cat "$db"; fi`);
  write('bin/id', `#!/bin/sh
case "$1" in
  -u) if [ -z "$2" ]; then echo 0; exit 0; fi
      grep "^$2:" "$BOSUN_ROOT/etc/passwd" >/dev/null || exit 1
      grep "^$2:" "$BOSUN_ROOT/etc/passwd" | cut -d: -f3 ;;
  -gn) echo root ;;
  *) grep -q "^$1:" "$BOSUN_ROOT/etc/passwd" || exit 1; echo "$1" ;;
esac`);
  write('bin/chown', '#!/bin/sh\nexit 0\n');
  for (const name of ['getent', 'id', 'chown']) fs.chmodSync(path.join(root, 'bin', name), 0o755);
  return {
    root,
    env: { ...process.env, BOSUN_ROOT: root, PATH: `${path.join(root, 'bin')}:${process.env.PATH}` },
    file: (rel) => fs.readFileSync(path.join(root, rel), 'utf8'),
    exists: (rel) => fs.existsSync(path.join(root, rel)),
    write,
  };
}

const run = (sb: { env: NodeJS.ProcessEnv }, script: string) =>
  spawnSync('sh', ['-c', script], { env: sb.env, encoding: 'utf8', timeout: 60000 });

describe('the migration retires the old key from root\'s file', () => {
  it('writes through the /root/.ssh symlink into /boot/config/ssh/root', () => {
    const sb = sandbox();
    fs.mkdirSync(path.join(sb.root, 'root'), { recursive: true });
    sb.write('boot/config/ssh/root/authorized_keys', 'ssh-ed25519 AAAAExisting existing\n');
    fs.symlinkSync(path.join(sb.root, 'boot/config/ssh/root'), path.join(sb.root, 'root/.ssh'));
    const body = 'AAAAC3NzaC1lZDI1NTE5AAAAIBosunTestKey000000000000000000000000';
    sb.write('boot/config/ssh/root/authorized_keys', [
      `ssh-ed25519 ${body} host-root`,
      'ssh-ed25519 AAAAOldKey000000000000000000000000000000000000000 host-root',
      'ssh-ed25519 AAAAOldKey000000000000000000000000000000000000000 older-host-root',
      '',
    ].join('\n'));

    const prune = renderScript(readOsFile('unraid', 'provision/key-prune.sh'), {
      account: 'root', publicKeyBody: body, label: 'host-root', accountSuffix: '-root',
    });
    const r = run(sb, prune);
    expect(r.status).toBe(0);
    expect(r.stdout).toContain('BOSUN_REMOVED=1');
    expect(r.stdout).toContain('BOSUN_CAND AAAAOldKey000000000000000000000000000000000000000 older-host-root');
    expect(sb.file('boot/config/ssh/root/authorized_keys'))
      .toBe(`ssh-ed25519 ${body} host-root\nssh-ed25519 AAAAOldKey000000000000000000000000000000000000000 older-host-root\n`);

    const remove = renderScript(readOsFile('unraid', 'provision/key-remove.sh'), {
      account: 'root', publicKeyBody: body, bodies: ['AAAAOldKey000000000000000000000000000000000000000'], requireKeep: true,
    });
    const r2 = run(sb, remove);
    expect(r2.status).toBe(0);
    expect(r2.stdout).toContain('BOSUN_REMOVED=1');
    expect(sb.file('boot/config/ssh/root/authorized_keys')).toBe(`ssh-ed25519 ${body} host-root\n`);
    // The retired key is kept next to the file, like on Linux.
    expect(sb.file('boot/config/ssh/root/authorized_keys.bosun-bak')).toContain('AAAAOldKey000000000000000000000000000000000000000');
  });
});
