import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { createRequire } from 'module';
import {
  EXTENDS_API_LEVEL, clearOsPackagesCache, loadOsPackages, readOsFile, validateOsManifest,
} from './loader';
import { clearAdapterCache, getAdapter } from './registry';
import { commandFor, scriptFileFor, supportsCovers } from '@/lib/widgets/runtime/legacy-keys';
import { includePathsFor } from '@/lib/widgets/runtime/script-compose';

// The adapter registry registers the chain in the CommonJS module; load the same instance it uses.
const nodeRequire = createRequire(import.meta.url);
const { platformChain } = nodeRequire('../widgets/runtime/platform-chain') as {
  platformChain: (id?: string | null) => string[];
};

const repoOsDir = path.join(process.cwd(), 'os');
const linuxManifest = JSON.parse(fs.readFileSync(path.join(repoOsDir, 'linux', 'os.json'), 'utf8'));
const tempDirs: string[] = [];

/** A minimal Unraid manifest: identity plus `extends`, no sections and no files. */
const childManifest = (over: Record<string, unknown> = {}) => ({
  schema: 1,
  id: 'unraid',
  name: 'Unraid',
  version: '1.0.0',
  requires: { api: EXTENDS_API_LEVEL },
  extends: 'linux',
  family: 'posix',
  label: 'Unraid',
  icon: 'terminal',
  ...over,
});

function tempDir(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bosun-os-extends-'));
  tempDirs.push(dir);
  return dir;
}

/** A temp OS directory with a copy of the real Linux package plus a child package. */
function osDirWithChild(files: Record<string, string> = {}, manifest: Record<string, unknown> = childManifest()): string {
  const dir = tempDir();
  fs.cpSync(path.join(repoOsDir, 'linux'), path.join(dir, 'linux'), { recursive: true });
  fs.mkdirSync(path.join(dir, 'unraid'));
  fs.writeFileSync(path.join(dir, 'unraid', 'os.json'), JSON.stringify(manifest));
  for (const [rel, text] of Object.entries(files)) {
    const full = path.join(dir, 'unraid', rel);
    fs.mkdirSync(path.dirname(full), { recursive: true });
    fs.writeFileSync(full, text);
  }
  return dir;
}

beforeEach(() => {
  clearOsPackagesCache();
  clearAdapterCache();
});

afterEach(() => {
  clearOsPackagesCache();
  clearAdapterCache();
  for (const dir of tempDirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});

describe('OS package validation: extends', () => {
  const resolveParent = () => linuxManifest;

  it('is OS API level 4', () => {
    expect(EXTENDS_API_LEVEL).toBe(4);
  });

  it('accepts a child of the same family and inherits every section the child omits', () => {
    const checked = validateOsManifest(childManifest(), { resolveParent });
    if (!checked.ok) throw new Error(checked.error);
    const value = checked.value as unknown as Record<string, unknown>;
    for (const section of ['collector', 'terminal', 'provisioning', 'power', 'wol', 'detect']) {
      expect(value[section], section).toEqual(linuxManifest[section]);
    }
    expect(value.shellVerifyTimeoutMs).toBe(linuxManifest.shellVerifyTimeoutMs);
    expect(value.adminUser).toBe(linuxManifest.adminUser);
    expect(value.name).toBe('Unraid');
    expect(value.label).toBe('Unraid');
    expect(value.extends).toBe('linux');
  });

  it('merges provisioning step by step instead of replacing the parent section', () => {
    const childProvisioning = {
      api: 1,
      mode: 'package',
      serviceAccount: {
        removeAccountHint: 'nothing to remove',
        actions: [{ id: 'only', command: 'true', timeoutMs: 1000 }],
      },
    };
    const checked = validateOsManifest(childManifest({ provisioning: childProvisioning }), { resolveParent });
    if (!checked.ok) throw new Error(checked.error);
    const merged = (checked.value as unknown as { provisioning: Record<string, any> }).provisioning;
    expect(merged.connectTest).toEqual(linuxManifest.provisioning.connectTest);
    expect(merged.shellAccount).toEqual(linuxManifest.provisioning.shellAccount);
    expect(merged.keyRemove).toEqual(linuxManifest.provisioning.keyRemove);
    expect(merged.serviceAccount.removeAccountHint).toBe('nothing to remove');
    expect(merged.serviceAccount.actions.map((a: { id: string }) => a.id)).toEqual(['only']);
    // A section the child does not touch comes from the parent, and the parent itself is untouched.
    expect(merged.keyPrune).toEqual(linuxManifest.provisioning.keyPrune);
    expect((linuxManifest.provisioning as { mode?: string }).mode).toBeUndefined();
  });

  it('keeps a section the child defines itself', () => {
    const terminal = { ...linuxManifest.terminal, banner: 'child banner' };
    const checked = validateOsManifest(childManifest({ terminal, shellVerifyTimeoutMs: 7 }), { resolveParent });
    if (!checked.ok) throw new Error(checked.error);
    expect((checked.value as { terminal: { banner: string } }).terminal.banner).toBe('child banner');
    expect((checked.value as { shellVerifyTimeoutMs: number }).shellVerifyTimeoutMs).toBe(7);
  });

  it('refuses an unknown parent', () => {
    const checked = validateOsManifest(childManifest(), { resolveParent: () => null });
    expect(checked.ok).toBe(false);
    if (!checked.ok) expect(checked.error).toContain('is not installed');
  });

  it('refuses a package that extends itself', () => {
    const checked = validateOsManifest(childManifest({ extends: 'unraid' }), { resolveParent });
    expect(checked.ok).toBe(false);
    if (!checked.ok) expect(checked.error).toContain('cannot extend itself');
  });

  it('refuses a chain of two packages', () => {
    const checked = validateOsManifest(childManifest(), { resolveParent: () => ({ ...linuxManifest, extends: 'freebsd' }) });
    expect(checked.ok).toBe(false);
    if (!checked.ok) expect(checked.error).toContain('only one level is allowed');
  });

  it('refuses a parent of another family', () => {
    const checked = validateOsManifest(childManifest({ family: 'powershell' }), { resolveParent });
    expect(checked.ok).toBe(false);
    if (!checked.ok) expect(checked.error).toContain('family "posix"');
  });

  it('refuses extends without the OS API level that introduced it', () => {
    const checked = validateOsManifest(childManifest({ requires: { api: EXTENDS_API_LEVEL - 1 } }), { resolveParent });
    expect(checked.ok).toBe(false);
    if (!checked.ok) expect(checked.error).toContain(`"api": ${EXTENDS_API_LEVEL}`);
  });

  it('needs a parent resolver for an unmerged manifest', () => {
    const checked = validateOsManifest(childManifest());
    expect(checked.ok).toBe(false);
    if (!checked.ok) expect(checked.error).toContain('needs the parent package');
  });

  it('accepts an already merged stored row without a parent lookup', () => {
    const merged = { ...linuxManifest, ...childManifest() };
    const checked = validateOsManifest(merged, { resolved: true });
    expect(checked.ok).toBe(true);
  });
});

describe('file lookup follows the package chain', () => {
  it('reads a file the child does not have from the parent', () => {
    const dir = osDirWithChild();
    expect(readOsFile('unraid', 'collect/probes.sh', dir)).toBe(readOsFile('linux', 'collect/probes.sh', dir));
    expect(readOsFile('unraid', 'detect.sh', dir)).toBe(readOsFile('linux', 'detect.sh', dir));
    expect(readOsFile('unraid', 'provision/connect-test.sh', dir)).toBe(readOsFile('linux', 'provision/connect-test.sh', dir));
  });

  it('reads the child file first when the child has one', () => {
    const dir = osDirWithChild({ 'detect.sh': 'child detect\n' });
    expect(readOsFile('unraid', 'detect.sh', dir)).toBe('child detect\n');
    expect(readOsFile('linux', 'detect.sh', dir)).not.toBe('child detect\n');
  });

  it('loads and validates the child in a temp OS directory', () => {
    const dir = osDirWithChild();
    const packages = loadOsPackages(dir);
    const unraid = packages.find(p => p.id === 'unraid')!;
    expect(unraid.manifest.collector).toEqual(linuxManifest.collector);
    expect(unraid.manifest.extends).toBe('linux');
  });
});

describe('the adapter inherits from its parent', () => {
  it('gives Unraid the Linux sections and posix behaviour', () => {
    const unraid = getAdapter('unraid');
    const linux = getAdapter('linux');
    expect(unraid.family).toBe('posix');
    expect(unraid.linux).toBe(true);
    expect(unraid.windows).toBe(false);
    expect(unraid.manifest.name).toBe('Unraid');
    expect(unraid.manifest.label).toBe('Unraid');
    expect(unraid.collector.tiers).toEqual(linux.collector.tiers);
    const unraidManifest = unraid.manifest as unknown as Record<string, unknown>;
    const linuxManifestValue = linux.manifest as unknown as Record<string, unknown>;
    expect(unraidManifest.terminal).toEqual(linuxManifestValue.terminal);
    // Provisioning merges step by step: the child overrides serviceAccount and keeps every other step.
    const parentSteps = linuxManifestValue.provisioning as Record<string, unknown>;
    const mergedSteps = unraidManifest.provisioning as Record<string, unknown>;
    for (const key of Object.keys(parentSteps)) {
      if (key === 'serviceAccount') continue;
      expect(mergedSteps[key], key).toEqual(parentSteps[key]);
    }
    expect((mergedSteps.serviceAccount as { actions: unknown[] }).actions).toHaveLength(7);
    expect((mergedSteps as { mode?: string }).mode).toBe('package');
    expect(unraidManifest.power).toEqual(linuxManifestValue.power);
    expect(unraidManifest.wol).toEqual(linuxManifestValue.wol);
    expect(unraidManifest.detect).toEqual(linuxManifestValue.detect);
    expect(unraid.manifest.shellVerifyTimeoutMs).toBe(linux.manifest.shellVerifyTimeoutMs);
  });

  it('parity: collector, terminal, power, provisioning and shell verification match Linux', () => {
    const unraid = getAdapter('unraid');
    const linux = getAdapter('linux');
    for (const tier of linux.collector.tiers) {
      expect(unraid.collector.buildInvocation(tier.probes)).toEqual(linux.collector.buildInvocation(tier.probes));
    }
    expect(unraid.collector.buildInvocation(['system']).stdin).toContain('@@OSTYPE');
    expect(unraid.collector.splitSections('@@BOSUN stat\none\n@@BOSUN end\n'))
      .toEqual(linux.collector.splitSections('@@BOSUN stat\none\n@@BOSUN end\n'));
    expect(unraid.powerCommand('shutdown')).toBe(linux.powerCommand('shutdown'));
    expect(unraid.powerCommand('restart')).toBe(linux.powerCommand('restart'));
    expect(unraid.shellVerify.timeoutMs).toBe(linux.shellVerify.timeoutMs);
    expect(unraid.shellVerify.invocation()).toEqual(linux.shellVerify.invocation());
    expect(unraid.execInvocation('echo hi', { stdin: 'x' })).toEqual(linux.execInvocation('echo hi', { stdin: 'x' }));
  });
});

describe('widget resolution follows the package chain', () => {
  beforeEach(() => {
    // Building an adapter publishes the extends map the resolution helpers use.
    getAdapter('unraid');
  });

  it('returns [id, parent] for an extends package and [id] otherwise', () => {
    expect(platformChain('unraid')).toEqual(['unraid', 'linux']);
    expect(platformChain('linux')).toEqual(['linux']);
    expect(platformChain('freebsd')).toEqual(['freebsd']);
    expect(platformChain('openbsd')).toEqual(['openbsd']);
  });

  it('prefers the child script file, then falls back to the parent', () => {
    expect(scriptFileFor({ files: { linux: 'scripts/linux.sh', unraid: 'scripts/unraid.sh' } }, 'unraid'))
      .toBe('scripts/unraid.sh');
    expect(scriptFileFor({ files: { linux: 'scripts/linux.sh' } }, 'unraid')).toBe('scripts/linux.sh');
    expect(scriptFileFor({ linux: 'scripts/linux.sh' }, 'unraid')).toBe('scripts/linux.sh');
  });

  it('still refuses a script with no entry in the chain', () => {
    expect(scriptFileFor({ files: { freebsd: 'scripts/freebsd.sh' } }, 'unraid')).toBeNull();
  });

  it('prefers the child include list and never concatenates the parent list', () => {
    expect(includePathsFor({ include: { linux: ['lib/linux.sh'], unraid: ['lib/unraid.sh'] } }, 'unraid'))
      .toEqual(['lib/unraid.sh']);
    expect(includePathsFor({ include: { linux: ['lib/linux.sh'] } }, 'unraid')).toEqual(['lib/linux.sh']);
    expect(includePathsFor({ include: { freebsd: ['lib/freebsd.sh'] } }, 'unraid')).toEqual([]);
  });

  it('prefers the child command, then falls back to the parent command and old alias', () => {
    expect(commandFor({ commands: { linux: 'echo linux', unraid: 'echo unraid' } }, 'unraid')).toBe('echo unraid');
    expect(commandFor({ commands: { linux: 'echo linux' } }, 'unraid')).toBe('echo linux');
    expect(commandFor({ command: 'echo alias' }, 'unraid')).toBe('echo alias');
    expect(commandFor({ commands: { freebsd: 'echo bsd' } }, 'unraid')).toBeNull();
  });

  it('covers a Linux widget on Unraid, but not an Unraid-only widget on Linux', () => {
    expect(supportsCovers(['linux'], 'unraid', 'posix')).toBe(true);
    expect(supportsCovers(['family:posix'], 'unraid', 'posix')).toBe(true);
    expect(supportsCovers(['unraid'], 'linux', 'posix')).toBe(false);
    expect(supportsCovers(['unraid'], 'unraid', 'posix')).toBe(true);
    expect(supportsCovers(['freebsd'], 'unraid', 'posix')).toBe(false);
  });
});
