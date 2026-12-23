import { createRequire } from 'module';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { readBundledPackages } from '../widgets/bundled';
import { scannersFrom } from '../widgets/ownership/scan.js';

const require = createRequire(import.meta.url);
const { HostAgent } = require('../../../poller');

const NOW = Date.parse('2026-01-02T00:00:00Z');
const OLD = '2025-12-01T00:00:00Z';
const GONE = 'apikey:gone';

const columns = [
  'id', 'server_id', 'kind', 'name', 'owner', 'owner_name', 'instance', 'status', 'image', 'stack',
  'privileged', 'risky', 'docker_id', 'first_seen', 'last_seen', 'missing_scans', 'note', 'suggestion', 'orphan',
];

function row(over: Record<string, unknown> = {}) {
  const base: Record<string, unknown> = {
    id: '1'.repeat(32), server_id: 's1', kind: 'container', name: 't-orph-rm', owner: GONE, owner_name: null,
    instance: null, status: 'active', image: 'busybox', stack: null, privileged: 0, risky: 0, docker_id: 'd1',
    first_seen: OLD, last_seen: new Date(NOW - 60_000).toISOString(), missing_scans: 0, note: null, suggestion: null, orphan: 0,
  };
  return { ...base, ...over };
}

function dockerScanner(config: unknown = { orphan_policy: 'remove', grace_hours: 0 }) {
  const { packages, errors } = readBundledPackages();
  expect(errors).toEqual([]);
  const pkg = packages.find((p) => p.manifest.id === 'docker')!;
  const widget = pkg.manifest.widgets.find((w) => w.type === 'docker_containers')!;
  const scanners = scannersFrom([{ type: 'docker_containers', spec: widget.spec, files: pkg.files, config }]);
  expect(scanners).toHaveLength(1);
  return scanners[0];
}

function fakeDb(rows: Array<Record<string, unknown>>) {
  const statements: Array<{ sql: string; params: unknown[] }> = [];
  const fetchMock = vi.fn(async (input: string | URL, init?: RequestInit) => {
    const url = String(input);
    if (url.includes('/db/query')) {
      const [sql] = JSON.parse(String(init!.body))[0] as [string, ...unknown[]];
      const values = rows.map((r) => columns.map((c) => r[c]));
      if (/FROM owned_objects/.test(sql)) return { ok: true, json: async () => ({ results: [{ columns, values }] }) };
      return { ok: true, json: async () => ({ results: [{ columns: [], values: [] }] }) };
    }
    const batch = JSON.parse(String(init!.body)) as Array<[string, ...unknown[]]>;
    for (const [sql, ...params] of batch) statements.push({ sql, params });
    return { ok: true, json: async () => ({ results: batch.map(() => ({})) }) };
  });
  vi.stubGlobal('fetch', fetchMock);
  return statements;
}

afterEach(() => { vi.unstubAllGlobals(); vi.restoreAllMocks(); });

describe('the real orphan sweep path', () => {
  it('keeps own_remove in the bundled Docker spec, so remove mode can run', () => {
    expect(dockerScanner().remove).toBeTruthy();
  });

  it('removes a gone owner\'s container, network and volume in that order and records them', async () => {
    const statements = fakeDb([
      row(),
      row({ id: '2'.repeat(32), kind: 'network', name: 't-orph-net', docker_id: 'd2' }),
      row({ id: '3'.repeat(32), kind: 'volume', name: 't-orph-vol', docker_id: 'd3' }),
    ]);
    const scanner = dockerScanner();
    const commands: string[] = [];
    const stdins: string[] = [];
    const exec = vi.fn(async (command: string, opts?: { stdin?: string }) => {
      commands.push(command);
      stdins.push(String(opts?.stdin || ''));
      return { stdout: '{"done":"removed"}', stderr: '', exitCode: 0 };
    });
    const agent = new HostAgent({ id: 's1', name: 'live', hostname: 'h', platform: 'linux' });

    await agent.sweepOrphans(scanner, NOW, exec);
    agent.close();

    expect(commands).toHaveLength(3);
    expect(stdins[0]).toContain('own_fields');
    expect(commands.map((c) => /BOSUN_PARAM_kind='([^']+)'/.exec(c)?.[1])).toEqual(['container', 'network', 'volume']);
    expect(commands[0]).toContain("BOSUN_PARAM_name='t-orph-rm'");
    expect(commands[1]).toContain("BOSUN_PARAM_name='t-orph-net'");
    expect(commands[2]).toContain("BOSUN_PARAM_name='t-orph-vol'");
    expect(commands[0]).toContain(`BOSUN_PARAM_owner='${GONE}'`);
    expect(commands[0]).toContain(`BOSUN_PARAM_id='${'1'.repeat(32)}'`);
    expect(statements.filter((s) => /UPDATE owned_objects SET orphan = 1, note = 'orphan: removed'/.test(s.sql))).toHaveLength(3);
    expect(statements.filter((s) => /INSERT INTO audit_log/.test(s.sql) && s.params.includes('ownership.orphan_remove'))).toHaveLength(3);
  });

  it('never runs the remove script for a privileged or risky orphan', async () => {
    fakeDb([row({ id: '2'.repeat(32), name: 'privileged', privileged: 1 }), row({ id: '3'.repeat(32), name: 'risky', risky: 1 })]);
    const exec = vi.fn(async () => ({ stdout: '{"done":"removed"}', stderr: '', exitCode: 0 }));
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const agent = new HostAgent({ id: 's1', name: 'live', hostname: 'h', platform: 'linux' });

    await agent.sweepOrphans(dockerScanner(), NOW, exec);
    agent.close();

    expect(exec).not.toHaveBeenCalled();
    expect(warn.mock.calls.some((a) => a.join(' ').includes('no candidates'))).toBe(true);
  });

  it('warns once and writes a note when remove mode has no remove script', async () => {
    const statements = fakeDb([row()]);
    const scanner = { ...dockerScanner(), remove: null };
    const exec = vi.fn(async () => ({ stdout: '{}', stderr: '', exitCode: 0 }));
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const agent = new HostAgent({ id: 's1', name: 'live', hostname: 'h', platform: 'linux' });

    await agent.sweepOrphans(scanner, NOW, exec);
    agent.close();

    expect(exec).not.toHaveBeenCalled();
    expect(warn.mock.calls.filter((a) => a.join(' ').includes('no ownership remove script'))).toHaveLength(1);
    expect(statements.some((s) => s.params.some((p) => String(p).includes('orphan: removal unavailable')))).toBe(true);
  });

  it('writes a note and warns when the remove script throws', async () => {
    const statements = fakeDb([row()]);
    const exec = vi.fn(async () => { throw new Error('ssh broke'); });
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const agent = new HostAgent({ id: 's1', name: 'live', hostname: 'h', platform: 'linux' });

    await agent.sweepOrphans(dockerScanner(), NOW, exec);
    agent.close();

    expect(warn.mock.calls.some((a) => a.join(' ').includes('could not remove container t-orph-rm'))).toBe(true);
    expect(statements.some((s) => s.params.some((p) => String(p).includes('orphan: removal failed: ssh broke')))).toBe(true);
  });

  it('reads a config stored as JSON text, with grace_hours as a string', async () => {
    fakeDb([row()]);
    const commands: string[] = [];
    const exec = vi.fn(async (command: string) => {
      commands.push(command);
      return { stdout: '{"done":"removed"}', stderr: '', exitCode: 0 };
    });
    const agent = new HostAgent({ id: 's1', name: 'live', hostname: 'h', platform: 'linux' });

    await agent.sweepOrphans(dockerScanner(JSON.stringify({ orphan_policy: 'remove', grace_hours: '0' })), NOW, exec);
    agent.close();

    expect(commands).toHaveLength(1);
  });
});
