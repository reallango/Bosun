/** `runServerCommand`: the non-admin and service accounts, the same library calls as the REST exec routes, and audit. */
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { execFileSync, spawn, spawnSync } from 'node:child_process';
import { mkdtempSync, writeFileSync, chmodSync, existsSync, symlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';

const h = vi.hoisted(() => ({
  userRuns: [] as Array<{ command: string; timeoutMs?: number }>,
  serviceRuns: [] as Array<{ command: string; timeoutMs?: number }>,
  audits: [] as Array<Record<string, unknown>>,
  userResult: { stdout: 'user out', stderr: '', exitCode: 0, timedOut: false },
  serviceResult: { stdout: 'root out', stderr: 'warn', exitCode: 3, timedOut: false },
  platform: 'linux',
  failService: false,
  rateAllowed: true,
  serviceDelayMs: 0,
}));

vi.mock('@/lib/ssh/shell-target', () => ({
  loadShellTarget: async () => ({ config: { username: 'deploy', host: 'h', port: 22, privateKey: 'k' }, platform: h.platform }),
  assertShellAccountSafe: async () => {},
  runOnShellTarget: async (_target: unknown, command: string, opts: { timeoutMs?: number }) => {
    h.userRuns.push({ command, timeoutMs: opts.timeoutMs });
    return h.userResult;
  },
}));
vi.mock('@/lib/ssh/connection-pool', () => ({
  loadServerTarget: async () => ({ config: { username: 'root', host: 'h', port: 22, privateKey: 'k' }, platform: h.platform }),
  runOnServerId: async (_id: string, command: string, opts: { timeoutMs?: number }) => {
    h.serviceRuns.push({ command, timeoutMs: opts.timeoutMs });
    if (h.failService) throw new Error('ssh down');
    if (h.serviceDelayMs) await new Promise((r) => setTimeout(r, h.serviceDelayMs));
    return h.serviceResult;
  },
}));
vi.mock('@/lib/audit/logger', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/audit/logger')>();
  return { ...actual, logAudit: async (entry: Record<string, unknown>) => { h.audits.push(entry); } };
});
vi.mock('@/lib/utils/rate-limiter', () => ({ consumeActionRateLimit: () => ({ allowed: h.rateAllowed }) }));

import { commandRateLimited, containerExecLine, runContainerCommand, runServerCommand, withRemoteTimeout, REMOTE_TIMEOUT_GRACE_MS } from './run-command';
import { getAdapter } from '@/lib/os/registry';
import { execScript, PS_STDIN_INNER, SCRIPT_ACK, SCRIPT_END_MARKER } from '@/lib/collect/windows';

/** The report appended to a Windows command (see PlatformAdapter.reportExitCode). */
const EXIT_REPORT = '\n\nif (-not $?) { if (Get-Variable LASTEXITCODE -ValueOnly -ErrorAction SilentlyContinue) { exit $LASTEXITCODE }; exit 1 }';
const reported = (command: string) => Buffer.from(command + EXIT_REPORT, 'utf16le').toString('base64');

describe('runServerCommand', () => {
  beforeEach(() => {
    h.userRuns.length = 0; h.serviceRuns.length = 0; h.audits.length = 0;
    h.failService = false; h.rateAllowed = true; h.platform = 'linux'; h.serviceDelayMs = 0;
  });

  it('runs as the non-admin account for as=user, with the given timeout', async () => {
    const r = await runServerCommand({ serverId: 'srv-1', command: '  uptime  ', as: 'user', timeoutMs: 5_000, userId: 'u1', ip: '10.0.0.1' });
    expect(h.userRuns).toHaveLength(1);
    // The channel outlives the host's own deadline, so the host can still report what ran and that it was stopped.
    expect(h.userRuns[0].timeoutMs).toBe(5_000 + REMOTE_TIMEOUT_GRACE_MS);
    expect(h.userRuns[0].command).toContain('timeout -k 5 5 ');
    expect(h.userRuns[0].command).toContain(`timeout -k 5 5 "$S" -c 'uptime'`);
    expect(h.serviceRuns).toHaveLength(0);
    expect(r).toMatchObject({ stdout: 'user out', stderr: '', exitCode: 0, as: 'user', account: 'deploy' });
    expect(h.audits[0]).toMatchObject({ action: 'server.shell_exec', status: 'success', serverId: 'srv-1', userId: 'u1' });
    expect(String(h.audits[0].details)).toContain('deploy: uptime');
  });

  it('runs as the service account for as=service', async () => {
    const r = await runServerCommand({ serverId: 'srv-1', command: 'id', as: 'service', timeoutMs: 1_000, userId: 'u1' });
    expect(h.serviceRuns).toHaveLength(1);
    expect(h.serviceRuns[0].timeoutMs).toBe(1_000 + REMOTE_TIMEOUT_GRACE_MS);
    expect(h.serviceRuns[0].command).toContain(`timeout -k 5 1 "$S" -c 'id'`);
    expect(h.userRuns).toHaveLength(0);
    expect(r).toMatchObject({ stdout: 'root out', stderr: 'warn', exitCode: 3, as: 'service', account: 'root' });
    expect(h.audits[0]).toMatchObject({ action: 'server.exec', status: 'failure' });
  });

  it('reports a run stopped by the remote timeout as timed out', async () => {
    h.serviceResult = { stdout: '', stderr: '', exitCode: 124, timedOut: false };
    const r = await runServerCommand({ serverId: 'srv-1', command: 'sleep 20', as: 'service', timeoutMs: 3_000 });
    expect(r.timedOut).toBe(true);
  });

  it('reports exit 137 as a timeout only once the deadline has passed (timeout -k killed a command that ignored TERM)', async () => {
    h.serviceResult = { stdout: 'before', stderr: 'Killed', exitCode: 137, timedOut: false };
    // Killed straight away (out of memory, say): not a timeout.
    expect((await runServerCommand({ serverId: 'srv-1', command: 'x', as: 'service', timeoutMs: 1_000 })).timedOut).toBe(false);
    // Killed after the deadline: timeout -k did it.
    h.serviceDelayMs = 1_050;
    const r = await runServerCommand({ serverId: 'srv-1', command: 'trap "" TERM; sleep 30', as: 'service', timeoutMs: 1_000 });
    expect(r).toMatchObject({ timedOut: true, exitCode: 137, stdout: 'before' });
  });

  it('gives a Windows command its deadline too', async () => {
    h.platform = 'windows';
    await runServerCommand({ serverId: 'srv-1', command: 'Get-Process', as: 'service', timeoutMs: 3_000 });
    expect(h.serviceRuns[0].command).toContain(`'-EncodedCommand','${reported('Get-Process')}'`);
    expect(h.serviceRuns[0].command).toContain('WaitForExit(3000)');
  });

  it('records the approver and request on an approved run', async () => {
    await runServerCommand({ serverId: 'srv-1', command: 'id', as: 'user', userId: 'u1', approvedBy: 'admin', requestId: 'req-1' });
    expect(String(h.audits[0].details)).toContain('approved by admin (request req-1)');
  });

  it('rejects an empty or over-long command before connecting', async () => {
    await expect(runServerCommand({ serverId: 'srv-1', command: '  ', as: 'user' })).rejects.toMatchObject({ code: 'COMMAND_REQUIRED' });
    await expect(runServerCommand({ serverId: 'srv-1', command: 'x'.repeat(4001), as: 'user' })).rejects.toMatchObject({ code: 'COMMAND_TOO_LONG' });
    expect(h.userRuns).toHaveLength(0);
  });

  it('audits a failure and rethrows it', async () => {
    h.failService = true;
    await expect(runServerCommand({ serverId: 'srv-1', command: 'id', as: 'service' })).rejects.toThrow('ssh down');
    expect(h.audits[0]).toMatchObject({ action: 'server.exec', status: 'failure' });
  });
});

describe('runContainerCommand', () => {
  beforeEach(() => { h.serviceRuns.length = 0; h.audits.length = 0; h.failService = false; h.platform = 'linux'; h.serviceResult = { stdout: 'root out', stderr: 'warn', exitCode: 3, timedOut: false }; });

  it('runs the command in a shell inside the container, not in the host shell', async () => {
    const r = await runContainerCommand({ serverId: 'srv-1', container: 'web-1', command: 'nginx -t' });
    expect(h.serviceRuns[0].command).toContain(`docker exec '\\''web-1'\\'' sh -c '\\''nginx -t'\\''`);
    expect(h.serviceRuns[0].command).not.toMatch(/docker exec 'web-1' nginx/);
    expect(r.as).toBe('service');
  });

  it('refuses an invalid container name', async () => {
    await expect(runContainerCommand({ serverId: 'srv-1', container: "x'; rm -rf /", command: 'id' })).rejects.toMatchObject({ code: 'INVALID_CONTAINER' });
    expect(h.serviceRuns).toHaveLength(0);
  });

  it('reports a container without a POSIX shell instead of running anything on the host', async () => {
    h.serviceResult = { stdout: '', stderr: 'OCI runtime exec failed: exec failed: unable to start container process: exec: "sh": executable file not found in $PATH: unknown', exitCode: 126, timedOut: false };
    await expect(runContainerCommand({ serverId: 'srv-1', container: 'distroless', command: 'id' }))
      .rejects.toMatchObject({ code: 'CONTAINER_NO_SHELL' });
    expect(h.serviceRuns[0].command).toContain('sh -c');
  });

  // The host command is executed with a real shell and a `docker` that only prints its arguments: whatever the caller
  // sends must reach `docker` as one argument and must not run on the host.
  describe('host command injection', () => {
    const payloads = [
      'true; id; hostname',
      'id && hostname',
      'echo $(id)',
      'echo `id`',
      'echo one\ntouch CANARY',
      'cat /etc/hostname | id',
      "echo '; id;'",
    ];

    function harness() {
      const dir = mkdtempSync(path.join(tmpdir(), 'bosun-exec-'));
      const bin = path.join(dir, 'bin');
      execFileSync('mkdir', ['-p', bin]);
      writeFileSync(path.join(bin, 'docker'), '#!/bin/sh\nfor a in "$@"; do printf \'%s\\n--\\n\' "$a"; done\n');
      chmodSync(path.join(bin, 'docker'), 0o755);
      return { dir, env: { ...process.env, PATH: `${bin}:${process.env.PATH}` } };
    }

    /** The arguments the fake `docker` received (each printed as `<arg>\\n--\\n`). */
    function argvOf(stdout: string): string[] {
      const parts = stdout.split('\n--\n');
      if (parts[parts.length - 1] === '') parts.pop();
      return parts;
    }

    for (const payload of payloads) {
      it(`passes ${JSON.stringify(payload)} to the container as one argument`, async () => {
        h.serviceRuns.length = 0;
        h.serviceResult = { stdout: '', stderr: '', exitCode: 0, timedOut: false };
        await runContainerCommand({ serverId: 'srv-1', container: 'web-1', command: payload });
        const { dir, env } = harness();
        const stdout = execFileSync('sh', ['-c', h.serviceRuns[0].command], { cwd: dir, env, encoding: 'utf8' });
        expect(argvOf(stdout)).toEqual(['exec', 'web-1', 'sh', '-c', payload]);
        expect(existsSync(path.join(dir, 'CANARY'))).toBe(false);
        expect(stdout).not.toContain('uid=');
      });
    }

    it('also sends a payload that tries to close the quote as one argument', async () => {
      h.serviceRuns.length = 0;
      h.serviceResult = { stdout: '', stderr: '', exitCode: 0, timedOut: false };
      const payload = `x'; id; echo '`;
      await runContainerCommand({ serverId: 'srv-1', container: 'web-1', command: payload });
      const { dir, env } = harness();
      const stdout = execFileSync('sh', ['-c', h.serviceRuns[0].command], { cwd: dir, env, encoding: 'utf8' });
      expect(argvOf(stdout)).toEqual(['exec', 'web-1', 'sh', '-c', payload]);
      expect(stdout).not.toContain('uid=');
    });
  });
});

/** The `docker exec` line for a container, and the inner script that runs on a Windows host. */
const CONTAINER_LINE_RE = /^docker exec '([^']+)' sh -c '(.+)'$/;
/** `set -f;IFS=;x=$(echo <base64>|base64 -d)&&exec sh -c $x`, with the base64 captured. */
const INNER_SCRIPT_RE = /^set -f;IFS=;x=\$\(echo ([A-Za-z0-9+/=]+)\|base64 -d\)&&exec sh -c \$x$/;

/** The script between the outer single quotes: what the container's `sh -c` receives. */
function innerScriptOf(line: string): string {
  const m = CONTAINER_LINE_RE.exec(line);
  if (!m) throw new Error(`not a docker exec line: ${line}`);
  return m[2];
}

/** The command the inner script decodes and runs. */
function commandOf(inner: string): string {
  const m = INNER_SCRIPT_RE.exec(inner);
  if (!m) throw new Error(`not the base64 inner script: ${inner}`);
  return Buffer.from(m[1], 'base64').toString('utf8');
}

interface ShellRun { stdout: string; stderr: string; status: number | null }
interface ShellRunner {
  name: string;
  /** The shell the container's `sh` stands for, for a PATH that has no base64. */
  shell: string;
  run(script: string, opts?: { input?: string; path?: string; cwd?: string }): ShellRun;
}

/**
 * A shell that can be a container's `sh`. The generated inner script is run in each one that exists here: dash (Debian's
 * sh), bash and BusyBox ash (the three a container is likely to have). BusyBox gets `sh` and `base64` symlinked to itself
 * so its own applets run the command, not the host's.
 */
function shellRunners(): ShellRunner[] {
  const busybox = spawnSync('sh', ['-c', 'command -v busybox'], { encoding: 'utf8' }).stdout?.trim() || '';
  const hasBusybox = !!busybox && spawnSync(busybox, ['sh', '-c', 'exit 0'], { encoding: 'utf8' }).status === 0;
  let busyboxPath = '';
  if (hasBusybox) {
    const dir = mkdtempSync(path.join(tmpdir(), 'bosun-busybox-'));
    for (const applet of ['sh', 'base64']) symlinkSync(busybox, path.join(dir, applet));
    busyboxPath = `${dir}:${process.env.PATH ?? ''}`;
  }
  const runner = (name: string, bin: string, prefix: string[], shell: string, defaultPath?: string): ShellRunner => ({
    name,
    shell,
    run: (script, opts = {}) => {
      const r = spawnSync(bin, [...prefix, script], {
        encoding: 'utf8', input: opts.input ?? '', cwd: opts.cwd,
        env: { ...process.env, PATH: opts.path ?? defaultPath ?? process.env.PATH },
      });
      return { stdout: r.stdout ?? '', stderr: r.stderr ?? '', status: r.status };
    },
  });
  const out: ShellRunner[] = [];
  if (existsSync('/usr/bin/dash')) out.push(runner('dash', '/usr/bin/dash', ['-c'], '/usr/bin/dash'));
  if (existsSync('/usr/bin/bash')) out.push(runner('bash', '/usr/bin/bash', ['-c'], '/usr/bin/bash'));
  if (hasBusybox) out.push(runner('BusyBox ash', busybox, ['sh', '-c'], busybox, busyboxPath));
  return out;
}

/**
 * A Windows host parses the `docker exec` line itself, in PowerShell, where `'\''` does not escape a quote. Whatever the
 * caller sends must therefore never appear in the PowerShell source: it is base64 and decoded inside the container.
 * The inner script is run here in real shells (dash, bash, BusyBox ash) and, where pwsh exists, the whole line is run
 * with a fake `docker` function.
 */
describe('containerExecLine on a Windows host', () => {
  const pwsh = process.env.BOSUN_PWSH || 'pwsh';
  const hasPwsh = (() => {
    try { return spawnSync(pwsh, ['-NoProfile', '-NonInteractive', '-Command', 'exit 0'], { timeout: 60_000 }).status === 0; } catch { return false; }
  })();

  function dockerHook(): string {
    const dir = mkdtempSync(path.join(tmpdir(), 'bosun-pwsh-'));
    const script = path.join(dir, 'docker-hook.ps1');
    writeFileSync(script, [
      'param([string]$Line)',
      // A fake `docker`: print every argument it was given, one `ARG>>` line each.
      'function global:docker { foreach ($a in $args) { [Console]::Out.WriteLine("ARG>>" + $a) } }',
      'Invoke-Expression $Line',
      '',
    ].join('\n'));
    return script;
  }

  function argvOf(stdout: string): string[] {
    return stdout.split('\n').filter(line => line.startsWith('ARG>>')).map(line => line.slice(5).replace(/\r$/, ''));
  }

  const payloads = [
    'true; Write-Output HOSTINJECTED',
    `a'; Write-Output HOSTINJECTED; 'b`,
    `a’; Write-Output HOSTINJECTED; ‘b`,
    `a”; Write-Output HOSTINJECTED; “b`,
    `x'; $(Write-Output HOSTINJECTED); 'y`,
    'echo $(id) `id`',
    'echo one\nWrite-Output HOSTINJECTED',
    `echo '; Write-Output HOSTINJECTED;'`,
  ];

  it('keeps the caller text out of the line PowerShell parses', () => {
    for (const payload of payloads) {
      const line = containerExecLine('windows', 'web-1', payload);
      // Only the container name and base64: no quotes, `$( )`, backticks, newlines or any other caller text.
      expect(line).toMatch(/^docker exec 'web-1' sh -c 'set -f;IFS=;x=\$\(echo [A-Za-z0-9+/=]+\|base64 -d\)&&exec sh -c \$x'$/);
      expect(line).not.toContain(payload);
      expect(line).not.toContain('HOSTINJECTED');
      expect(commandOf(innerScriptOf(line))).toBe(payload);
    }
  });

  it('leaves Linux, Unraid and FreeBSD as they are', () => {
    const posix = `docker exec 'web-1' sh -c 'nginx -t'`;
    expect(containerExecLine('linux', 'web-1', 'nginx -t')).toBe(posix);
    expect(containerExecLine('unraid', 'web-1', 'nginx -t')).toBe(posix);
    expect(containerExecLine('freebsd', 'web-1', 'nginx -t')).toBe(posix);
  });

  it('fails closed for an unknown platform', () => {
    expect(() => containerExecLine('plan9', 'web-1', 'id')).toThrow(/Unknown platform/i);
  });

  // Commands that only print: if the inner script split or expanded them, the output would differ.
  const cases: Array<{ name: string; command: string; stdout: string }> = [
    { name: 'spaces', command: "printf '%s\\n' 'a b  c'", stdout: 'a b  c\n' },
    { name: 'glob characters', command: "printf '%s\\n' 'a*?[x]'", stdout: 'a*?[x]\n' },
    { name: 'quotes', command: `printf '%s\\n' "d 'single'" '"double"'`, stdout: `d 'single'\n"double"\n` },
    { name: '$ and backticks', command: "printf '%s\\n' '$HOME $(id) ${x} `id`'", stdout: '$HOME $(id) ${x} `id`\n' },
    { name: 'typographic quotes', command: "printf '%s\\n' '‘a’ “b”'", stdout: '‘a’ “b”\n' },
    { name: 'UTF-8', command: "printf '%s\\n' 'héllo ✓ 日本語'", stdout: 'héllo ✓ 日本語\n' },
    { name: 'newlines', command: 'echo one\necho two', stdout: 'one\ntwo\n' },
  ];

  for (const runner of shellRunners()) {
    describe(`the inner script under ${runner.name}`, () => {
      it('runs the command with its spaces, globs, quotes, newlines, $, backticks, typographic quotes and UTF-8 intact', () => {
        for (const c of cases) {
          const inner = innerScriptOf(containerExecLine('windows', 'web-1', c.command));
          expect(commandOf(inner)).toBe(c.command);
          expect({ name: c.name, ...runner.run(inner) }).toEqual({ name: c.name, stdout: c.stdout, stderr: '', status: 0 });
        }
      });

      it('passes the exit code on', () => {
        const inner = innerScriptOf(containerExecLine('windows', 'web-1', "printf 'kept\\n'; exit 7"));
        expect(runner.run(inner)).toEqual({ stdout: 'kept\n', stderr: '', status: 7 });
      });

      it('does not expand the command itself as a glob', () => {
        const dir = mkdtempSync(path.join(tmpdir(), 'bosun-glob-'));
        // A file named like the whole command: without `set -f` the outer shell would turn `echo a*` into its name.
        for (const name of ['a1', 'a2', 'echo a1']) writeFileSync(path.join(dir, name), '');
        const inner = innerScriptOf(containerExecLine('windows', 'web-1', 'echo a*'));
        expect(runner.run(inner, { cwd: dir })).toEqual({ stdout: 'a1 a2\n', stderr: '', status: 0 });
      });

      it('gives the command the container\'s stdin, not the rest of the script', () => {
        const cat = runner.run(innerScriptOf(containerExecLine('windows', 'web-1', 'cat')), { input: 'STDIN-MARKER\n' });
        expect(cat).toEqual({ stdout: 'STDIN-MARKER\n', stderr: '', status: 0 });
        const both = runner.run(innerScriptOf(containerExecLine('windows', 'web-1', 'cat\necho AFTER')), { input: 'payload-line\n' });
        expect(both).toEqual({ stdout: 'payload-line\nAFTER\n', stderr: '', status: 0 });
      });

      it('exits 127 when base64 is missing, so a missing base64 cannot look like success', () => {
        // A PATH with `sh` and nothing else: the command must not run and the caller must not be told it did.
        const dir = mkdtempSync(path.join(tmpdir(), 'bosun-nob64-'));
        symlinkSync(runner.shell, path.join(dir, 'sh'));
        const r = runner.run(innerScriptOf(containerExecLine('windows', 'web-1', 'id')), { path: dir });
        expect(r.stdout).toBe('');
        expect(r.status).toBe(127);
        expect(r.stderr).toMatch(/base64: (command )?not found/i);
      });
    });
  }

  it.skipIf(!hasPwsh)('runs the line under pwsh: nothing reaches the host and the command arrives intact', () => {
    const script = dockerHook();
    const dir = path.dirname(script);
    for (const payload of payloads) {
      const canary = path.join(dir, 'CANARY');
      const line = containerExecLine('windows', 'web-1', payload);
      const r = spawnSync(pwsh, ['-NoProfile', '-NonInteractive', '-File', script, line], { encoding: 'utf8', timeout: 60_000 });
      const argv = argvOf(r.stdout);
      expect(r.stdout).not.toContain('HOSTINJECTED');
      expect(existsSync(canary)).toBe(false);
      expect(argv.slice(0, 4)).toEqual(['exec', 'web-1', 'sh', '-c']);
      expect(commandOf(argv[4] ?? '')).toBe(payload);
    }
  });

  it.skipIf(!hasPwsh)('does not run a payload that writes a file on the host', () => {
    const script = dockerHook();
    const canary = path.join(path.dirname(script), 'CANARY');
    const payload = `a'; New-Item -Path '${canary}' -ItemType File -Force; Write-Output HOSTINJECTED; 'b`;
    const r = spawnSync(pwsh, ['-NoProfile', '-NonInteractive', '-File', script, containerExecLine('windows', 'web-1', payload)], { encoding: 'utf8', timeout: 60_000 });
    expect(r.stdout).not.toContain('HOSTINJECTED');
    expect(existsSync(canary)).toBe(false);
    expect(commandOf(argvOf(r.stdout)[4] ?? '')).toBe(payload);
  });
});

/**
 * The exit-code report run in real PowerShell, where there is one: the `-EncodedCommand` form a Windows command runs
 * in (see remoteTimeoutPs) and the stdin launcher's dot-sourced script block the REST exec routes use. The last
 * statement decides. A POSIX machine runs `sh -c 'exit 7'` where the table says `cmd /c exit 7`.
 */
describe('the exit-code report in real PowerShell', () => {
  const pwsh = process.env.BOSUN_PWSH || 'pwsh';
  const hasPwsh = (() => {
    try { return spawnSync(pwsh, ['-NoProfile', '-NonInteractive', '-Command', 'exit 0'], { timeout: 60_000 }).status === 0; } catch { return false; }
  })();
  const failing = process.platform === 'win32' ? 'cmd /c exit 7' : "sh -c 'exit 7'";
  const missing = process.platform === 'win32' ? 'C:\\nope' : '/nonexistent-bosun';

  const cases: Array<{ name: string; command: string; exitCode: number }> = [
    { name: 'a failing program reports its own code', command: failing, exitCode: 7 },
    { name: 'with a trailing comment', command: `${failing} # note`, exitCode: 7 },
    { name: 'with a trailing line-continuation backtick', command: failing + ' `', exitCode: 7 },
    { name: 'piped to Out-Null', command: `${failing} | Out-Null`, exitCode: 7 },
    { name: 'assigned to a variable', command: `$x = ${failing}`, exitCode: 7 },
    { name: 'inside a block', command: `if (1) { ${failing} }`, exitCode: 7 },
    { name: 'after a failed cmdlet', command: `Get-Item ${missing}; ${failing}`, exitCode: 7 },
    { name: 'an explicit exit', command: 'exit 5', exitCode: 5 },
    { name: 'a failed cmdlet', command: `Get-Item ${missing}`, exitCode: 1 },
    { name: 'a throw', command: 'throw "x"', exitCode: 1 },
    { name: 'an unknown program', command: 'bosun-no-such-program', exitCode: 1 },
    { name: 'a syntax error', command: 'if (', exitCode: 1 },
    { name: 'a program followed by output', command: `${failing}; "after"`, exitCode: 0 },
    { name: 'plain output', command: '"ok"', exitCode: 0 },
    { name: 'strict mode with a failed cmdlet', command: `Set-StrictMode -Version Latest; Get-Item ${missing}`, exitCode: 1 },
  ];

  /** The child PowerShell remoteTimeoutPs starts (`Get-Process` there is any command). */
  function viaEncodedCommand(command: string): number | null {
    const encoded = Buffer.from(getAdapter('windows').reportExitCode(command), 'utf16le').toString('base64');
    return spawnSync(pwsh, ['-NoProfile', '-NonInteractive', '-EncodedCommand', encoded], { encoding: 'utf8', timeout: 60_000 }).status;
  }

  /** The stdin launcher: execScript's dot-sourced script block, run the way OpenSSH runs it. */
  function viaStdinLauncher(command: string): number | null {
    const { stdin } = execScript(getAdapter('windows').reportExitCode(command));
    return spawnSync(pwsh, ['-NoLogo', '-NoProfile', '-NonInteractive', '-Command', PS_STDIN_INNER],
      { encoding: 'utf8', input: stdin, timeout: 60_000 }).status;
  }

  it('appends the report on Windows and leaves a POSIX command alone', () => {
    expect(getAdapter('windows').reportExitCode('Get-Process')).toBe('Get-Process' + EXIT_REPORT);
    expect(getAdapter('linux').reportExitCode('uptime')).toBe('uptime');
    expect(getAdapter('freebsd').reportExitCode('uptime')).toBe('uptime');
  });

  it.skipIf(!hasPwsh)('reports the last statement\'s exit code through -EncodedCommand', () => {
    for (const c of cases) expect({ name: c.name, code: viaEncodedCommand(c.command) }).toEqual({ name: c.name, code: c.exitCode });
  });

  it.skipIf(!hasPwsh)('reports the last statement\'s exit code through the stdin launcher', () => {
    for (const c of cases) expect({ name: c.name, code: viaStdinLauncher(c.command) }).toEqual({ name: c.name, code: c.exitCode });
  });
});

/**
 * The stdin launcher as ssh2 drives it: the script is written and the end of input is held back until the launcher
 * answered with SCRIPT_ACK (a Windows SSH server can lose an early EOF). A script that never reaches its end marker
 * must fail with exit 97 instead of running half of itself.
 */
describe('the stdin launcher with its stdin held open', () => {
  const pwsh = process.env.BOSUN_PWSH || 'pwsh';
  const hasPwsh = (() => {
    try { return spawnSync(pwsh, ['-NoProfile', '-NonInteractive', '-Command', 'exit 0'], { timeout: 60_000 }).status === 0; } catch { return false; }
  })();

  /** Write `stdin` without ending it, end it when `waitFor` shows up on stdout (or at once when it is null). */
  function runLauncher(stdin: string, waitFor: string | null): Promise<{ code: number | null; stdout: string; stderr: string }> {
    return new Promise((resolve, reject) => {
      const child = spawn(pwsh, ['-NoLogo', '-NoProfile', '-NonInteractive', '-Command', PS_STDIN_INNER]);
      let stdout = '';
      let stderr = '';
      let ended = false;
      const timer = setTimeout(() => { child.kill(); reject(new Error('the launcher never finished')); }, 60_000);
      child.stdout.setEncoding('utf8');
      child.stderr.setEncoding('utf8');
      child.stdout.on('data', (text: string) => {
        stdout += text;
        if (!ended && waitFor !== null && stdout.includes(waitFor)) { ended = true; child.stdin.end(); }
      });
      child.stderr.on('data', (text: string) => { stderr += text; });
      child.on('error', reject);
      child.on('close', (code) => { clearTimeout(timer); resolve({ code, stdout, stderr }); });
      if (waitFor === null) { ended = true; child.stdin.end(stdin); } else child.stdin.write(stdin);
    });
  }

  it.skipIf(!hasPwsh)('runs the script only after the ack, with the end of input still open', async () => {
    const r = await runLauncher(execScript('Write-Output held-open').stdin, `${SCRIPT_ACK}\n`);
    expect(r.code).toBe(0);
    expect(r.stdout.startsWith(`${SCRIPT_ACK}\n`)).toBe(true);
    expect(r.stdout).toContain('held-open');
  }, 60_000);

  it.skipIf(!hasPwsh)('fails with exit 97 when the end marker never arrived', async () => {
    const r = await runLauncher(execScript('Write-Output should-not-run').stdin.replace(`${SCRIPT_END_MARKER}\n`, ''), null);
    expect(r.code).toBe(97);
    expect(r.stdout).toBe('');
    expect(r.stderr).toContain('the script did not arrive completely');
  }, 60_000);
});

describe('runContainerCommand on a Windows host', () => {
  beforeEach(() => {
    h.serviceRuns.length = 0; h.audits.length = 0; h.platform = 'windows';
    h.serviceResult = { stdout: 'ok', stderr: '', exitCode: 0, timedOut: false };
  });

  it('sends the base64 line inside the encoded PowerShell wrapper, with no caller text in it', async () => {
    const payload = `a'; Write-Output HOSTINJECTED; 'b`;
    const r = await runContainerCommand({ serverId: 'srv-1', container: 'web-1', command: payload, userId: 'u1' });
    const sent = h.serviceRuns[0].command;
    expect(sent).not.toContain('HOSTINJECTED');
    const encoded = /'-EncodedCommand','([A-Za-z0-9+/=]+)'/.exec(sent)?.[1];
    expect(encoded).toBeTruthy();
    const inner = Buffer.from(encoded as string, 'base64').toString('utf16le');
    expect(inner).toContain('docker exec');
    const line = /docker exec 'web-1' sh -c '[^']+'/.exec(inner)?.[0] ?? '';
    expect(commandOf(innerScriptOf(line))).toBe(payload);
    expect(inner).not.toContain('HOSTINJECTED');
    expect(r).toMatchObject({ exitCode: 0, as: 'service', account: 'service' });
    expect(String(h.audits[0].details)).toContain('docker exec web-1');
  });

  it('reports a container without base64 instead of a false success', async () => {
    for (const stderr of ['sh: 1: base64: not found', 'sh: base64: not found', 'bash: line 1: base64: command not found']) {
      h.serviceResult = { stdout: '', stderr, exitCode: 127, timedOut: false };
      await expect(runContainerCommand({ serverId: 'srv-1', container: 'web-1', command: 'id' }))
        .rejects.toMatchObject({ code: 'CONTAINER_NO_BASE64' });
    }
    expect(h.audits[0]).toMatchObject({ action: 'server.exec', status: 'failure' });
  });

  it('does not mistake the same wording from a POSIX command for that error', async () => {
    h.platform = 'linux';
    h.serviceResult = { stdout: '', stderr: 'base64: not found', exitCode: 127, timedOut: false };
    const r = await runContainerCommand({ serverId: 'srv-1', container: 'web-1', command: 'base64 x' });
    expect(r.exitCode).toBe(127);
  });
});

describe('withRemoteTimeout', () => {
  it('wraps a POSIX command so the remote shell stops it, and keeps the command as one argument', () => {
    const wrapped = withRemoteTimeout('linux', 'sleep 20; id', 3_000);
    expect(wrapped).toContain('timeout -k 5 3 "$S" -c');
    expect(wrapped).toContain(`'sleep 20; id'`);
  });

  it('uses bash when the host has it and falls back to sh', () => {
    const wrapped = withRemoteTimeout('linux', '[[ -f /etc/hostname ]] && echo yes', 5_000);
    expect(wrapped).toContain('if command -v bash >/dev/null 2>&1; then S=bash; else S=sh; fi');
    expect(wrapped).toContain('timeout -k 5 5 "$S" -c');
  });

  it.runIf(existsSync('/bin/bash'))('runs bash-only syntax through the wrapper', () => {
    const wrapped = withRemoteTimeout('linux', 'if [[ -n "x" ]]; then echo bash-ok; fi', 5_000);
    expect(execFileSync('/bin/sh', ['-c', wrapped], { encoding: 'utf8' })).toContain('bash-ok');
  });

  it('gives a Windows command a deadline: a child PowerShell, its tree ended with taskkill (#76)', () => {
    const wrapped = withRemoteTimeout('windows', 'Get-Process', 3_000);
    expect(wrapped).toContain(`'-EncodedCommand','${reported('Get-Process')}'`);
    expect(wrapped).toContain('WaitForExit(3000)');
    expect(wrapped).toContain('taskkill.exe /PID $bp.Id /T /F');
    expect(wrapped).toContain('exit $bx');
    // "Stopped after" belongs to the deadline, not to a program that exits 124 itself: only the timeout branch sets the flag.
    expect(wrapped).toContain('$bto = $false');
    expect(wrapped).toContain('$bx = 124; $bto = $true');
    expect(wrapped).toContain('if ($bto) { [Console]::Error.WriteLine(');
    expect(wrapped).not.toContain('if ($bx -eq 124)');
    // The child shares the console and writes in its output encoding (UTF-8 after the transport preamble): the files are
    // read back with that encoding, not as ANSI ("café" came back double-encoded, live on Windows Server 2025).
    expect(wrapped).toContain('$benc = [Console]::OutputEncoding');
    expect(wrapped).toContain('New-Object IO.StreamReader($fs, $benc)');
    expect(wrapped).toContain('$bout = Read-BosunFile $bo');
    expect(wrapped).toContain('$berr = Read-BosunFile $be');
    expect(wrapped).not.toContain('Get-Content');
    // Opened shared: a process the command started may still hold the file open for writing.
    expect(wrapped).toContain("[IO.File]::Open($p, 'Open', 'Read', 'ReadWrite, Delete')");
    // A standard account logged in with a key is refused taskkill (it needs WMI): our own child is then killed directly.
    expect(wrapped).toContain('if (-not $bp.WaitForExit(1000)) { try { $bp.Kill() } catch {}; $null = $bp.WaitForExit(3000) }');
  });

  // Runs the wrapper in real PowerShell where there is one (a Windows development machine).
  const hasPowerShell = process.platform === 'win32' && spawnSync('powershell.exe', ['-NoProfile', '-Command', 'exit 0']).status === 0;
  it.skipIf(!hasPowerShell)('stops a Windows command at the deadline and keeps output and exit codes', () => {
    const run = (cmd: string, ms: number) => {
      const started = Date.now();
      const r = spawnSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', withRemoteTimeout('windows', cmd, ms)], { encoding: 'utf8', timeout: 30_000 });
      return { ...r, ms: Date.now() - started };
    };
    const slow = run("Write-Output 'started'; Start-Sleep -Seconds 20; Write-Output 'never'", 2_000);
    expect(slow.status).toBe(124);
    expect(slow.ms).toBeLessThan(15_000);
    expect(slow.stdout).toContain('started');
    expect(slow.stdout).not.toContain('never');
    expect(slow.stderr).toContain('timeout');
    const ok = run('Write-Output "hi `"quoted`" $([int]2+2)"; exit 3', 10_000);
    expect(ok.status).toBe(3);
    expect(ok.stdout).toContain('hi "quoted" 4');
    // A failing program's own code survives the child PowerShell.
    const failing = run('cmd /c exit 7', 10_000);
    expect(failing.status).toBe(7);
    // A program that exits 124 itself is not a timeout: no "Stopped after" line.
    const own124 = run('cmd /c exit 124', 10_000);
    expect(own124.status).toBe(124);
    expect(own124.stderr).not.toContain('Stopped after');
  }, 40_000);
});

describe('command rate limit', () => {
  it('reports the shared action rate limit', () => {
    h.rateAllowed = false;
    expect(commandRateLimited('u1')).toBe(true);
    h.rateAllowed = true;
    expect(commandRateLimited('u1')).toBe(false);
  });
});
