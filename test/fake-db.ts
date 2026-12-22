/**
 * A tiny in-memory stand-in for the rqlite client, covering the statements the
 * OIDC code paths use. Tests install it with vi.mock('@/lib/db/rqlite-client').
 */

export interface FakeUserRow {
  id: string;
  username: string;
  role: string;
  email: string | null;
  display_name?: string | null;
  password_hash?: string;
  disabled?: number;
  mfa_method?: string;
  totp_secret?: string | null;
  totp_enabled?: number;
  mfa_backup_codes?: string | null;
  password_changed_at?: string | null;
  last_login?: string | null;
}

export interface FakeIdentityRow {
  id: string;
  user_id: string;
  issuer: string;
  subject: string;
  email_at_link_time: string | null;
  created_at: string;
  last_login_at: string | null;
}

export interface QueryResult {
  columns: string[];
  types: string[];
  values: unknown[][];
}

export interface ExecuteResult {
  last_insert_id: string;
  rows_affected: number;
}

export function rowsToObjects(r: { columns: string[]; values: unknown[][] }): Record<string, unknown>[] {
  return r.values.map(row => Object.fromEntries(r.columns.map((c, i) => [c, row[i]])));
}

const USER_COLUMNS = [
  'id', 'username', 'role', 'email', 'display_name', 'password_hash', 'disabled',
  'mfa_method', 'totp_secret', 'totp_enabled', 'mfa_backup_codes', 'password_changed_at',
];

function userRow(u: FakeUserRow): unknown[] {
  return [
    u.id, u.username, u.role, u.email ?? null, u.display_name ?? null, u.password_hash ?? 'scrypt:abc:def',
    u.disabled ?? 0, u.mfa_method ?? 'none', u.totp_secret ?? null, u.totp_enabled ?? 0,
    u.mfa_backup_codes ?? null, u.password_changed_at ?? null,
  ];
}

export class FakeDb {
  config = new Map<string, string>();
  users: FakeUserRow[] = [];
  identities: FakeIdentityRow[] = [];
  sessions: Record<string, unknown>[] = [];
  statements: { sql: string; params: unknown[] }[] = [];

  reset(): void {
    this.config.clear();
    this.users = [];
    this.identities = [];
    this.sessions = [];
    this.statements = [];
  }

  async query(sql: string, params: unknown[] = []): Promise<QueryResult> {
    this.statements.push({ sql, params });
    const ok = (columns: string[], values: unknown[][]): QueryResult => ({ columns, types: columns.map(() => 'text'), values });

    if (/FROM app_config WHERE key IN/.test(sql)) {
      const keys = params.map(String);
      return ok(['key', 'value'], keys.filter(k => this.config.has(k)).map(k => [k, this.config.get(k)]));
    }
    if (/SELECT value FROM app_config WHERE key = \?/.test(sql)) {
      const key = String(params[0]);
      return ok(['value'], this.config.has(key) ? [[this.config.get(key)]] : []);
    }
    if (/SELECT id, username, role, disabled, password_hash FROM users/.test(sql)) {
      return ok(['id', 'username', 'role', 'disabled', 'password_hash'],
        this.users.map(u => [u.id, u.username, u.role, u.disabled ?? 0, u.password_hash ?? 'scrypt:abc:def']));
    }
    if (/SELECT id, role, disabled FROM users/.test(sql)) {
      return ok(['id', 'role', 'disabled'], this.users.map(u => [u.id, u.role, u.disabled ?? 0]));
    }
    if (/lower\(email\) = lower\(\?\)/.test(sql)) {
      const email = String(params[0]).toLowerCase();
      return ok(USER_COLUMNS, this.users.filter(u => (u.email || '').toLowerCase() === email).slice(0, 2).map(userRow));
    }
    if (/FROM users WHERE id = \?/.test(sql)) {
      const user = this.users.find(u => u.id === String(params[0]));
      return ok(USER_COLUMNS, user ? [userRow(user)] : []);
    }
    if (/FROM oidc_identities WHERE issuer = \? AND subject = \?/.test(sql)) {
      const [issuer, subject] = params.map(String);
      const row = this.identities.find(i => i.issuer === issuer && i.subject === subject);
      return ok(['id', 'user_id', 'issuer', 'subject', 'email_at_link_time', 'created_at', 'last_login_at'],
        row ? [[row.id, row.user_id, row.issuer, row.subject, row.email_at_link_time, row.created_at, row.last_login_at]] : []);
    }
    return ok([], []);
  }

  async execute(sql: string, params: unknown[] = []): Promise<ExecuteResult> {
    this.statements.push({ sql, params });
    if (/INSERT INTO app_config/.test(sql)) {
      this.config.set(String(params[0]), String(params[1]));
      return { last_insert_id: '0', rows_affected: 1 };
    }
    if (/INSERT INTO oidc_identities/.test(sql)) {
      const [id, userId, issuer, subject, email, createdAt, lastLoginAt] = params.map(v => (v == null ? null : String(v)));
      if (this.identities.some(i => i.issuer === issuer && i.subject === subject)) {
        throw new Error('UNIQUE constraint failed: oidc_identities.issuer, oidc_identities.subject');
      }
      this.identities.push({
        id: String(id), user_id: String(userId), issuer: String(issuer), subject: String(subject),
        email_at_link_time: email, created_at: String(createdAt), last_login_at: lastLoginAt,
      });
      return { last_insert_id: '0', rows_affected: 1 };
    }
    if (/UPDATE oidc_identities SET last_login_at/.test(sql)) {
      const row = this.identities.find(i => i.id === String(params[1]));
      if (row) row.last_login_at = String(params[0]);
      return { last_insert_id: '0', rows_affected: row ? 1 : 0 };
    }
    if (/INSERT INTO sessions/.test(sql)) {
      this.sessions.push({ id: params[0], user_id: params[1], token_hash: params[2], ip: params[3], user_agent: params[4], expires_at: params[5] });
      return { last_insert_id: '0', rows_affected: 1 };
    }
    if (/UPDATE users SET last_login/.test(sql)) return { last_insert_id: '0', rows_affected: 1 };
    if (/DELETE FROM users WHERE id = \?/.test(sql)) {
      const id = String(params[0]);
      const before = this.users.length;
      this.users = this.users.filter(u => u.id !== id);
      return { last_insert_id: '0', rows_affected: before - this.users.length };
    }
    if (/DELETE FROM oidc_identities WHERE user_id = \?/.test(sql)) {
      const userId = String(params[0]);
      const before = this.identities.length;
      this.identities = this.identities.filter(i => i.user_id !== userId);
      return { last_insert_id: '0', rows_affected: before - this.identities.length };
    }
    return { last_insert_id: '0', rows_affected: 0 };
  }

  async executeBatch(stmts: { sql: string; params?: unknown[] }[]): Promise<ExecuteResult[]> {
    const results: ExecuteResult[] = [];
    for (const s of stmts) results.push(await this.execute(s.sql, s.params || []));
    return results;
  }
}
