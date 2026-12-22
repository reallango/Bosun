import { describe, expect, it } from 'vitest';
import { auditLogFilter, AuditFilterError } from './filter';
import { instanceDetail, instanceDetailNeedle } from './instance';

/** What `instr(a.details, ?) > 0` does with the needle the filter passes. */
const matches = (details: unknown, instanceId: string) => JSON.stringify(details).includes(instanceDetailNeedle(instanceId));

describe('the audit instance filter', () => {
  it('looks for the exact JSON key and value', () => {
    expect(auditLogFilter(new URLSearchParams('instance_id=lab-a'))).toEqual({
      sql: ' AND instr(a.details, ?) > 0',
      params: ['"instance_id":"lab-a"'],
    });
  });

  it('still accepts the older parameter name', () => {
    expect(auditLogFilter(new URLSearchParams('instance=lab-a'))).toEqual({
      sql: ' AND instr(a.details, ?) > 0',
      params: ['"instance_id":"lab-a"'],
    });
  });

  it('combines with the other filters in the order they are added', () => {
    const filter = auditLogFilter(new URLSearchParams('user_id=u1&action=create&category=secret&instance_id=lab-a&limit=5'));
    expect(filter.sql).toBe(' AND a.user_id = ? AND a.action LIKE ? AND a.category = ? AND instr(a.details, ?) > 0');
    expect(filter.params).toEqual(['u1', '%create%', 'secret', '"instance_id":"lab-a"']);
    expect(auditLogFilter(new URLSearchParams('resource_type=server')).sql).toBe(' AND a.category = ?');
    expect(auditLogFilter(new URLSearchParams(''))).toEqual({ sql: '', params: [] });
  });

  it('refuses a malformed id instead of matching nothing', () => {
    for (const bad of ['Lab', '-a', 'a b', 'a'.repeat(65)]) {
      expect(() => auditLogFilter(new URLSearchParams({ instance_id: bad }))).toThrow(AuditFilterError);
      try {
        auditLogFilter(new URLSearchParams({ instance_id: bad }));
      } catch (error) {
        expect(error).toMatchObject({ status: 400, code: 'INVALID_PARAMS' });
      }
    }
    expect(auditLogFilter(new URLSearchParams({ instance_id: 'a'.repeat(64) })).params).toHaveLength(1);
  });
});

describe('instance details matching', () => {
  it('matches an entry stamped with the id', () => {
    expect(matches({ name: 'vm/test', length: 20, ...instanceDetail('lab-a') }, 'lab-a')).toBe(true);
    expect(matches({ widget: 'vm', action: 'start', ...instanceDetail('lab.a_1-2') }, 'lab.a_1-2')).toBe(true);
  });

  it('does not match the id mentioned in another field', () => {
    expect(matches({ name: 'lab-a' }, 'lab-a')).toBe(false);
    expect(matches({ name: 'vm/test', note: '"instance_id":"lab-a"' }, 'lab-a')).toBe(false);
    expect(matches({ widget: 'vm', action: 'lab-a', params: { name: 'lab-a' } }, 'lab-a')).toBe(false);
  });

  it('does not match a longer id that starts with it, or another id', () => {
    expect(matches({ ...instanceDetail('lab-a-2') }, 'lab-a')).toBe(false);
    expect(matches({ ...instanceDetail('lab-b') }, 'lab-a')).toBe(false);
  });

  it('adds nothing when no label was given', () => {
    expect(instanceDetail(null)).toEqual({});
    expect(instanceDetail('')).toEqual({});
  });
});
