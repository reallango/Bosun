import { beforeEach, describe, expect, it, vi } from 'vitest';

const h = vi.hoisted(() => ({
  platform: 'linux' as string,
  serviceRuns: [] as { command: string; timeoutMs?: number; stdin?: string }[],
  shellRuns: [] as { command: string; timeoutMs?: number; stdin?: string }[],
  files: {} as Record<string, string>,
  result: { stdout: 'ok', stderr: '', exitCode: 0, timedOut: false } as { stdout: string; stderr: string; exitCode: number; timedOut: boolean },
}));

vi.mock('@/lib/db/rqlite-client', () => ({
  rqlite: {
    query: async (sql: string) => (sql.includes('FROM servers') ? { values: [['s1', h.platform]] } : { values: [] }),
    execute: async () => undefined,
  },
  rowsToObjects: (r: { values?: unknown[][] }) => (r.values ?? []).map(row => Object.fromEntries(row.map((v, i) => [i, v]))),
}));
vi.mock('@/lib/ssh/connection-pool', () => ({
  runOnServerId: async (_id: string, command: string, opts: { timeoutMs?: number; stdin?: string }) => {
    h.serviceRuns.push({ command, timeoutMs: opts.timeoutMs, stdin: opts.stdin });
    return h.result;
  },
}));
vi.mock('@/lib/ssh/shell-target', () => ({
  loadShellTarget: async () => ({ id: 's1', name: 'lab', platform: h.platform, config: { username: 'deploy' } }),
  assertShellAccountSafe: async () => undefined,
  runOnShellTarget: async (_target: unknown, command: string, opts: { timeoutMs?: number; stdin?: string }) => {
    h.shellRuns.push({ command, timeoutMs: opts.timeoutMs, stdin: opts.stdin });
    return h.result;
  },
  ShellUnavailableError: class ShellUnavailableError extends Error {},
}));
vi.mock('@/lib/widgets/materialize-db', () => ({
  getPackageFile: async (_packageId: string, file: string) => h.files[file] ?? null,
}));

import { runAction, runScript, type LoadedSpec } from './execute';
import type { ActionSpec } from './spec';

/** The report appended to a Windows command (see PlatformAdapter.reportExitCode). */
const EXIT_REPORT = '\n\nif (-not $?) { if (Get-Variable LASTEXITCODE -ValueOnly -ErrorAction SilentlyContinue) { exit $LASTEXITCODE }; exit 1 }';

const action = (extra: Record<string, unknown>): ActionSpec => ({
  id: 'go', label: 'Go', permission: 'p.run', kind: 'command', as: 'service', timeoutSec: 10, params: {}, ...extra,
} as unknown as ActionSpec);

beforeEach(() => {
  h.platform = 'linux';
  h.serviceRuns.length = 0;
  h.shellRuns.length = 0;
  h.files = {};
  h.result = { stdout: 'ok', stderr: '', exitCode: 0, timedOut: false };
});

describe('runAction on a Windows host', () => {
  it('reports the exit code of an inline command on the service account, quoting parameters as before', async () => {
    h.platform = 'windows';
    const r = await runAction('s1', action({
      windowsCommand: 'cmd /c exit {{code}}', params: { code: { type: 'number', min: 0, max: 300 } },
    }), { code: 7 });
    expect(r.success).toBe(true);
    expect(h.serviceRuns).toHaveLength(1);
    expect(h.serviceRuns[0].command).toBe("cmd /c exit '7'" + EXIT_REPORT);
    expect(h.serviceRuns[0].timeoutMs).toBe(10_000);
  });

  it('reports the exit code of an inline command on the shell account', async () => {
    h.platform = 'windows';
    await runAction('s1', action({
      as: 'shell', windowsCommand: 'Get-Item {{path}}', params: { path: { type: 'string', pattern: '^[\\s\\S]{1,200}$' } },
    }), { path: "C:\\a'b" });
    expect(h.shellRuns).toHaveLength(1);
    expect(h.shellRuns[0].command).toBe("Get-Item 'C:\\a''b'" + EXIT_REPORT);
  });

  it('turns a non-zero exit into success: false', async () => {
    h.platform = 'windows';
    h.result = { stdout: '', stderr: 'refused', exitCode: 7, timedOut: false };
    const r = await runAction('s1', action({ windowsCommand: 'cmd /c exit 7' }), {});
    expect(r).toMatchObject({ success: false, exitCode: 7, stderr: 'refused' });
  });
});

describe('runAction on a POSIX host', () => {
  it('sends the command byte for byte', async () => {
    await runAction('s1', action({
      command: 'echo {{name}}', params: { name: { type: 'string', pattern: '^[a-z ]+$' } },
    }), { name: 'a b' });
    expect(h.serviceRuns[0].command).toBe("echo 'a b'");
  });
});

describe('package scripts', () => {
  it('does not get the exit-code report on Windows: the script sets its own result', async () => {
    h.platform = 'windows';
    h.files['scripts/probe.ps1'] = 'Write-Output "hi"\n';
    const loaded = {
      type: 'probe', packageId: 'pkg', network: [], credentials: [],
      spec: { version: 2, scripts: { probe: { as: 'service', timeoutSec: 10, files: { windows: 'scripts/probe.ps1' }, params: {} } } },
    } as unknown as LoadedSpec;

    await runScript('s1', loaded, 'probe', {});

    expect(h.serviceRuns).toHaveLength(1);
    expect(h.serviceRuns[0].command).toContain('Write-Output "hi"');
    expect(h.serviceRuns[0].command).not.toContain('LASTEXITCODE');
  });
});
