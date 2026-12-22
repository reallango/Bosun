import { instanceDetailNeedle, instanceIdProblem } from './instance';

/** A filter value the audit route must refuse with 400. */
export class AuditFilterError extends Error {
  status = 400;
  code = 'INVALID_PARAMS';

  constructor(message: string) {
    super(message);
    this.name = 'AuditFilterError';
  }
}

/**
 * The WHERE clauses and parameters of GET /api/audit-logs, in the order they are added. `instance_id` (the older
 * `instance` still works) matches the exact JSON key and value in `details`: instr is a substring test on the encoded
 * text, so no LIKE wildcards and no match of the id inside another field.
 */
export function auditLogFilter(search: URLSearchParams): { sql: string; params: unknown[] } {
  const userId = search.get('user_id');
  const action = search.get('action');
  const category = search.get('category') || search.get('resource_type');
  const instance = search.get('instance_id') ?? search.get('instance');
  const problem = instanceIdProblem(instance);
  if (problem) throw new AuditFilterError(problem);

  let sql = '';
  const params: unknown[] = [];
  if (userId) { sql += ' AND a.user_id = ?'; params.push(userId); }
  if (action) { sql += ' AND a.action LIKE ?'; params.push(`%${action}%`); }
  if (category) { sql += ' AND a.category = ?'; params.push(category); }
  if (instance) { sql += ' AND instr(a.details, ?) > 0'; params.push(instanceDetailNeedle(instance)); }
  return { sql, params };
}
