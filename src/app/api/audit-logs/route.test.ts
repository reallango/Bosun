import { beforeEach, describe, expect, it, vi } from 'vitest';
import { NextRequest, NextResponse } from 'next/server';

const m = vi.hoisted(() => ({ auth: vi.fn(), query: vi.fn() }));

vi.mock('@/lib/auth/middleware', () => ({ requireLevel: m.auth }));
vi.mock('@/lib/db/rqlite-client', () => ({
  rqlite: { query: m.query },
  rowsToObjects: (result: { columns: string[]; values: unknown[][] }) =>
    result.values.map(row => Object.fromEntries(result.columns.map((column, i) => [column, row[i]]))),
}));

import { GET } from './route';

type Row = Record<string, unknown>;

const rows: Row[] = [
  { id: 'a1', details: JSON.stringify({ name: 'vm/a', length: 20, instance_id: 'lab-a' }), action: 'secret.create', category: 'secret' },
  { id: 'a2', details: JSON.stringify({ widget: 'vm', action: 'start', instance_id: 'lab-a' }), action: 'widget.action', category: 'widget' },
  { id: 'b1', details: JSON.stringify({ name: 'vm/b', instance_id: 'lab-b' }), action: 'secret.create', category: 'secret' },
  { id: 'b2', details: JSON.stringify({ name: 'lab-a' }), action: 'secret.create', category: 'secret' },
  { id: 'b3', details: 'session 12 (vnc) for lab-a', action: 'display.open', category: 'display' },
  { id: 'b4', details: null, action: 'auth.login', category: 'auth' },
];

const columns = ['id', 'details', 'action', 'category', 'username', 'api_key_name', 'server_name', 'server_id', 'user_id'];

/** A stand-in for the database that applies the same clauses the route builds. */
function fakeQuery(sql: string, params: unknown[]) {
  let out = [...rows];
  let p = 0;
  if (sql.includes('AND a.user_id = ?')) { const v = params[p++]; out = out.filter(r => r.user_id === v); }
  if (sql.includes('AND a.action LIKE ?')) { const v = String(params[p++]).replace(/%/g, ''); out = out.filter(r => String(r.action).includes(v)); }
  if (sql.includes('AND a.category = ?')) { const v = params[p++]; out = out.filter(r => r.category === v); }
  if (sql.includes('instr(a.details, ?)')) { const v = String(params[p++]); out = out.filter(r => String(r.details ?? '').includes(v)); }
  return { columns, values: out.map(r => columns.map(c => r[c] ?? null)) };
}

const request = (query = '') => new NextRequest(`http://localhost/api/audit-logs${query}`);
const auth = { userId: 'u1', username: 'alice', role: 'admin' };

beforeEach(() => {
  m.auth.mockReset().mockResolvedValue(auth);
  m.query.mockReset().mockImplementation(fakeQuery);
});

describe('GET /api/audit-logs', () => {
  it('returns only the entries stamped with the instance id', async () => {
    const res = await GET(request('?instance_id=lab-a'));
    expect(res.status).toBe(200);
    expect((await res.json()).data.logs.map((l: Row) => l.id)).toEqual(['a1', 'a2']);
  });

  it('does not return an entry that only mentions the id in another field', async () => {
    const res = await GET(request('?instance_id=lab-a'));
    const ids = (await res.json()).data.logs.map((l: Row) => l.id);
    expect(ids).not.toContain('b2');   // a secret named "lab-a"
    expect(ids).not.toContain('b3');   // a display session for a VM named "lab-a"
    expect(ids).not.toContain('b1');   // another instance
    expect(ids).not.toContain('b4');   // no details
  });

  it('combines the instance filter with the other filters', async () => {
    const res = await GET(request('?instance_id=lab-a&action=create&category=secret'));
    expect((await res.json()).data.logs.map((l: Row) => l.id)).toEqual(['a1']);
    const [sql, params] = m.query.mock.calls[0];
    expect(sql).toContain('AND a.action LIKE ? AND a.category = ? AND instr(a.details, ?) > 0');
    expect(params.slice(0, 3)).toEqual(['%create%', 'secret', '"instance_id":"lab-a"']);
    expect(params.slice(3)).toEqual([100, 0]);
  });

  it('refuses a malformed instance id with 400', async () => {
    const res = await GET(request('?instance_id=Lab%20A'));
    expect(res.status).toBe(400);
    expect((await res.json()).error).toMatchObject({ code: 'INVALID_PARAMS' });
    expect(m.query).not.toHaveBeenCalled();
  });

  it('maps the row fields the Audit Log page shows', async () => {
    m.query.mockImplementation((sql: string, params: unknown[]) => {
      const result = fakeQuery(sql, params);
      const username = result.columns.indexOf('username');
      result.values[0][username] = 'alice';
      return result;
    });
    const res = await GET(request('?instance_id=lab-a&limit=1'));
    expect((await res.json()).data.logs[0]).toMatchObject({
      id: 'a1', user_email: 'alice', resource_type: 'secret', resource_id: null,
    });
  });

  it('refuses an unauthenticated request', async () => {
    m.auth.mockResolvedValue(new NextResponse('{}', { status: 403 }) as never);
    const res = await GET(request('?instance_id=lab-a'));
    expect(res.status).toBe(403);
    expect(m.query).not.toHaveBeenCalled();
  });
});
