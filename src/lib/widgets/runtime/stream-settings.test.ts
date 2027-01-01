import { beforeEach, describe, expect, it, vi } from 'vitest';

const h = vi.hoisted(() => ({ widgets: {} as Record<string, Record<string, unknown>> }));

vi.mock('@/lib/db/rqlite-client', () => ({
  rowsToObjects: (r: { rows: unknown[] }) => r.rows,
  rqlite: { query: vi.fn(async (sql: string, args: string[]) => {
    if (sql.includes('FROM servers')) return { values: [['linux']], rows: [{ platform: 'linux' }] };
    const config = sql.includes('FROM widgets') && args[1] === 's1' && args[2] === 'device' ? h.widgets[args[0]] : undefined;
    return { rows: config ? [{ id: args[0], config: JSON.stringify(config) }] : [] };
  }) },
}));
vi.mock('@/lib/widgets/materialize-db', () => ({ getPackageFile: async () => 'cat\n' }));

import { prepareStreamAction } from './stream';
import type { LoadedSpec } from './execute';
import type { ActionSpec } from './spec';

const url = { type: 'string', maxLength: 200, pattern: '^http://[a-z0-9.:]+$', default: 'http://127.0.0.1' };
const action = {
  id: 'put', kind: 'upload', permission: 'device.files', as: 'shell', command: '', timeoutSec: 60,
  params: { name: { type: 'string', maxLength: 50 } }, result: 'none', after: 'none',
  stream: { script: 'put', maxBytes: 1024, timeoutSec: 60, args: { base_url: 'config.base_url' } },
} as unknown as ActionSpec;
const loaded = {
  type: 'device', packageId: 'device', network: [], credentials: [],
  spec: { version: 2, actions: [action], scripts: { put: { as: 'shell', timeoutSec: 60, files: { linux: 'scripts/put.sh' }, linux: 'scripts/put.sh', params: { name: { type: 'string', maxLength: 50 }, base_url: url } } } },
} as unknown as LoadedSpec;
const run = (params: Record<string, string>, instanceId?: string) => prepareStreamAction('s1', loaded, action, params, { instanceId });

describe('a file transfer that reads the settings of its widget', () => {
  beforeEach(() => { h.widgets = { one: { base_url: 'http://10.0.0.1' }, two: { base_url: 'http://10.0.0.2' }, unset: {}, bad: { base_url: 'file:///etc' } }; });

  it('uses the address of the widget the request names', async () => {
    expect((await run({ name: 'a' }, 'one')).values).toMatchObject({ name: 'a', base_url: 'http://10.0.0.1' });
    expect((await run({ name: 'a' }, 'two')).values.base_url).toBe('http://10.0.0.2');
    expect((await run({ name: 'a' }, 'unset')).values.base_url).toBe('http://127.0.0.1');
  });

  it('refuses without a widget, for a widget that is not here, and for an invalid setting', async () => {
    await expect(run({ name: 'a' })).rejects.toMatchObject({ status: 400, code: 'WIDGET_REQUIRED' });
    await expect(run({ name: 'a' }, 'gone')).rejects.toMatchObject({ status: 404 });
    await expect(run({ name: 'a' }, 'bad')).rejects.toMatchObject({ status: 400, code: 'INVALID_PARAMS' });
  });

  it('never takes the value from the caller', async () => {
    const r = await run({ name: 'a', base_url: 'http://6.6.6.6' }, 'one').then(p => p.values.base_url, () => 'refused');
    expect(r).not.toBe('http://6.6.6.6');
  });
});
