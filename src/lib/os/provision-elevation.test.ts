/**
 * How a non-root admin becomes root during provisioning is pluggable: a package may list methods (sudo, doas, ...)
 * in `provisioning.elevation`, and a package without a list keeps today's `sudo -S` exactly.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { createRequire } from 'module';
import { readOsExample } from './os-example';

const h = vi.hoisted(() => ({ probeStdout: '', calls: [] as string[], stdins: [] as string[] }));

vi.mock('@/lib/ssh/admin-exec', async importOriginal => {
  const actual = await importOriginal<typeof import('@/lib/ssh/admin-exec')>();
  return {
    ...actual,
    sshExec: async (_config: unknown, command: unknown) => {
      h.calls.push(typeof command === 'string' ? command : (command as { command: string }).command);
      h.stdins.push(typeof command === 'string' ? '' : (command as { stdin: string }).stdin);
      return { stdout: h.probeStdout, stderr: '', exitCode: 0 };
    },
  };
});
vi.mock('@/lib/db/rqlite-client', () => ({ rqlite: { query: async () => ({ values: [] }), execute: async () => ({}) } }));
vi.mock('@/lib/audit/logger', () => ({ logAudit: async () => undefined, AuditActions: {} }));

import {
  asRootCommand, elevationProbeCommand, parseElevationProbe, SUDO_ELEVATION, type ElevationMethod,
} from '@/lib/ssh/admin-exec';
import { resolveElevation, noElevationMessage } from './provision-run';
import type { ProvisioningManifest } from './provision-render';

const require = createRequire(import.meta.url);
const { validateProvisioningSection } = require('./manifest-provisioning') as {
  validateProvisioningSection(manifest: unknown, ctx?: { readFile?: (p: string) => string }): string | null;
};

const admin = { host: 'h', port: 22, username: 'admin', password: 'pw' };
const root = { ...admin, username: 'root' };
const DOAS: ElevationMethod = { id: 'doas', check: 'doas -n true', command: 'doas -n {{run}}', stdin: 'none' };
const decode = (command: string) => Buffer.from((command.match(/'([A-Za-z0-9+/=]+)'/) as RegExpMatchArray)[1], 'base64').toString('utf8');

beforeEach(() => { h.calls = []; h.stdins = []; h.probeStdout = ''; });

describe('asRootCommand', () => {
  it('keeps sudo with the password on stdin when no method is given, exactly as before', () => {
    const result = asRootCommand(admin, 'pw', 'echo hi');
    expect(result.command).toMatch(/^sudo -S -p '' sh -c "\$\(printf %s '[A-Za-z0-9+/=]+' \| base64 -d\)"$/);
    expect(result.stdin).toBe('pw\n');
    expect(decode(result.command)).toBe('exec </dev/null\necho hi');
    expect(asRootCommand(admin, 'pw', 'echo hi', SUDO_ELEVATION)).toEqual(result);
  });

  it('does not elevate for root, whatever the method', () => {
    for (const method of [undefined, SUDO_ELEVATION, DOAS]) {
      const result = asRootCommand(root, 'pw', 'id', method);
      expect(result.command).toMatch(/^sh -c "\$\(printf %s '/);
      expect(result.command).not.toMatch(/sudo|doas/);
      expect(result.stdin).toBe('');
    }
  });

  it('wraps the script in a method that takes no password: doas -n, nothing on stdin', () => {
    const result = asRootCommand(admin, 'pw', 'pw useradd x', DOAS);
    expect(result.command).toMatch(/^doas -n sh -c "\$\(printf %s '/);
    expect(result.stdin).toBe('');
    expect(decode(result.command)).toContain('pw useradd x');
    expect(result.command).not.toContain('pw\n');
  });

  it('works for any command template, not only sudo and doas (the password goes in on stdin only when asked)', () => {
    const custom: ElevationMethod = { id: 'priv', check: 'command -v pfexec', command: 'pfexec -P all {{run}}', stdin: 'none' };
    expect(asRootCommand(admin, 'pw', 'id', custom).command.startsWith('pfexec -P all sh -c ')).toBe(true);
    const withPassword: ElevationMethod = { id: 'su', check: 'true', command: 'su -m root -c {{run}}', stdin: 'password' };
    expect(asRootCommand(admin, 'pw', 'id', withPassword).stdin).toBe('pw\n');
  });
});

describe('the elevation probe', () => {
  const methods = [SUDO_ELEVATION, DOAS];

  it('tests the methods in order and names the first that works', () => {
    const script = decode(elevationProbeCommand(methods, 'pw').command);
    expect(script.indexOf("sudo -S -p '' true")).toBeLessThan(script.indexOf('doas -n true'));
    expect(script).toContain('echo BOSUN_ELEVATION=sudo');
    expect(script).toContain('echo BOSUN_ELEVATION=doas');
    expect(script.trim().split('\n').pop()).toBe('echo BOSUN_ELEVATION=none');
  });

  it('runs as sh, not the admin login shell, and keeps the password out of the command text', () => {
    const probe = elevationProbeCommand(methods, 'hunter2');
    expect(probe.command).toMatch(/^sh -c "\$\(printf %s '/);
    expect(probe.command).not.toContain('hunter2');
    expect(decode(probe.command)).not.toContain('hunter2');
    expect(probe.stdin).toBe('hunter2\n');
  });

  it('feeds the password only to checks of methods that take it', () => {
    const script = decode(elevationProbeCommand(methods, 'pw').command);
    expect(script).toContain('IFS= read -r BOSUN_PW');
    expect(script).toContain(`printf '%s\\n' "$BOSUN_PW" | ( sudo -S -p '' true )`);
    expect(script).toContain('( doas -n true ) </dev/null');
  });

  it('parses the answer', () => {
    expect(parseElevationProbe('BOSUN_ELEVATION=doas\n', methods)).toBe(DOAS);
    expect(parseElevationProbe('motd text\nBOSUN_ELEVATION=sudo\n', methods)).toBe(SUDO_ELEVATION);
    expect(parseElevationProbe('BOSUN_ELEVATION=none\n', methods)).toBeNull();
    expect(parseElevationProbe('', methods)).toBeNull();
    expect(parseElevationProbe('BOSUN_ELEVATION=rogue\n', methods)).toBeNull();
  });
});

describe('resolveElevation', () => {
  const section = (methods?: ElevationMethod[]) => ({ elevation: methods ? { methods } : undefined } as unknown as ProvisioningManifest);

  it('needs no SSH round trip for root or for a package without a list', async () => {
    expect(await resolveElevation({ ...root }, section([SUDO_ELEVATION, DOAS]))).toBe(true);
    expect(await resolveElevation({ ...admin }, section())).toBe(true);
    expect(h.calls).toEqual([]);
  });

  it('uses the method the probe picks, and commandFor-style wrapping follows it', async () => {
    h.probeStdout = 'BOSUN_ELEVATION=doas\n';
    const config = { ...admin };
    expect(await resolveElevation(config, section([SUDO_ELEVATION, DOAS]))).toBe(true);
    expect(h.calls).toHaveLength(1);
    expect(decode(h.calls[0])).toContain('doas -n true');
    expect(h.stdins[0]).toBe('pw\n');
  });

  it('returns false when no method works for the admin', async () => {
    h.probeStdout = 'BOSUN_ELEVATION=none\n';
    expect(await resolveElevation({ ...admin }, section([SUDO_ELEVATION, DOAS]))).toBe(false);
    expect(noElevationMessage(section([SUDO_ELEVATION, DOAS]), 'bob')).toMatch(/"bob" cannot become root.*sudo or doas.*Use root/);
  });

  it('tells the admin that a doas rule must not ask for a password (doas takes none from Bosun)', () => {
    const message = noElevationMessage(section([SUDO_ELEVATION, DOAS]), 'bob');
    expect(message).toContain('Bosun cannot type a password into doas');
    expect(message).toContain('permit nopass bob');
    expect(message).toContain('passwordless sudo');
  });

  it('adds no doas advice for a package whose methods all take a password', () => {
    const message = noElevationMessage(section([SUDO_ELEVATION]), 'bob');
    expect(message).toMatch(/"bob" cannot become root.*sudo is not usable/);
    expect(message).not.toContain('nopass');
    expect(message).not.toContain('Bosun cannot type');
  });
});

describe('provisioning.elevation in a manifest', () => {
  const base = () => {
    const manifest = JSON.parse(JSON.stringify(readOsExample().manifest)) as Record<string, any>;
    manifest.requires = { api: 3 };
    manifest.provisioning.elevation = { methods: [
      { id: 'sudo', check: 'command -v sudo >/dev/null 2>&1', command: "sudo -S -p '' {{run}}", stdin: 'password' },
      { id: 'doas', check: 'doas -n true', command: 'doas -n {{run}}', stdin: 'none' },
    ] };
    return manifest;
  };
  const ctx = { readFile: (file: string) => readOsExample().files[file] };
  const problem = (edit: (m: Record<string, any>) => void) => { const m = base(); edit(m); return validateProvisioningSection(m, ctx); };

  it('accepts a list of methods', () => {
    expect(validateProvisioningSection(base(), ctx)).toBeNull();
  });

  it('needs the package to say it requires OS API level 3', () => {
    expect(problem(m => { m.requires = { api: 2 }; })).toMatch(/needs "requires": \{ "api": 3 \}/);
    expect(problem(m => { delete m.requires; })).toMatch(/requires/);
  });

  it('rejects a command without {{run}}, with two, or with a newline', () => {
    expect(problem(m => { m.provisioning.elevation.methods[1].command = 'doas -n sh'; })).toMatch(/exactly once/);
    expect(problem(m => { m.provisioning.elevation.methods[1].command = 'doas {{run}} {{run}}'; })).toMatch(/exactly once/);
    expect(problem(m => { m.provisioning.elevation.methods[1].command = 'doas -n {{run}}\nid'; })).toMatch(/one line/);
  });

  it('rejects a bad id, a repeated id, a bad stdin, an empty or multi-line check, unknown keys and too many methods', () => {
    expect(problem(m => { m.provisioning.elevation.methods[0].id = 'Sudo!'; })).toMatch(/\.id must be/);
    expect(problem(m => { m.provisioning.elevation.methods[1].id = 'sudo'; })).toMatch(/used twice/);
    expect(problem(m => { m.provisioning.elevation.methods[0].stdin = 'file'; })).toMatch(/stdin must be/);
    expect(problem(m => { m.provisioning.elevation.methods[0].check = ''; })).toMatch(/check/);
    expect(problem(m => { m.provisioning.elevation.methods[0].check = 'true\ntrue'; })).toMatch(/one line/);
    expect(problem(m => { m.provisioning.elevation.methods[0].extra = 1; })).toMatch(/not a known key/);
    expect(problem(m => { m.provisioning.elevation.extra = 1; })).toMatch(/not a known key/);
    expect(problem(m => { m.provisioning.elevation.methods = []; })).toMatch(/1-5 methods/);
    expect(problem(m => { m.provisioning.elevation.methods = Array.from({ length: 6 }, (_, i) => ({ id: `m${i}`, check: 'true', command: 'x {{run}}', stdin: 'none' })); })).toMatch(/1-5 methods/);
  });

  it('leaves a package without the list valid, as before', () => {
    const m = base();
    delete m.provisioning.elevation;
    m.requires = { api: 1 };
    expect(validateProvisioningSection(m, ctx)).toBeNull();
  });
});
