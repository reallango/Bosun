/**
 * The busy guard: which guards apply to a server, what each answer means, and the refusal/override the two callers get.
 * The host is faked at `runScript`, so every row of the answer table (busy, null, garbage, a non-zero exit, a timeout, a
 * lost connection) is exercised without a real host.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { TokenPayload } from '@/lib/auth/jwt';

interface WidgetRow {
  id: string;
  widget_type: string;
  config: string | null;
  display_name: string;
  /** The stored spec of the type, as the database holds it; by default the spec registered for that type. */
  spec?: string | null;
  enabled?: number;
}
const db = {
  widgets: [] as WidgetRow[],
  server: { id: 'srv-1', name: 'tower', hostname: 'tower.lan', platform: 'linux', os_type: 'linux', os_version: '1' } as Record<string, unknown> | null,
  /** Make the widgets query throw, as a database that is down does. */
  failReads: false,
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
          if (db.failReads) throw new Error('rqlite: no leader');
          return {
            columns: ['id', 'widget_type', 'config', 'display_name', 'spec', 'enabled'],
            values: db.widgets.map(w => [
              w.id, w.widget_type, w.config, w.display_name,
              w.spec !== undefined ? w.spec : (specs.has(w.widget_type) ? JSON.stringify(specs.get(w.widget_type)) : null),
              w.enabled ?? 1,
            ]),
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
/** The script runs that reached the host, in order. */
const runs: { scriptId: string; args: Record<string, unknown> }[] = [];

vi.mock('@/lib/widgets/runtime/execute', () => ({
  loadWidgetSpec: async (type: string) => {
    const spec = specs.get(type);
    return spec ? { type, packageId: 'pkg', spec, network: [], credentials: [] } : null;
  },
  runScript: async (_serverId: string, _loaded: unknown, scriptId: string, args: Record<string, unknown>) => {
    runs.push({ scriptId, args });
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

function instance(type: string, id = `w-${type}`, config: Record<string, unknown> = {}, over: Partial<WidgetRow> = {}) {
  db.widgets.push({ id, widget_type: type, config: JSON.stringify(config), display_name: type === 'parity' ? 'Parity check' : type, ...over });
}

/** A second type, with its own guard script id, for the tests with two guards. */
function renderWidget() {
  widget('render');
  (specs.get('render') as { guard: { script: string } }).guard.script = 'render_busy';
  (specs.get('render') as { scripts: Record<string, unknown> }).scripts.render_busy = { as: 'service', params: {} };
  instance('render', 'w2', {}, { display_name: 'Render farm' });
}

/** The one candidate, for the tests that only care about one. */
async function oneGuard() {
  const [c] = await activeGuards('srv-1');
  if (!c || c.state !== 'ask') throw new Error('expected an askable guard');
  return c;
}

const answer = (stdout: string, over: Record<string, unknown> = {}) => ({ stdout, stderr: '', exitCode: 0, timedOut: false, ...over });
const details = () => JSON.parse(String(audited.at(-1)?.details ?? '{}'));

beforeEach(() => {
  db.widgets = [];
  db.server = { id: 'srv-1', name: 'tower', hostname: 'tower.lan', platform: 'linux', os_type: 'linux', os_version: '1' };
  db.failReads = false;
  specs.clear();
  scripts.clear();
  runs.length = 0;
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
    expect(guards.map(g => [g.state, g.widgetType, g.instanceId])).toEqual([['ask', 'parity', 'w1']]);
  });

  it('skips an instance whose when does not hold for its settings', async () => {
    widget('parity', { guard: { when: { field: 'config.target', exists: true } } });
    instance('parity', 'w1', {});
    expect(await activeGuards('srv-1')).toEqual([]);
    instance('parity', 'w2', { target: 'md0' });
    expect((await activeGuards('srv-1')).map(g => g.instanceId)).toEqual(['w2']);
  });

  it('skips a widget type that is disabled: it has no guard, exactly as before', async () => {
    widget('parity');
    instance('parity', 'w1', {}, { enabled: 0 });
    expect(await activeGuards('srv-1')).toEqual([]);
  });

  it('blocks when an enabled type cannot be loaded but its stored spec names a guard', async () => {
    // Stored, names a guard, but this Bosun refuses it: a rollback, or an older node in a mixed cluster.
    instance('parity', 'w1', {}, { spec: JSON.stringify({ version: 2, guard: { script: 'busy' }, view: { type: 'text' } }) });
    expect(await activeGuards('srv-1')).toEqual([{
      state: 'unknown', widgetType: 'parity', displayName: 'Parity check', instanceId: 'w1',
      reason: "the widget's busy check could not be loaded",
    }]);
  });

  it('blocks when an enabled type stores something that is not JSON at all', async () => {
    instance('parity', 'w1', {}, { spec: '{"version": 2, "guard": ' });
    expect((await activeGuards('srv-1')).map(g => g.state)).toEqual(['unknown']);
  });

  it('costs nothing for an enabled type whose spec parses and has no guard', async () => {
    instance('parity', 'w1', {}, { spec: JSON.stringify({ version: 2, view: { type: 'text' } }) });
    expect(await activeGuards('srv-1')).toEqual([]);
  });

  it('costs nothing for a built-in widget with no stored spec', async () => {
    instance('cpu', 'w1', {}, { spec: null });
    expect(await activeGuards('srv-1')).toEqual([]);
  });
});

describe('askGuard', () => {
  const ask = async (result: unknown) => {
    widget('parity');
    scripts.set('busy', () => result);
    instance('parity', 'w1');
    return askGuard('srv-1', await oneGuard());
  };

  it('is free when the host says it is not busy', async () => {
    expect(await ask(answer('{"busy": false}'))).toMatchObject({ state: 'free', reason: null });
  });

  it('is busy with the reason and label the host gave', async () => {
    const r = await ask(answer('{"busy": true, "reason": "The check has 40 minutes left.", "label": "Parity check"}'));
    expect(r).toMatchObject({ state: 'busy', label: 'Parity check', reason: 'The check has 40 minutes left.' });
  });

  it("passes on the host's own reason when it cannot tell, and only then", async () => {
    expect(await ask(answer('{"busy": null, "reason": "Moonraker is not reachable.", "label": "Voron"}')))
      .toMatchObject({ state: 'unknown', label: 'Voron', reason: 'Moonraker is not reachable.' });
    // A wrong value is not the documented "cannot tell": it stays a fault of the check, and it still blocks.
    expect(await ask(answer('{"busy": "no", "reason": "all fine"}'))).toMatchObject({ state: 'unknown', reason: expect.stringContaining('instead of true or false') });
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
    expect((await askGuard('srv-1', await oneGuard())).reason).toBe('Parity check could not be asked: Connection lost');
  });

  it('runs the script with the settings the guard reads, and nothing the caller sends', async () => {
    widget('parity', { guard: { args: { target: 'config.target' } }, params: { target: { type: 'string', pattern: '^md[0-9]+$', maxLength: 10, default: '' } } });
    instance('parity', 'w1', { target: 'md0' });
    scripts.set('busy', () => answer('{"busy": false}'));
    await askGuard('srv-1', await oneGuard());
    expect(runs).toEqual([{ scriptId: 'busy', args: { target: 'md0' } }]);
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
    expect(runs).toEqual([]);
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
    expect(details()).toMatchObject({
      action: 'install', widget: 'parity', busy_override: false,
      blockers: [{ widget: 'parity', state: 'busy', reason: 'The check has 40 minutes left.' }],
    });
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
    scripts.set('busy', () => answer('{"busy": false}'));
    renderWidget();
    scripts.set('render_busy', () => answer('{"busy": true, "reason": "Frame 420 of 900"}'));
    instance('parity', 'w1');
    const res = await run(admin());
    expect((await res!.json()).error.message).toMatch(/Frame 420 of 900/);
  });

  it('prefers busy over unknown and names every blocking guard, so a broken check hides nothing', async () => {
    widget('parity');
    scripts.set('busy', () => answer('{"busy": true, "reason": "printing x.gcode, 75%"}'));
    renderWidget();
    scripts.set('render_busy', () => answer('{"busy": null}'));
    instance('parity', 'w1');
    const res = await run(admin());
    const body = await res!.json();
    expect(res!.status).toBe(409);
    expect(body.error.code).toBe('HOST_BUSY');
    // The actionable reason leads; the guard that could not tell is still named.
    expect(body.error.message).toBe(
      'Parity check is busy: printing x.gcode, 75%. Render farm could not tell whether the host is busy: Render farm answered busy: null instead of true or false.',
    );
    expect(details().blockers).toEqual([
      { widget: 'parity', state: 'busy', reason: 'printing x.gcode, 75%' },
      { widget: 'render', state: 'unknown', reason: 'Render farm answered busy: null instead of true or false' },
    ]);
  });

  it('asks the host once for the same widget placed twice with the same settings', async () => {
    widget('parity');
    scripts.set('busy', () => answer('{"busy": true, "reason": "The check has 40 minutes left."}'));
    instance('parity', 'w1', { target: 'md0' });
    instance('parity', 'w2', { target: 'md0' });
    const res = await run(admin());
    expect(runs).toHaveLength(1);
    expect((await res!.json()).error.message.match(/Parity check is busy/g)).toHaveLength(1);
    expect(details().blockers).toHaveLength(1);
  });

  it('asks twice when the two placements have different settings', async () => {
    widget('parity', { guard: { args: { target: 'config.target' } }, params: { target: { type: 'string', maxLength: 10, default: '' } } });
    scripts.set('busy', (args) => answer(args.target === 'md0' ? '{"busy": false}' : '{"busy": true, "reason": "resyncing md1"}'));
    instance('parity', 'w1', { target: 'md0' });
    instance('parity', 'w2', { target: 'md1' });
    const res = await run(admin());
    expect(runs).toHaveLength(2);
    expect((await res!.json()).error.message).toMatch(/resyncing md1/);
  });

  it('blocks with HOST_BUSY_UNKNOWN when an enabled widget cannot be loaded, and runs nothing', async () => {
    instance('parity', 'w1', {}, { spec: JSON.stringify({ version: 2, guard: { script: 'busy' } }) });
    const res = await run(admin());
    const body = await res!.json();
    expect(res!.status).toBe(409);
    expect(body.error.code).toBe('HOST_BUSY_UNKNOWN');
    expect(body.error.message).toBe("Parity check could not tell whether the host is busy: the widget's busy check could not be loaded");
    expect(runs).toEqual([]);
  });

  it('rejects when the instances cannot be read, so no caller can treat a database failure as a free host', async () => {
    widget('parity');
    instance('parity', 'w1');
    db.failReads = true;
    await expect(run(admin())).rejects.toThrow(/no leader/);
  });

  it('lets an admin with the permission and the right name through, and audits the override', async () => {
    widget('parity');
    scripts.set('busy', () => answer('{"busy": true, "reason": "checking the array"}'));
    instance('parity', 'w1');
    granted.add('parity.install');
    expect(await run(admin(), { allowOverride: true, overrideBusy: true, overrideText: 'tower' })).toBeNull();
    expect(details()).toMatchObject({
      busy_override: true, caller: 'user', blockers: [{ widget: 'parity', state: 'busy', reason: 'checking the array' }],
    });
    expect(audited.at(-1)!.status).toBe('success');
  });

  it('records every guard an override skipped, so the log says what was overridden', async () => {
    widget('parity');
    instance('parity', 'w1');
    scripts.set('busy', () => answer('{"busy": true, "reason": "printing x.gcode, 75%"}'));
    renderWidget();
    scripts.set('render_busy', () => answer('{"busy": true, "reason": "frame 420 of 900"}'));
    granted.add('parity.install');
    expect(await run(admin(), { allowOverride: true, overrideBusy: true, overrideText: 'tower' })).toBeNull();
    expect(details().blockers).toEqual([
      { widget: 'parity', state: 'busy', reason: 'printing x.gcode, 75%' },
      { widget: 'render', state: 'busy', reason: 'frame 420 of 900' },
    ]);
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
    expect(details()).toMatchObject({ busy_override: false, refused: 'server name mismatch' });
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
    expect(details()).toMatchObject({ busy_override: false, caller: 'api_key' });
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
