import { describe, expect, it } from 'vitest';
import { PNG } from 'pngjs';
import { callDisplayToolWithDeps, displayTools, type DisplayContext, type DisplayDeps } from './mcp';
import type { DisplaySession } from './session';
import { sessionUsable } from './session';
import type { DisplayDriver } from './manager';
import type { DisplayEndpoint } from './endpoint';
import type { TokenPayload } from '@/lib/auth/jwt';
import type { CatalogTool } from '@/lib/mcp/types';

const now = Date.now();
const session: DisplaySession = {
  id: 'sess-12345678', userId: 'user-1', serverId: 'srv-1', vmId: 'vm-1', vmName: 'web-01',
  protocol: 'vnc', host: '127.0.0.1', port: 5900, warning: null, permission: 'vm.console',
  createdAt: now, expiresAt: now + 60_000, closedAt: null, usedAt: null, config: null,
};

const snapshotSession: DisplaySession = {
  ...session, id: 'sess-snap-12345678', protocol: 'snapshot', host: '127.0.0.1', port: 0,
  config: { type: 'snapshot', provider: 'hyperv', screenshot: 'console_screenshot', input: 'console_input', widgetType: 'vm', actionId: 'console', targetParam: 'id' },
};

const image = PNG.sync.write({ width: 2, height: 1, data: Buffer.from([255, 0, 0, 255, 0, 255, 0, 255]) });
const calls: { screenshot: unknown[]; click: unknown[]; move: unknown[]; scroll: unknown[]; type: string[]; key: string[]; ctrlAltDel: number } = {
  screenshot: [], click: [], move: [], scroll: [], type: [], key: [], ctrlAltDel: 0,
};

function driver(): DisplayDriver {
  return {
    protocol: 'vnc', closed: false,
    screenshot: async (maxWidth?: number) => { calls.screenshot.push(maxWidth); return { png: image, width: 2, height: 1, screenWidth: 2, screenHeight: 1 }; },
    click: async (x, y, button, double) => { calls.click.push([x, y, button, double]); },
    move: async (x, y) => { calls.move.push([x, y]); },
    scroll: async (x, y, dy) => { calls.scroll.push([x, y, dy]); },
    type: async text => { calls.type.push(text); },
    key: async keys => { calls.key.push(keys); },
    ctrlAltDel: async () => { calls.ctrlAltDel += 1; },
    close: () => undefined,
  };
}

function deps(overrides: Partial<DisplayDeps> = {}): { deps: DisplayDeps; audits: Record<string, unknown>[]; drivers: DisplayEndpoint[] } {
  const audits: Record<string, unknown>[] = [];
  const drivers: DisplayEndpoint[] = [];
  const base: DisplayDeps = {
    getSession: async id => (id === session.id ? session : id === snapshotSession.id ? snapshotSession : null),
    sessionUsable,
    hasPermission: async () => true,
    resolveProvider: async () => { throw new Error('provider path not expected'); },
    runProvider: async () => { throw new Error('provider path not expected'); },
    getDriver: async req => { drivers.push(req.endpoint); return driver(); },
    audit: async entry => { audits.push(entry as unknown as Record<string, unknown>); },
    resolveSecret: async ref => ({ name: ref.replace(/^secret:/, ''), value: 'unused', length: 6 }),
    ...overrides,
  };
  return { deps: base, audits, drivers };
}

function tool(name: string): CatalogTool {
  const found = displayTools().find(t => t.name === name);
  if (!found) throw new Error(`no tool ${name}`);
  return found;
}

function resetCalls(): void {
  calls.screenshot.length = 0; calls.click.length = 0; calls.move.length = 0;
  calls.scroll.length = 0; calls.type.length = 0; calls.key.length = 0; calls.ctrlAltDel = 0;
}

const ctx: DisplayContext = { auth: { userId: 'user-1' } as TokenPayload, ip: '203.0.113.9' };

describe('display tools catalog', () => {
  it('declares the six tools, each telling an AI to screenshot first and after', () => {
    expect(displayTools().map(t => t.name)).toEqual([
      'display_screenshot', 'display_click', 'display_move', 'display_scroll', 'display_type', 'display_key',
    ]);
    for (const t of displayTools()) {
      expect(t.description).toMatch(/screenshot/i);
      expect(t.description).toContain('Take display_screenshot first');
    }
  });
});

describe('callDisplayTool permission and session rules', () => {
  it('refuses a session that does not exist', async () => {
    const r = await callDisplayToolWithDeps(ctx, tool('display_screenshot'), { session_id: 'missing' }, deps().deps);
    expect(r.isError).toBe(true);
    expect(r.content[0].text).toMatch(/not found/);
  });

  it('refuses a session owned by someone else and an expired one', async () => {
    const other = await callDisplayToolWithDeps(ctx, tool('display_screenshot'), { session_id: session.id }, deps({ getSession: async () => ({ ...session, userId: 'user-2' }) }).deps);
    expect(other.isError).toBe(true);
    expect(other.content[0].text).toMatch(/someone else/);

    const expired = await callDisplayToolWithDeps(ctx, tool('display_screenshot'), { session_id: session.id }, deps({ getSession: async () => ({ ...session, expiresAt: now - 1 }) }).deps);
    expect(expired.isError).toBe(true);
    expect(expired.content[0].text).toMatch(/expired/);
  });

  it('refuses when the permission was revoked after the session was created', async () => {
    const r = await callDisplayToolWithDeps(ctx, tool('display_screenshot'), { session_id: session.id }, deps({ hasPermission: async () => false }).deps);
    expect(r.isError).toBe(true);
    expect(r.content[0].text).toMatch(/Not permitted/);
  });

  it('needs both server_id and vm_id when there is no session', async () => {
    const r = await callDisplayToolWithDeps(ctx, tool('display_screenshot'), { server_id: 'srv-1' }, deps().deps);
    expect(r.isError).toBe(true);
    expect(r.content[0].text).toMatch(/session_id/);
  });

  it('resolves a provider by server and VM, and checks its permission', async () => {
    const provider = {
      widgetType: 'vm', actionId: 'console', permission: 'vm.console',
      action: { target: { kind: 'vm', param: 'id' } } as never, loaded: {} as never,
    };
    const seen: Record<string, unknown>[] = [];
    const d = deps({
      resolveProvider: async () => provider,
      runProvider: async (_s, _p, params) => {
        seen.push(params as Record<string, unknown>);
        return { ok: true, endpoint: { protocol: 'vnc', host: '127.0.0.1', port: 5901 } };
      },
    });
    resetCalls();
    const r = await callDisplayToolWithDeps(ctx, tool('display_screenshot'), { server_id: 'srv-1', vm_id: 'vm-1' }, d.deps);
    expect(r.isError).toBeFalsy();
    expect(seen).toEqual([{ id: 'vm-1' }]);
    expect(d.drivers[0]).toMatchObject({ host: '127.0.0.1', port: 5901 });

    const denied = await callDisplayToolWithDeps(ctx, tool('display_screenshot'), { server_id: 'srv-1', vm_id: 'vm-1' }, deps({ hasPermission: async () => false, resolveProvider: async () => provider }).deps);
    expect(denied.isError).toBe(true);
    expect(denied.content[0].text).toMatch(/Not permitted/);
  });
});

describe('callDisplayTool actions and audit', () => {
  it('returns the screenshot as image content with its size', async () => {
    resetCalls();
    const d = deps();
    const r = await callDisplayToolWithDeps(ctx, tool('display_screenshot'), { session_id: session.id, max_width: 800 }, d.deps);
    expect(r.isError).toBeFalsy();
    expect(calls.screenshot).toEqual([800]);
    expect(r.content[0]).toMatchObject({ type: 'text' });
    expect(r.content[1]).toMatchObject({ type: 'image', mimeType: 'image/png' });
    expect(r.structuredContent).toEqual({ width: 2, height: 1, screen_width: 2, screen_height: 1 });
    expect(d.drivers[0]).toMatchObject({ protocol: 'vnc', host: '127.0.0.1', port: 5900 });
  });

  it('clicks and moves with the button and coordinates it was given', async () => {
    resetCalls();
    const d = deps();
    let r = await callDisplayToolWithDeps(ctx, tool('display_click'), { session_id: session.id, x: 10, y: 20, button: 'right', double: true }, d.deps);
    expect(r.isError).toBeFalsy();
    expect(calls.click).toEqual([[10, 20, 'right', true]]);
    r = await callDisplayToolWithDeps(ctx, tool('display_move'), { session_id: session.id, x: 1, y: 2 }, d.deps);
    expect(r.isError).toBeFalsy();
    expect(calls.move).toEqual([[1, 2]]);
    r = await callDisplayToolWithDeps(ctx, tool('display_scroll'), { session_id: session.id, x: 3, y: 4, dy: -2 }, d.deps);
    expect(r.isError).toBeFalsy();
    expect(calls.scroll).toEqual([[3, 4, -2]]);
  });

  it('logs typed text by its length only, never the content', async () => {
    resetCalls();
    const d = deps();
    const r = await callDisplayToolWithDeps(ctx, tool('display_type'), { session_id: session.id, text: 'hunter2' }, d.deps);
    expect(r.isError).toBeFalsy();
    expect(calls.type).toEqual(['hunter2']);
    const details = String(d.audits[0]?.details ?? '');
    expect(details).toContain('type 7 characters');
    expect(details).not.toContain('hunter2');
  });

  it('types a single printable display_key and logs only its length', async () => {
    resetCalls();
    const d = deps();
    const r = await callDisplayToolWithDeps(ctx, tool('display_key'), { session_id: session.id, keys: 'q' }, d.deps);
    expect(r.isError).toBeFalsy();
    expect(calls.type).toEqual(['q']);
    expect(calls.key).toEqual([]);
    const details = String(d.audits[0]?.details ?? '');
    expect(details).toContain('key 1 character');
    expect(details).not.toContain('q');
  });

  it('resolves a secret handle server-side and never returns the value', async () => {
    resetCalls();
    const seen: unknown[] = [];
    const d = deps({
      resolveSecret: async (ref, options) => { seen.push([ref, options]); return { name: 'vm/test/one', value: 'Zq7!secret', length: 10 }; },
    });
    const r = await callDisplayToolWithDeps(ctx, tool('display_type'), { session_id: session.id, secret: 'secret:vm/test/one' }, d.deps);
    expect(r.isError).toBeFalsy();
    expect(calls.type).toEqual(['Zq7!secret']);
    expect(seen).toEqual([['secret:vm/test/one', expect.objectContaining({ sink: 'display.type', serverId: 'srv-1', target: 'vm-1' })]]);
    expect(JSON.stringify(r)).not.toContain('Zq7!secret');
    expect(r.structuredContent).toEqual({ action: 'type', secret: 'vm/test/one', length: 10 });
    const details = String(d.audits[0]?.details ?? '');
    expect(details).toContain('typed secret vm/test/one (10 characters)');
    expect(details).not.toContain('Zq7!secret');
  });

  it('requires exactly one of text and secret', async () => {
    resetCalls();
    const d = deps();
    const both = await callDisplayToolWithDeps(ctx, tool('display_type'), { session_id: session.id, text: 'a', secret: 'secret:x' }, d.deps);
    expect(both.isError).toBe(true);
    expect(both.content[0].text).toMatch(/exactly one/);
    const neither = await callDisplayToolWithDeps(ctx, tool('display_type'), { session_id: session.id }, d.deps);
    expect(neither.isError).toBe(true);
    expect(neither.content[0].text).toMatch(/exactly one/);
    expect(calls.type).toEqual([]);
  });

  it('does not type or echo a secret when the resolver refuses it', async () => {
    resetCalls();
    const d = deps({ resolveSecret: async () => { throw new Error('This secret can only be used on its own server.'); } });
    const r = await callDisplayToolWithDeps(ctx, tool('display_type'), { session_id: session.id, secret: 'secret:vm/test/one' }, d.deps);
    expect(r.isError).toBe(true);
    expect(calls.type).toEqual([]);
    expect(r.content[0].text).not.toContain('Zq7!secret');
  });

  it('never puts the secret value in a driver error', async () => {
    resetCalls();
    const bad = driver();
    bad.type = async () => { throw new Error('failed while typing Zq7!secret at character 7'); };
    const d = deps({ getDriver: async () => bad, resolveSecret: async () => ({ name: 'vm/test/one', value: 'Zq7!secret', length: 10 }) });
    const r = await callDisplayToolWithDeps(ctx, tool('display_type'), { session_id: session.id, secret: 'secret:vm/test/one' }, d.deps);
    expect(r.isError).toBe(true);
    const text = r.content[0].text;
    expect(text).not.toContain('Zq7!secret');
    expect(text).not.toContain('character 7');
    expect(text).toMatch(/could not be typed/);
  });

  it('routes every MCP tool through a snapshot session endpoint', async () => {
    resetCalls();
    const d = deps();
    const id = snapshotSession.id;
    const screenshot = await callDisplayToolWithDeps(ctx, tool('display_screenshot'), { session_id: id }, d.deps);
    expect(screenshot.isError).toBeFalsy();
    await callDisplayToolWithDeps(ctx, tool('display_click'), { session_id: id, x: 5, y: 6, button: 'middle', double: true }, d.deps);
    await callDisplayToolWithDeps(ctx, tool('display_move'), { session_id: id, x: 7, y: 8 }, d.deps);
    await callDisplayToolWithDeps(ctx, tool('display_scroll'), { session_id: id, x: 9, y: 10, dy: 2 }, d.deps);
    await callDisplayToolWithDeps(ctx, tool('display_type'), { session_id: id, text: 'Secret' }, d.deps);
    await callDisplayToolWithDeps(ctx, tool('display_key'), { session_id: id, keys: 'ctrl+alt+delete' }, d.deps);
    expect(d.drivers[0]).toMatchObject({
      protocol: 'snapshot', provider: 'hyperv', screenshot: 'console_screenshot', input: 'console_input',
      widgetType: 'vm', actionId: 'console', targetParam: 'id',
    });
    expect(calls.click).toEqual([[5, 6, 'middle', true]]);
    expect(calls.move).toEqual([[7, 8]]);
    expect(calls.scroll).toEqual([[9, 10, 2]]);
    expect(calls.type).toEqual(['Secret']);
    expect(calls.key).toEqual([]);
    expect(calls.ctrlAltDel).toBe(1);
    const details = String(d.audits.find(a => String(a.details).includes('type 6 characters'))?.details ?? '');
    expect(details).toContain('type 6 characters');
    expect(details).not.toContain('Secret');
  });

  it('logs input actions with their coordinates and key names', async () => {
    resetCalls();
    const d = deps();
    await callDisplayToolWithDeps(ctx, tool('display_click'), { session_id: session.id, x: 5, y: 6 }, d.deps);
    await callDisplayToolWithDeps(ctx, tool('display_key'), { session_id: session.id, keys: 'ctrl+alt+del' }, d.deps);
    expect(String(d.audits[0]?.details)).toContain('click left at 5,6');
    expect(String(d.audits[1]?.details)).toContain('keys ctrl+alt+del');
    expect(calls.key).toEqual([]);
    expect(calls.ctrlAltDel).toBe(1);
  });

  it('rejects a coordinate outside the schema range before touching the display', async () => {
    resetCalls();
    const d = deps();
    const r = await callDisplayToolWithDeps(ctx, tool('display_click'), { session_id: session.id, x: 100001, y: 1 }, d.deps);
    expect(r.isError).toBe(true);
    expect(calls.click).toEqual([]);
  });
});
