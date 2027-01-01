/**
 * The busy guard: which guards apply to a server, what each answer means, and the refusal/override the two callers get.
 * The host is faked at `runScript`, so every row of the answer table (busy, null, garbage, a non-zero exit, a timeout, a
 * lost connection) is exercised without a real host.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { TokenPayload } from '@/lib/auth/jwt';

const db = {
  widgets: [] as { id: string; widget_type: string; config: string | null; display_name: string }[],
  server: { id: 'srv-1', name: 'tower', hostname: 'tower.lan', platform: 'linux', os_type: 'linux', os_version: '1' } as Record<string, unknown> | null,
};
const calls: { sql: string; params: unknown[] }[] = [];

vi.mock('@/lib/db/rqlite-client', async importOriginal => {
  const actual = await importOriginal<typeof import('@/lib/db/rqlite-client')>();
  return {
    ...actual,
    rqlite: {
      query: async (sql: string, params: unknown[] = []) => {
        calls.push({ sql, params });
        if (/FROM widgets w JOIN custom_widgets/.test(sql)) {
          return {
            columns: ['id', 'widget_type', 'config', 'display_name'],
            values: db.widgets.map(w => [w.id, w.widget_type, w.config, w.display_name]),
          };
        }
        if (/SELECT id, name, hostname, platform, os_type, os_version FROM servers/.test(sql)) {
          return db.server ? { columns: Object.keys(db.server), values: [Object.values(db.server)] } : { columns: [], values: [] };
        }
        if (/SELECT name FROM servers/.test(sql)) {
          return db.server ? { columns: ['name'], values: [[db.server.name]] } : { columns: [], values: [] };
        }
        return { columns: [], values: [] };
      },
    },
  };
});

const specs = new Map<string, unknown>();
const scripts = new Map<string, (args: Record<string, unknown>) => unknown>();

vi.mock('@/lib/widgets/runtime/execute', () => ({
  loadWidgetSpec: async (type: string) => {
    const spec = specs.get(type);
    return spec ? { type, packageId: 'pkg', spec, network: [], credentials: [] } : null;
  },
  runScript: async (_serverId: string, _loaded: unknown, scriptId: string, args: Record<string, unknown>) => {
    const run = scripts.get(scriptId);
    if (!run) throw new Error(`no script ${scriptId}`);
    return run(args);
  },
}));

const granted = new Set<string>();
vi.mock('@/lib/permissions/authorize', () => ({
  hasPermission: async (_auth: TokenPayload, permission: string) => granted.has(permission),
}));

const audited: { action: string; status: string; details: string }[] = [];
vi.mock('@/lib/audit/logger', () => ({
  logAudit: async (entry: { action: string; status: string; details: string }) => { audited.push(entry); },
}));

const { activeGuards, askGuard, guardHostBusy, sanitizeHostText, MAX_GUARD_TEXT } = await import('./busy-guard');

const admin = (over: Partial<TokenPayload> = {}): TokenPayload => ({ userId: 'u1', username: 'ada', role: 'admin', ...over }) as TokenPayload;
const operator = (): TokenPayload => ({ userId: 'u2', username: 'ops', role: 'operator' }) as TokenPayload;
const apiKey = (): TokenPayload => ({ userId: 'apikey:7', username: 'key', role: 'admin', authType: 'api_key' }) as TokenPayload;

/** A widget type with a guard script whose answers the test controls. */
function widget(type: string, opts: { guard?: Record<string, unknown>; script?: Record<string, unknown>; params?: Record<string, unknown> } = {}) {
  specs.set(type, {
    version: 2,
    data: { source: 'command', script: 'probe', as: 'service' },
    view: { type: 'text' },
    scripts: { busy: { as: 'service', timeoutSec: 5, params: opts.params ?? {}, ...(opts.script ?? {}) }, probe: { as: 'service', params: {} } },
    actions: [],
    guard: { script: 'busy', ...(opts.guard ?? {}) },
  });
}

function instance(type: string, id = `w-${type}`, config: Record<string, unknown> = {}) {
  db.widgets.push({ id, widget_type: type, config: JSON.stringify(config), display_name: type === 'parity' ? 'Parity check' : type });
}

const answer = (stdout: string, over: Record<string, unknown> = {}) => ({ stdout, stderr: '', exitCode: 0, timedOut: false, ...over });

beforeEach(() => {
  db.widgets = [];
  db.server = { id: 'srv-1', name: 'tower', hostname: 'tower.lan', platform: 'linux', os_type: 'linux', os_version: '1' };
  specs.clear();
  scripts.clear();
  granted.clear();
  audited.length = 0;
  calls.length = 0;
});

describe('activeGuards', () => {
  it('asks nothing when the server has no widget instance', async () => {
    widget('parity');
    expect(await activeGuards('srv-1')).toEqual([]);
  });

  it('is one guard per enabled instance of a type that declares one', async () => {
    widget('parity');
    instance('parity', 'w1');
    instance('other', 'w2');
    const guards = await activeGuards('srv-1');
    expect(guards.map(g => [g.widgetType, g.instanceId])).toEqual([['parity', 'w1']]);
  });

  it('skips an instance whose when does not hold for its settings', async () => {
    widget('parity', { guard: { when: { field: 'config.target', exists: true } } });
    instance('parity', 'w1', {});
    expect(await activeGuards('srv-1')).toEqual([]);
    instance('parity', 'w2', { target: 'md0' });
    expect((await activeGuards('srv-1')).map(g => g.instanceId)).toEqual(['w2']);
  });

  it('skips a widget type that is disabled: it has no spec, so its guard is gone', async () => {
    widget('parity');
    instance('parity', 'w1');
    specs.delete('parity');
    expect(await activeGuards('srv-1')).toEqual([]);
  });
});

describe('askGuard', () => {
  const ask = async (result: unknown) => {
    widget('parity');
    scripts.set('busy', () => result);
    instance('parity', 'w1');
    const [guard] = await activeGuards('srv-1');
    return askGuard('srv-1', guard);
  };

  it('is free when the host says it is not busy', async () => {
    expect(await ask(answer('{"busy": false}'))).toMatchObject({ state: 'free', reason: null });
  });

  it('is busy with the reason and label the host gave', async () => {
    const r = await ask(answer('{"busy": true, "reason": "The check has 40 minutes left.", "label": "Parity check"}'));
    expect(r).toMatchObject({ state: 'busy', label: 'Parity check', reason: 'The check has 40 minutes left.' });
  });

  it('is busy even without a reason, with a sentence of its own', async () => {
    expect(await ask(answer('{"busy": true}'))).toMatchObject({ state: 'busy', reason: 'Parity check says the host is busy' });
  });

  it('reads the last JSON line, so a script may log before it answers', async () => {
    const r = await ask(answer('checking the array\n{"busy": true, "reason": "Parity check running"}'));
    expect(r).toMatchObject({ state: 'busy', reason: 'Parity check running' });
  });

  it('is unknown for null', async () => {
    expect(await ask(answer('{"busy": null}'))).toMatchObject({ state: 'unknown' });
  });

  it('is unknown for garbage output', async () => {
    expect((await ask(answer('all good thanks'))).reason).toMatch(/printed no answer/);
    expect((await ask(answer('[1,2,3]'))).reason).toMatch(/printed no answer/);
    expect(await ask(answer(''))).toMatchObject({ state: 'unknown' });
  });

  it('is unknown for a value that is neither true nor false', async () => {
    expect((await ask(answer('{"busy": "yes"}'))).reason).toMatch(/instead of true or false/);
  });

  it('is unknown when the check exited non-zero, with its last line', async () => {
    const r = await ask(answer('', { exitCode: 3, stderr: 'boom\nmdadm: no array' }));
    expect(r.state).toBe('unknown');
    expect(r.reason).toBe('the check failed (exit 3): mdadm: no array');
  });

  it('is unknown when the check timed out', async () => {
    expect((await ask(answer('', { timedOut: true }))).reason).toMatch(/did not answer within 5 s/);
  });

  it('is unknown when the connection failed', async () => {
    widget('parity');
    instance('parity', 'w2');
    scripts.set('busy', () => { throw new Error('Connection lost'); });
    const [guard] = await activeGuards('srv-1');
    expect((await askGuard('srv-1', guard)).reason).toBe('Parity check could not be asked: Connection lost');
  });

  it('is unknown when the guard names a script the widget no longer has', async () => {
    widget('parity', { guard: { script: 'gone' } });
    instance('parity', 'w1');
    const [guard] = await activeGuards('srv-1');
    expect((await askGuard('srv-1', guard)).reason).toMatch(/no longer has the check "gone"/);
  });
});

describe('sanitizeHostText', () => {
  it('strips control characters, collapses whitespace and caps the text', () => {
    expect(sanitizeHostText('a\u0000b\n\tc')).toBe('a b c');
    expect(sanitizeHostText('x'.repeat(400))).toHaveLength(MAX_GUARD_TEXT);
    expect(sanitizeHostText('x'.repeat(400)).endsWith('…')).toBe(true);
    expect(sanitizeHostText(undefined)).toBe('');
  });
});

describe('guardHostBusy', () => {
  const run = (auth: TokenPayload, opts: Record<string, unknown> = {}) => guardHostBusy(auth, 'srv-1', {
    action: 'install', auditAction: 'widget.action', widgetType: 'parity', permission: 'parity.install', ...opts,
  } as never);

  it('is null, and runs no script, when the server has no guard', async () => {
    widget('parity');
    expect(await run(admin())).toBeNull();
    expect(scripts.size).toBe(0);
  });

  it('refuses with 409 HOST_BUSY and the reason when a guard says busy', async () => {
    widget('parity');
    scripts.set('busy', () => answer('{"busy": true, "reason": "The check has 40 minutes left.", "label": "Parity check"}'));
    instance('parity', 'w1');
    const res = await run(admin());
    const body = await res!.json();
    expect(res!.status).toBe(409);
    expect(body.error.code).toBe('HOST_BUSY');
    expect(body.error.message).toBe('Parity check is busy: The check has 40 minutes left.');
    expect(audited.at(-1)).toMatchObject({ action: 'widget.action', status: 'failure' });
    expect(JSON.parse(audited.at(-1)!.details)).toMatchObject({ busy: true, reason: 'The check has 40 minutes left.', busy_override: false });
  });

  it('refuses with 409 HOST_BUSY_UNKNOWN and names the widget that could not tell', async () => {
    widget('parity');
    scripts.set('busy', () => answer('{"busy": null}'));
    instance('parity', 'w1');
    const res = await run(admin());
    const body = await res!.json();
    expect(res!.status).toBe(409);
    expect(body.error.code).toBe('HOST_BUSY_UNKNOWN');
    expect(body.error.message).toMatch(/^Parity check could not tell whether the host is busy: /);
  });

  it('asks every guard in parallel: one busy blocks', async () => {
    widget('parity');
    widget('render');
    scripts.set('busy', () => answer('{"busy": false}'));
    scripts.set('render_busy', () => answer('{"busy": true, "reason": "Frame 420 of 900"}'));
    specs.get('render') as { scripts: Record<string, unknown> };
    (specs.get('render') as { guard: { script: string } }).guard.script = 'render_busy';
    (specs.get('render') as { scripts: Record<string, unknown> }).scripts.render_busy = { as: 'service', params: {} };
    instance('parity', 'w1');
    instance('render', 'w2');
    const res = await run(admin());
    expect((await res!.json()).error.message).toMatch(/Frame 420 of 900/);
  });

  it('lets an admin with the permission and the right name through, and audits the override', async () => {
    widget('parity');
    scripts.set('busy', () => answer('{"busy": true, "reason": "checking the array"}'));
    instance('parity', 'w1');
    granted.add('parity.install');
    expect(await run(admin(), { allowOverride: true, overrideBusy: true, overrideText: 'tower' })).toBeNull();
    expect(JSON.parse(audited.at(-1)!.details)).toMatchObject({ busy_override: true, busy: 'busy', guard: 'parity' });
    expect(audited.at(-1)!.status).toBe('success');
  });

  it('refuses the override when the typed name does not match', async () => {
    widget('parity');
    scripts.set('busy', () => answer('{"busy": true}'));
    instance('parity', 'w1');
    granted.add('parity.install');
    const res = await run(admin(), { allowOverride: true, overrideBusy: true, overrideText: 'towerr' });
    const body = await res!.json();
    expect(res!.status).toBe(400);
    expect(body.error.code).toBe('OVERRIDE_TEXT_MISMATCH');
    expect(JSON.parse(audited.at(-1)!.details)).toMatchObject({ busy_override: false, refused: 'server name mismatch' });
  });

  it('refuses an operator who sends the override', async () => {
    widget('parity');
    scripts.set('busy', () => answer('{"busy": true}'));
    instance('parity', 'w1');
    const res = await run(operator(), { allowOverride: true, overrideBusy: true, overrideText: 'tower' });
    expect(res!.status).toBe(403);
    expect((await res!.json()).error.code).toBe('OVERRIDE_NOT_ALLOWED');
  });

  it('refuses an admin without the action\'s own permission', async () => {
    widget('parity');
    scripts.set('busy', () => answer('{"busy": true}'));
    instance('parity', 'w1');
    expect((await run(admin(), { allowOverride: true, overrideBusy: true, overrideText: 'tower' }))!.status).toBe(403);
  });

  it('refuses an API key that sends the override, even with Full access and the permission', async () => {
    widget('parity');
    scripts.set('busy', () => answer('{"busy": true}'));
    instance('parity', 'w1');
    granted.add('parity.install');
    const res = await run(apiKey(), { allowOverride: true, overrideBusy: true, overrideText: 'tower' });
    expect(res!.status).toBe(403);
    expect(JSON.parse(audited.at(-1)!.details)).toMatchObject({ busy_override: false, caller: 'api_key' });
  });

  it('refuses an override from a caller that never sets allowOverride (MCP, a schedule, an access request)', async () => {
    widget('parity');
    scripts.set('busy', () => answer('{"busy": true}'));
    instance('parity', 'w1');
    granted.add('parity.install');
    expect((await run(admin(), { overrideBusy: true, overrideText: 'tower' }))!.status).toBe(403);
  });

  it('asks nothing when the host is free, and answers null', async () => {
    widget('parity');
    scripts.set('busy', () => answer('{"busy": false}'));
    instance('parity', 'w1');
    expect(await run(admin())).toBeNull();
    expect(audited).toHaveLength(0);
  });
});
