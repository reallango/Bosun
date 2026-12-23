import { describe, expect, it } from 'vitest';
import { DEFAULT_SCAN_INTERVAL_MS, MISSING_SCANS_TO_DELETE, reconcile } from './reconcile';

const SERVER = 'srv1';
const T0 = Date.parse('2026-01-01T00:00:00.000Z');
const iso = (ms: number) => new Date(ms).toISOString();
const LID = 'a'.repeat(32);

type Obj = Record<string, unknown>;
type Row = Record<string, unknown>;

const container = (extra: Obj = {}): Obj => ({
  kind: 'container', name: 'web', docker_id: 'd1', image: 'nginx:1', stack: null, privileged: false, risky: false, ...extra,
});
const row = (extra: Row = {}): Row => ({
  id: LID, server_id: SERVER, kind: 'container', name: 'web', owner: 'user:1', owner_name: null, instance: null,
  status: 'active', image: 'nginx:1', stack: null, privileged: 0, risky: 0, docker_id: 'd1',
  first_seen: iso(T0 - 10 * DEFAULT_SCAN_INTERVAL_MS), last_seen: iso(T0 - DEFAULT_SCAN_INTERVAL_MS), missing_scans: 0,
  note: null, suggestion: null, ...extra,
});
const unownedRow = (extra: Row = {}): Row => row({
  id: `unowned:${SERVER}:container:d9`, owner: null, status: 'unowned', docker_id: 'd9',
  first_seen: iso(T0), last_seen: iso(T0), ...extra,
});
const unownedObject = (extra: Obj = {}): Obj => container({ docker_id: 'd9', label_id: undefined, owner: undefined, ...extra });

const run = (rows: Row[], objects: Obj[], now = T0) => reconcile({ rows, objects, now, serverId: SERVER });
const byId = (rows: Row[], id: string) => rows.find((r) => r.id === id);

describe('ownership reconcile', () => {
  it('inserts a labelled object as active, keyed by its label id', () => {
    const { rows } = run([], [container({ label_id: LID, owner: 'user:1' })]);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ id: LID, server_id: SERVER, kind: 'container', name: 'web', owner: 'user:1', status: 'active', docker_id: 'd1' });
  });

  it('follows a rename by id, never by name', () => {
    const { rows } = run([row({ name: 'old' })], [container({ label_id: LID, owner: 'user:1', name: 'new' })]);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ id: LID, name: 'new', status: 'active', missing_scans: 0 });
  });

  it('follows a recreate (a new Docker id) by id, including Unraid recreating its own container', () => {
    const { rows } = run([row({ docker_id: 'old' })], [container({ label_id: LID, owner: 'user:1', docker_id: 'new' })]);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ id: LID, docker_id: 'new', status: 'active', missing_scans: 0 });
  });

  it('marks a row missing, then deleted after three scans without the object, and keeps it as history', () => {
    let rows = [row()];
    for (let scan = 1; scan <= MISSING_SCANS_TO_DELETE; scan++) {
      const out = run(rows, [], T0 + scan * DEFAULT_SCAN_INTERVAL_MS);
      rows = out.rows as Row[];
      expect(out.removed).toEqual([]);
      expect(byId(rows, LID)).toMatchObject({
        status: scan >= MISSING_SCANS_TO_DELETE ? 'deleted' : 'missing',
        missing_scans: scan,
      });
    }
    expect(rows).toHaveLength(1);
  });

  it('records an unlabelled object as unowned by its Docker id, and gone when it disappears', () => {
    const first = run([], [unownedObject()]);
    const unowned = first.rows[0];
    expect(unowned).toMatchObject({ id: `unowned:${SERVER}:container:d9`, status: 'unowned', owner: null, name: 'web' });

    const renamed = run([unowned], [unownedObject({ name: 'renamed' })]);
    expect(renamed.rows[0]).toMatchObject({ status: 'unowned', name: 'renamed' });

    const gone = run(renamed.rows as Row[], []);
    expect(gone.rows[0]).toMatchObject({ status: 'gone', name: 'renamed' });
  });

  it('puts a second live object with the same label id in a conflict row and leaves the original as it was', () => {
    const { rows } = run(
      [row({ docker_id: 'd1' })],
      [container({ label_id: LID, owner: 'user:1', docker_id: 'd1' }), container({ label_id: LID, owner: 'user:1', docker_id: 'd2', name: 'copy' })],
    );
    expect(byId(rows, LID)).toMatchObject({ status: 'active', docker_id: 'd1' });
    const conflict = rows.find((r) => r.status === 'conflict')!;
    expect(conflict).toMatchObject({ docker_id: 'd2', note: expect.stringContaining(LID) });
    expect(conflict.id).toBe(`conflict:${SERVER}:container:d2`);
  });

  it('puts an object whose owner label changed in a tampered row and leaves the original untouched', () => {
    const { rows } = run([row({ owner: 'user:1' })], [container({ label_id: LID, owner: 'user:2' })]);
    const tampered = rows.find((r) => r.status === 'tampered')!;
    expect(tampered).toMatchObject({ owner: 'user:2', note: expect.stringContaining('user:1') });
    expect(byId(rows, LID)).toMatchObject({ owner: 'user:1', status: 'missing', missing_scans: 1 });
  });

  it('reports an object the scan marked tampered as a tampered row, never as owned or unowned', () => {
    const { rows } = run([], [container({ docker_id: 'd5', label_id: '', owner: '', tampered: true })]);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      id: `tampered:${SERVER}:container:d5`, kind: 'container', name: 'web', docker_id: 'd5',
      status: 'tampered', owner: null, note: expect.stringContaining('bosun.own.*'),
    });
    const again = run(rows as Row[], [container({ docker_id: 'd5', label_id: '', owner: '', tampered: true })], T0 + DEFAULT_SCAN_INTERVAL_MS);
    expect(again.rows).toHaveLength(1);
    expect(again.rows[0]).toMatchObject({ status: 'tampered', missing_scans: 0, last_seen: iso(T0 + DEFAULT_SCAN_INTERVAL_MS) });
  });

  describe('re-attach suggestion', () => {
    const missing = (extra: Row = {}) => row({ status: 'active', last_seen: iso(T0 - 1000), ...extra });
    const suggest = (rows: Row[], objects: Obj[]) => run(rows, objects, T0).rows.find((r) => r.id === LID)!;

    it('suggests exactly one live unowned container of the same name, image and stack', () => {
      const r = suggest([missing(), unownedRow()], [unownedObject()]);
      expect(r.status).toBe('missing');
      expect(r.suggestion).toBeTruthy();
      expect(JSON.parse(String(r.suggestion))).toMatchObject({ candidate: `unowned:${SERVER}:container:d9`, name: 'web', image: 'nginx:1' });
      expect(r.note).toBeNull();
    });

    it('says several rows match when two missing rows fit the same candidate', () => {
      const second = row({ id: 'b'.repeat(32), docker_id: 'd2', last_seen: iso(T0 - 1000) });
      const rows = run([missing(), second, unownedRow()], [unownedObject()], T0).rows;
      for (const id of [LID, String(second.id)]) {
        expect(byId(rows, id)).toMatchObject({ suggestion: null, note: 'several rows match' });
      }
    });

    it('says several candidates match when two unowned containers fit one row', () => {
      const other = unownedRow({ id: `unowned:${SERVER}:container:d8`, docker_id: 'd8' });
      const rows = run([missing(), unownedRow(), other], [unownedObject(), unownedObject({ docker_id: 'd8' })], T0).rows;
      expect(byId(rows, LID)).toMatchObject({ suggestion: null, note: 'several candidates match' });
    });

    it('never suggests a privileged or risky candidate', () => {
      for (const flag of [{ privileged: true }, { risky: true }]) {
        const r = suggest([missing(), unownedRow({ ...flag })], [unownedObject(flag)]);
        expect(r.suggestion).toBeNull();
      }
    });

    it('never suggests for a privileged or risky missing row', () => {
      for (const flag of [{ privileged: 1 }, { risky: 1 }]) {
        const r = suggest([missing(flag)], [unownedObject()]);
        expect(r.suggestion).toBeNull();
      }
    });

    it('needs the same image and stack', () => {
      expect(suggest([missing()], [unownedObject({ image: 'nginx:2' })]).suggestion).toBeNull();
      expect(suggest([missing()], [unownedObject({ stack: 'other' })]).suggestion).toBeNull();
    });

    it('needs the candidate to appear within one scan of the row going missing', () => {
      const late = unownedRow({ first_seen: iso(T0 - 2 * DEFAULT_SCAN_INTERVAL_MS) });
      expect(suggest([missing()], [unownedObject()]).suggestion).toBeTruthy();
      expect(suggest([missing(), late], [unownedObject()]).suggestion).toBeNull();
    });

    it('is only a hint: the row stays missing and no status becomes active', () => {
      const rows = run([missing(), unownedRow()], [unownedObject()], T0).rows;
      const original = byId(rows, LID)!;
      expect(original.status).toBe('missing');
      expect(rows.filter((r) => r.status === 'active')).toEqual([]);
      // The report has no field a host script could read as an allow: the label is the only source of truth.
      expect(Object.keys(original)).not.toContain('allowed');
    });
  });

  it('prunes deleted or gone history only after the retention', () => {
    const old = row({ status: 'deleted', last_seen: iso(T0 - 100 * 24 * 60 * 60 * 1000) });
    const recent = row({ id: 'c'.repeat(32), status: 'deleted', last_seen: iso(T0 - 1000) });
    const { rows, removed } = run([old, recent], [], T0);
    expect(removed).toEqual([old.id]);
    expect(byId(rows, String(recent.id))).toBeDefined();
  });

  it('is deterministic and needs a server id', () => {
    const args = { rows: [row()], objects: [container({ label_id: LID, owner: 'user:1' })], now: T0, serverId: SERVER };
    expect(reconcile(args)).toEqual(reconcile(args));
    expect(() => reconcile({ rows: [], objects: [], now: T0 } as never)).toThrow(/serverId/);
  });
});
