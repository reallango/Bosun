import { describe, it, expect } from 'vitest';
import { readOsFile } from './loader';
import { renderScript, renderText } from './provision-render';
import { validateProvisioningSection, validateTemplate } from './manifest-provisioning';

const values = {
  account: 'bosun-svc', shellAccount: 'bosun-user', privilegedAccount: 'bosun-svc',
  publicKey: "ssh-ed25519 AAAAB3NzaC1yc2EAAAADAQABAAABgKey a comment",
  publicKeyBody: 'AAAAB3NzaC1yc2EAAAADAQABAAABgKey',
  label: 'host.test-bosun-svc', accountSuffix: '-bosun-svc',
  bodies: ['AAAAB3NzaC1yc2EAAAADAQABAAABgOne', 'not a body', 'AAAAB3NzaC1yc2EAAAADAQABAAABgTwo'],
  replaceKeys: true, requireKeep: false, adminPassword: "p'ass",
  stdout: 'BOSUN_KEYFILE C:\\Users\\bosun-user\\.ssh\\authorized_keys', capture1: 'C:\\Users\\bosun-user\\.ssh\\authorized_keys',
};

describe('the provisioning renderer', () => {
  it('renders validated identifiers raw and quotes everything else', () => {
    expect(renderScript('id {{account}}', values)).toBe('id bosun-svc');
    expect(renderScript('KEY={{publicKey:shq}}', values)).toBe("KEY='ssh-ed25519 AAAAB3NzaC1yc2EAAAADAQABAAABgKey a comment'");
    expect(renderScript("$key = {{publicKey:psq}}", values)).toBe("$key = 'ssh-ed25519 AAAAB3NzaC1yc2EAAAADAQABAAABgKey a comment'");
  });

  it('escapes single quotes in both quoting dialects', () => {
    expect(renderScript('{{adminPassword:shqBody}}', values)).toBe("p'\\''ass");
    expect(renderScript('{{adminPassword:psq}}', values)).toBe("'p''ass'");
  });

  it('filters invalid key bodies out of a bodies list', () => {
    expect(renderScript('LIST={{bodies:sh}}', values)).toBe("LIST='AAAAB3NzaC1yc2EAAAADAQABAAABgOne AAAAB3NzaC1yc2EAAAADAQABAAABgTwo'");
    expect(renderScript('$drop = @({{bodies:ps}})', values)).toBe("$drop = @('AAAAB3NzaC1yc2EAAAADAQABAAABgOne','AAAAB3NzaC1yc2EAAAADAQABAAABgTwo')");
  });

  it('honours conditional blocks', () => {
    expect(renderScript('{{#replaceKeys}}replace{{/replaceKeys}}{{^replaceKeys}}keep{{/replaceKeys}}', values)).toBe('replace');
    expect(renderScript('{{#replaceKeys}}replace{{/replaceKeys}}{{^replaceKeys}}keep{{/replaceKeys}}', { ...values, replaceKeys: false })).toBe('keep');
    expect(renderScript('{{#requireKeep}}grep{{/requireKeep}}removed', values)).toBe('removed');
  });

  it('slices captured output in a message', () => {
    expect(renderText('key in {{capture1:5}}', values)).toBe('key in C:\\Us');
  });

  it('rejects an unknown placeholder or filter', () => {
    expect(() => renderScript('echo {{nope}}', values)).toThrow(/unknown placeholder/);
    expect(() => renderScript('echo {{account:nope}}', values)).toThrow(/unknown placeholder filter/);
    expect(() => renderScript('{{#nope}}x{{/nope}}', values)).toThrow(/unknown placeholder/);
  });

  it('rejects a dangerous value inserted raw into a script', () => {
    expect(() => renderScript('echo {{publicKey}}', values)).toThrow(/quoting filter/);
    expect(() => renderScript('echo {{adminPassword}}', values)).toThrow(/quoting filter/);
    expect(() => renderScript('echo {{account}}', { ...values, account: 'x; rm -rf /' })).toThrow(/unsafe value/);
    expect(() => renderScript('echo {{accountSuffix}}', { ...values, accountSuffix: '-x; reboot' })).toThrow(/unsafe value/);
  });

  it('never puts the admin password in a message', () => {
    expect(() => renderText('password {{adminPassword}}', values)).toThrow(/must not appear/);
  });

  it('allows raw output values in messages only', () => {
    expect(renderText('key in {{capture1}}', values)).toBe('key in C:\\Users\\bosun-user\\.ssh\\authorized_keys');
    expect(() => validateTemplate('echo {{stdout}}', { mode: 'script' })).not.toBeNull();
    expect(validateTemplate('echo {{stdout}}', { mode: 'text' })).toBeNull();
  });
});

describe('the provisioning manifest validator', () => {
  const linuxManifest = () => JSON.parse(readOsFile('linux', 'os.json'));
  const readLinux = (rel: string) => readOsFile('linux', rel);

  it('accepts both built-in manifests', () => {
    for (const id of ['linux', 'windows'] as const) {
      const manifest = JSON.parse(readOsFile(id, 'os.json'));
      expect(validateProvisioningSection(manifest, { readFile: (rel: string) => readOsFile(id, rel) }), id).toBeNull();
    }
  });

  it('accepts a manifest with no provisioning section', () => {
    const manifest = linuxManifest();
    delete manifest.provisioning;
    expect(validateProvisioningSection(manifest)).toBeNull();
  });

  it('accepts the Unraid manifest (child files, merged steps) and checks adminAccount', () => {
    const manifest = JSON.parse(readOsFile('unraid', 'os.json'));
    const merged = {
      ...JSON.parse(readOsFile('linux', 'os.json')),
      ...manifest,
      provisioning: { ...JSON.parse(readOsFile('linux', 'os.json')).provisioning, ...manifest.provisioning },
    };
    expect(validateProvisioningSection(merged, { readFile: (rel: string) => readOsFile('unraid', rel) })).toBeNull();
    const bad = JSON.parse(JSON.stringify(merged));
    bad.provisioning.serviceAccount.adminAccount = 'yes';
    expect(validateProvisioningSection(bad)).toMatch(/adminAccount must be true or false/);
  });

  it('rejects a missing script file', () => {
    const manifest = linuxManifest();
    manifest.provisioning.connectTest.file = 'provision/does-not-exist.sh';
    expect(validateProvisioningSection(manifest, { readFile: readLinux })).toMatch(/could not be read/);
  });

  it('rejects an unsafe path and a file outside provision/', () => {
    const manifest = linuxManifest();
    manifest.provisioning.connectTest.file = 'provision/../os.json';
    expect(validateProvisioningSection(manifest, { readFile: readLinux })).toMatch(/leaves the package folder/);
    manifest.provisioning.connectTest.file = '/etc/passwd';
    expect(validateProvisioningSection(manifest, { readFile: readLinux })).toMatch(/leaves the package folder|absolute/);
    manifest.provisioning.connectTest.file = 'os.json';
    expect(validateProvisioningSection(manifest, { readFile: readLinux })).toMatch(/under provision\//);
  });

  it('rejects a bad timeout', () => {
    const manifest = linuxManifest();
    manifest.provisioning.connectTest.timeoutMs = 0;
    expect(validateProvisioningSection(manifest, { readFile: readLinux })).toMatch(/timeoutMs/);
  });

  it('rejects an unknown placeholder and a raw key in a script', () => {
    const manifest = linuxManifest();
    manifest.provisioning.connectTest = { command: 'echo {{nope}}', timeoutMs: 1000 };
    expect(validateProvisioningSection(manifest, { readFile: readLinux })).toMatch(/unknown placeholder/);
    manifest.provisioning.connectTest = { command: 'echo {{publicKey}}', timeoutMs: 1000 };
    expect(validateProvisioningSection(manifest, { readFile: readLinux })).toMatch(/quoting filter/);
  });

  it('rejects a missing step and a bad verify loop', () => {
    const manifest = linuxManifest();
    delete manifest.provisioning.keyPrune;
    expect(validateProvisioningSection(manifest, { readFile: readLinux })).toMatch(/keyPrune is required/);

    const manifest2 = linuxManifest();
    manifest2.provisioning.shellVerify.attempts = 0;
    expect(validateProvisioningSection(manifest2, { readFile: readLinux })).toMatch(/attempts/);
    manifest2.provisioning.shellVerify.attempts = 6;
    manifest2.provisioning.shellVerify.parser = 'nope';
    expect(validateProvisioningSection(manifest2, { readFile: readLinux })).toMatch(/parser/);
  });

  it('rejects a bad outcome level and a fatal outcome without a code', () => {
    const manifest = linuxManifest();
    manifest.provisioning.keyPrune.outcomes[0].level = 'nope';
    expect(validateProvisioningSection(manifest, { readFile: readLinux })).toMatch(/level must be/);
    const manifest2 = linuxManifest();
    manifest2.provisioning.keyPrune.outcomes[0] = { level: 'fatal', text: 'x' };
    expect(validateProvisioningSection(manifest2, { readFile: readLinux })).toMatch(/code is required/);
  });
});
