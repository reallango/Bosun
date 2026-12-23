/** `runServerCommand`: the non-admin and service accounts, the same library calls as the REST exec routes, and audit. */
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { execFileSync, spawnSync } from 'node:child_process';
import { mkdtempSync, writeFileSync, chmodSync, existsSync } from 'node:fs';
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
    expect(h.serviceRuns[0].command).toContain(`'-EncodedCommand','${Buffer.from('Get-Process', 'utf16le').toString('base64')}'`);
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

/**
 * A Windows host parses the `docker exec` line itself, in PowerShell, where `'\''` does not escape a quote. Whatever the
 * caller sends must therefore never appear in the PowerShell source. Where pwsh exists these run the real line with a
 * fake `docker` function and check what reaches it; where it does not, the shape of the line is checked instead.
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
      expect(line).toMatch(/^docker exec 'web-1' sh -c 'echo [A-Za-z0-9+/=]+\|base64 -d\|sh'$/);
      expect(line).not.toContain(payload);
      expect(line).not.toContain('HOSTINJECTED');
    }
  });

  it('decodes the command inside the container and keeps its exit code', () => {
    const line = containerExecLine('windows', 'web-1', "printf 'hi\\n'; exit 7");
    const inner = /sh -c '(echo [^']+)'$/.exec(line)?.[1];
    expect(inner).toBeTruthy();
    const r = spawnSync('/bin/sh', ['-c', inner as string], { encoding: 'utf8' });
    expect(r.stdout).toBe('hi\n');
    expect(r.status).toBe(7);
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
      const base64 = /^echo ([A-Za-z0-9+/=]+)\|base64 -d\|sh$/.exec(argv[4] ?? '')?.[1];
      expect(base64).toBeTruthy();
      expect(Buffer.from(base64 as string, 'base64').toString('utf8')).toBe(payload);
    }
  });

  it.skipIf(!hasPwsh)('does not run a payload that writes a file on the host', () => {
    const script = dockerHook();
    const canary = path.join(path.dirname(script), 'CANARY');
    const payload = `a'; New-Item -Path '${canary}' -ItemType File -Force; Write-Output HOSTINJECTED; 'b`;
    const r = spawnSync(pwsh, ['-NoProfile', '-NonInteractive', '-File', script, containerExecLine('windows', 'web-1', payload)], { encoding: 'utf8', timeout: 60_000 });
    expect(r.stdout).not.toContain('HOSTINJECTED');
    expect(existsSync(canary)).toBe(false);
    const argv = argvOf(r.stdout);
    expect(Buffer.from(/^echo ([A-Za-z0-9+/=]+)\|/.exec(argv[4] ?? '')?.[1] as string, 'base64').toString('utf8')).toBe(payload);
  });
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
    expect(inner).toMatch(/sh -c 'echo [A-Za-z0-9+/=]+\|base64 -d\|sh'/);
    expect(inner).not.toContain('HOSTINJECTED');
    expect(r).toMatchObject({ exitCode: 0, as: 'service', account: 'service' });
    expect(String(h.audits[0].details)).toContain('docker exec web-1');
  });

  it('reports a container without base64 instead of running anything on the host', async () => {
    h.serviceResult = { stdout: '', stderr: 'sh: 1: base64: not found', exitCode: 127, timedOut: false };
    await expect(runContainerCommand({ serverId: 'srv-1', container: 'web-1', command: 'id' }))
      .rejects.toMatchObject({ code: 'CONTAINER_NO_BASE64' });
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
    expect(wrapped).toContain(`'-EncodedCommand','${Buffer.from('Get-Process', 'utf16le').toString('base64')}'`);
    expect(wrapped).toContain('WaitForExit(3000)');
    expect(wrapped).toContain('taskkill.exe /PID $bp.Id /T /F');
    expect(wrapped).toContain('exit $bx');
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
