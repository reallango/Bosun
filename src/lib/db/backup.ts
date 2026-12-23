/**
 * Database backup, restore and portable export/import.
 *
 * Three formats are supported, each with different trade-offs:
 *
 *  - `json`   Portable, inspectable document. Supports table scope and secret
 *             redaction. Import merges row-by-row with INSERT OR REPLACE.
 *  - `sqlite` Raw SQLite file from rqlite's hot-backup endpoint (`/db/backup`).
 *             Full fidelity, but secrets cannot be redacted and restore replaces
 *             the whole database via `/db/load`.
 *  - `sql`    Text dump of DDL + INSERTs, restored the same way as `sqlite`.
 *
 * Secrets (encrypted SSH keys, password hashes, TOTP seeds) are redacted by
 * default in JSON exports. Opting in emits the *encrypted* ciphertext only -
 * plaintext is never exported. Redacted rows are skipped on import so a
 * placeholder can never overwrite a real credential.
 */
import { rqlite, rowsToObjects } from './rqlite-client';
import { runMigrations } from './migrations';
import { appVersion } from '@/lib/update/version';
import { scaleWidgetGridRow } from './grid-scale';
import { invalidateUserStatus } from '@/lib/auth/user-status';
import { invalidateApiKeyCache } from '@/lib/auth/api-key-auth';
import { invalidatePermissionCache } from '@/lib/permissions/store';
import {
  EXPECTED_MIGRATIONS,
  SCHEMA_VERSION,
  getMigrationStatus,
} from './migrations';

export const BACKUP_FORMAT_VERSION = 1;

export type BackupFormat = 'json' | 'sqlite' | 'sql';

// Tables included in a JSON backup, ordered so that foreign keys are satisfied
// on import (referenced tables first).
export const BACKUP_TABLES: string[] = [
  'ssh_keys',
  'servers',
  'dashboards',
  'widgets',
  'alert_rules',
  'notifications',
  'notification_channels',
  'app_config',
  'users',
  'sessions',
  'audit_log',
  'host_snapshots',
  'metric_rollups',
  'metric_samples',
  'custom_widgets',
  'api_keys',
  // Permission groups: groups and server groups before the rows that reference them.
  'permission_groups',
  'permission_grants',
  'server_groups',
  'server_group_members',
  'user_groups',
  'api_key_groups',
  'permission_definitions',
  'widget_packages',
  'metric_definitions',
  'access_requests',
  'task_dismissals',
  'schedules',
  'schedule_runs',
  'notification_deliveries',
  'phone_links',
];

// Tables excluded by default because they can grow very large.
export const LARGE_TABLES: string[] = ['metric_samples', 'metric_rollups', 'host_snapshots', 'audit_log'];

// Columns that hold encrypted credentials. Redacted by default in JSON exports.
const SECRET_COLUMNS = ['private_key_enc', 'passphrase_enc', 'password_hash', 'totp_secret', 'mfa_backup_codes', 'key_hash'];
const REDACTED_PLACEHOLDER = '__REDACTED__';

export interface BackupMeta {
  format: BackupFormat;
  formatVersion: number;
  schemaVersion: string;
  appVersion: string;
  exportedAt: string;
  nodeId: string | null;
  migrationIds: string[];
  includesSecrets: boolean;
  tables: string[];
}

export interface BackupDocument {
  meta: BackupMeta;
  tables: Record<string, Record<string, unknown>[]>;
}

export interface ExportOptions {
  format?: BackupFormat;
  tables?: string[];
  includeSecrets?: boolean;
  excludeLarge?: boolean;
}

export interface ExportResult {
  format: BackupFormat;
  contentType: string;
  filename: string;
  // JSON: serializable document. sqlite/sql: raw bytes / text to stream directly.
  body: BackupDocument | Uint8Array | string;
}

export interface ImportOptions {
  // Full restore (rqlite /db/load). Required for sqlite/sql, optional for json.
  replace?: boolean;
}

export interface ImportResult {
  format: BackupFormat;
  schemaVersion: string | null;
  counts: Record<string, number>;
  warnings: string[];
}

function redactRows(rows: Record<string, unknown>[]): Record<string, unknown>[] {
  return rows.map(row => {
    const copy: Record<string, unknown> = { ...row };
    for (const col of SECRET_COLUMNS) {
      if (copy[col] !== null && copy[col] !== undefined) {
        copy[col] = REDACTED_PLACEHOLDER;
      }
    }
    return copy;
  });
}

function timestamp(): string {
  return new Date().toISOString().replace(/[:.]/g, '-');
}

function buildMeta(
  format: BackupFormat,
  migrationIds: string[],
  tables: string[],
  includesSecrets: boolean,
): BackupMeta {
  const schemaVersion = migrationIds.length
    ? migrationIds[migrationIds.length - 1]
    : String(SCHEMA_VERSION);
  return {
    format,
    formatVersion: BACKUP_FORMAT_VERSION,
    schemaVersion,
    appVersion: appVersion(),
    exportedAt: new Date().toISOString(),
    nodeId: process.env.NODE_NAME || null,
    migrationIds,
    includesSecrets,
    tables,
  };
}

async function collectJsonTables(
  tables: string[],
  includeSecrets: boolean,
): Promise<Record<string, Record<string, unknown>[]>> {
  const out: Record<string, Record<string, unknown>[]> = {};
  for (const table of tables) {
    const result = await rqlite.query(`SELECT * FROM ${table}`);
    const rows = rowsToObjects(result);
    out[table] = includeSecrets ? rows : redactRows(rows);
  }
  return out;
}

function sqlLiteral(value: unknown): string {
  if (value === null || value === undefined) return 'NULL';
  if (typeof value === 'number') return String(value);
  if (typeof value === 'bigint') return String(value);
  return `'${String(value).replace(/'/g, "''")}'`;
}

async function buildSqlDump(): Promise<string> {
  const lines: string[] = [
    `-- Bosun SQL dump`,
    `-- schema version: ${SCHEMA_VERSION}`,
    `-- format version: ${BACKUP_FORMAT_VERSION}`,
    `-- exported at: ${new Date().toISOString()}`,
    '',
    // rqlite's /db/load runs the text as it is and only rolls back a transaction the text opened itself (verified
    // against rqlite 9.4.5: handleLoad sends the dump as one statement with RollbackOnError, and the ROLLBACK it issues
    // on a failure undoes whatever the dump already did). So the whole restore is one transaction: a statement that
    // fails leaves the database as it was instead of half-restored.
    'BEGIN TRANSACTION;',
  ];

  // schema_migrations comes along so a restore knows which migrations the data already has (without it every migration
  // would run again on the restored tables); indexes are dumped too, since DROP TABLE takes them with it.
  const dumpTables = BACKUP_TABLES.includes('schema_migrations') ? BACKUP_TABLES : [...BACKUP_TABLES, 'schema_migrations'];
  for (const table of dumpTables) {
    const schemaResult = await rqlite.query(
      "SELECT sql FROM sqlite_master WHERE type = 'table' AND name = ?",
      [table],
    );
    const ddl = schemaResult.values[0]?.[0];
    if (!ddl) continue;

    lines.push(`DROP TABLE IF EXISTS ${table};`);
    lines.push(`${String(ddl)};`);

    const rowsResult = await rqlite.query(`SELECT * FROM ${table}`);
    const rows = rowsToObjects(rowsResult);
    for (const row of rows) {
      const cols = Object.keys(row);
      const vals = cols.map(c => sqlLiteral(row[c]));
      lines.push(`INSERT INTO ${table} (${cols.join(', ')}) VALUES (${vals.join(', ')});`);
    }
    lines.push('');
  }

  const indexes = await rqlite.query("SELECT sql, tbl_name FROM sqlite_master WHERE type = 'index' AND sql IS NOT NULL ORDER BY name");
  for (const [ddl, tbl] of indexes.values || []) {
    if (ddl && dumpTables.includes(String(tbl))) lines.push(`${String(ddl).replace(/^CREATE (UNIQUE )?INDEX (IF NOT EXISTS )?/i, (_m, u) => `CREATE ${u || ''}INDEX IF NOT EXISTS `)};`);
  }

  lines.push('COMMIT;');
  return lines.join('\n');
}

/**
 * Build a backup in the requested format. Defaults to a redacted JSON export.
 * The requested table list is intersected with `BACKUP_TABLES` so callers can
 * never widen the scope to arbitrary tables.
 */
export async function exportDatabase(options: ExportOptions = {}): Promise<ExportResult> {
  const format: BackupFormat = options.format ?? 'json';
  const migrationIds = (await getMigrationStatus()).applied;
  const stamp = timestamp();

  if (format === 'sqlite') {
    const bytes = new Uint8Array(await rqlite.backup());
    return {
      format,
      contentType: 'application/octet-stream',
      filename: `bosun-backup-${stamp}.sqlite`,
      body: bytes,
    };
  }

  if (format === 'sql') {
    const dump = await buildSqlDump();
    return {
      format,
      contentType: 'text/plain; charset=utf-8',
      filename: `bosun-backup-${stamp}.sql`,
      body: dump,
    };
  }

  const includeSecrets = options.includeSecrets ?? false;
  let tables = options.tables && options.tables.length ? options.tables : [...BACKUP_TABLES];
  tables = tables.filter(t => BACKUP_TABLES.includes(t));
  if (options.excludeLarge) {
    tables = tables.filter(t => !LARGE_TABLES.includes(t));
  }

  const document: BackupDocument = {
    meta: buildMeta('json', migrationIds, tables, includeSecrets),
    tables: await collectJsonTables(tables, includeSecrets),
  };

  return {
    format,
    contentType: 'application/json',
    filename: `bosun-backup-${stamp}.json`,
    body: document,
  };
}

/** Sniff the format of an uploaded backup from its leading bytes. */
export function detectFormat(data: Uint8Array): BackupFormat {
  // SQLite files begin with the 16-byte magic string "SQLite format 3\0".
  const magic = Buffer.from(data.subarray(0, 16)).toString('binary');
  if (magic.startsWith('SQLite format 3')) return 'sqlite';

  const head = Buffer.from(data.subarray(0, 512)).toString('utf8').trimStart();
  if (head.startsWith('{')) return 'json';
  return 'sql';
}

/** What a SQL dump scan found. */
export interface SqlDumpScan {
  /** First keyword of the first statement, upper case; empty when the text holds no statement. */
  first: string;
  /** First keyword of the last statement, upper case. */
  last: string;
  /** What the text ends inside, when it was cut off in the middle of a token. */
  open: 'string' | 'name' | 'comment' | null;
}

/** Character codes the scanner compares against (SWC cannot inline a `const enum`). */
const CH = {
  tab: 9,
  newline: 10,
  formFeed: 12,
  carriageReturn: 13,
  space: 32,
  doubleQuote: 34,
  singleQuote: 39,
  star: 42,
  minus: 45,
  slash: 47,
  semicolon: 59,
  openBracket: 91,
  closeBracket: 93,
  backtick: 96,
} as const;

const isSpace = (ch: number) =>
  ch === CH.space || ch === CH.tab || ch === CH.newline || ch === CH.carriageReturn || ch === CH.formFeed;
const isWordChar = (ch: number) =>
  (ch >= 65 && ch <= 90) || (ch >= 97 && ch <= 122) || (ch >= 48 && ch <= 57) || ch === 95;

/**
 * Read a SQL dump without building it up again: a dump can be hundreds of megabytes, so this walks the text by index
 * and keeps only what the caller needs - the first keyword, the last keyword, and whether the text ends inside a
 * string, a quoted name or a `/*` block comment (a file cut off there swallows whatever is appended to it).
 *
 * It follows what SQLite itself treats as special: `'...'` strings and `"..."`, `` `...` ``, `[...]` names (a doubled
 * quote stays inside), `--` line comments and `/*` block comments. A BEGIN or COMMIT inside a comment or a value is
 * just text.
 */
export function scanSqlDump(text: string): SqlDumpScan {
  const length = text.length;
  let quote = 0; // the closing character of the string or name being read, 0 outside one
  let inComment = false;
  let first = '';
  let last = '';
  let word = ''; // keyword of the statement being read
  let i = 0;
  while (i < length) {
    const ch = text.charCodeAt(i);
    if (quote) {
      if (ch === quote) {
        if (quote !== CH.closeBracket && text.charCodeAt(i + 1) === quote) i += 2;
        else { quote = 0; i++; }
        continue;
      }
      i++;
      continue;
    }
    if (inComment) {
      if (ch === CH.star && text.charCodeAt(i + 1) === CH.slash) { inComment = false; i += 2; }
      else i++;
      continue;
    }
    if (ch === CH.singleQuote) { quote = CH.singleQuote; i++; continue; }
    if (ch === CH.doubleQuote) { quote = CH.doubleQuote; i++; continue; }
    if (ch === CH.backtick) { quote = CH.backtick; i++; continue; }
    if (ch === CH.openBracket) { quote = CH.closeBracket; i++; continue; }
    if (ch === CH.minus && text.charCodeAt(i + 1) === CH.minus) {
      while (i < length && text.charCodeAt(i) !== CH.newline) i++;
      continue;
    }
    if (ch === CH.slash && text.charCodeAt(i + 1) === CH.star) { inComment = true; i += 2; continue; }
    if (ch === CH.semicolon) {
      if (word) { if (!first) first = word; last = word; word = ''; }
      i++;
      continue;
    }
    if (isSpace(ch)) { i++; continue; }
    if (!word) {
      if (!isWordChar(ch)) { i++; continue; }
      let end = i + 1;
      while (end < length && isWordChar(text.charCodeAt(end))) end++;
      word = text.slice(i, end).toUpperCase();
      i = end;
      continue;
    }
    i++;
  }
  if (word) { if (!first) first = word; last = word; }
  return {
    first,
    last,
    open: quote === CH.singleQuote ? 'string' : quote ? 'name' : inComment ? 'comment' : null,
  };
}

/**
 * Check an uploaded SQL dump before it is sent to rqlite, and make it atomic.
 *
 * rqlite's /db/load runs the text as it is. A dump that opens `BEGIN TRANSACTION;` must also commit: a file cut off
 * after the BEGIN (a truncated download or upload) loads with HTTP 200 and no error, and leaves the node inside an open
 * transaction - every later transactional write then fails with "cannot start a transaction within a transaction".
 * Such a file is refused here, before anything is sent. The same goes for a file cut off inside a string, a quoted
 * name or a `/*` block comment: whatever is appended to it (a wrapping COMMIT, say) would become part of it.
 *
 * A dump that does not open a transaction (every dump made before the SQL export started writing one) is wrapped in
 * one, so a statement that fails halfway leaves the database as it was. Nothing can prove such a file is complete, so
 * the result carries a warning saying so.
 */
export function prepareSqlDump(text: string, warnings: string[]): string {
  const scan = scanSqlDump(text);
  if (scan.open) {
    const inside = scan.open === 'string'
      ? "a quoted string ('...' never closed)"
      : scan.open === 'name' ? 'a quoted name (the closing quote is missing)' : 'a /* comment (no */ to close it)';
    throw new Error(`This backup file is incomplete: it ends inside ${inside}, so it was probably cut off. The database was not changed.`);
  }
  if (!scan.first) {
    throw new Error('This backup file is empty: it holds no SQL statements. The database was not changed.');
  }
  if (scan.first === 'BEGIN') {
    if (scan.last !== 'COMMIT' && scan.last !== 'END') {
      throw new Error('This backup file is incomplete: it starts a transaction (BEGIN) but never commits it (no COMMIT or END at the end), so it was probably cut off. The database was not changed.');
    }
    return text;
  }
  warnings.push('This SQL dump does not open a transaction of its own (it was made by an older build), so it was restored inside one: a statement that fails leaves the database as it was, but a copy that was cut off cannot be recognised up front.');
  return `BEGIN TRANSACTION;\n${text}\nCOMMIT;`;
}

function errorMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

/**
 * A hot backup of the database as it is now, kept in memory for a rollback and never logged. A restore cannot be
 * undone by rqlite (the load replaces the database, and the migrations after it can still fail), so no restore starts
 * without one.
 */
async function takeSnapshot(): Promise<Uint8Array> {
  let snapshot: Uint8Array;
  try {
    snapshot = new Uint8Array(await rqlite.backup());
  } catch (err) {
    throw new Error(`Refusing to restore: the database could not be backed up first, so a failed restore could not be undone (${errorMessage(err)})`);
  }
  if (!snapshot.length) {
    throw new Error('Refusing to restore: rqlite returned an empty backup, so a failed restore could not be undone');
  }
  return snapshot;
}

/** Put the pre-restore snapshot back after a failed restore, and describe what happened. */
async function putBack(snapshot: Uint8Array, cause: unknown): Promise<Error> {
  const reason = errorMessage(cause);
  try {
    await rqlite.load(snapshot, 'application/octet-stream');
  } catch (err) {
    invalidateCaches();
    return new Error(`The restore failed (${reason}) and the database could not be put back (${errorMessage(err)}), so it may be half-restored: load a backup or an earlier image before using it.`);
  }
  invalidateCaches();
  return new Error(`The restore failed: ${reason}. The database was put back as it was before the restore.`);
}

function parseJsonBackup(data: Uint8Array): BackupDocument {
  const doc = JSON.parse(Buffer.from(data).toString('utf8')) as BackupDocument;
  if (!doc?.meta || !doc?.tables) {
    throw new Error('Invalid backup file: missing meta or tables');
  }
  if (doc.meta.formatVersion > BACKUP_FORMAT_VERSION) {
    throw new Error(
      `Backup format version ${doc.meta.formatVersion} is newer than supported (${BACKUP_FORMAT_VERSION})`,
    );
  }
  if (!EXPECTED_MIGRATIONS.includes(doc.meta.schemaVersion)) {
    throw new Error(`Backup schema version ${doc.meta.schemaVersion} is not recognised by this build`);
  }
  return doc;
}

/**
 * Restore a backup previously produced by {@link exportDatabase}.
 *
 * `sqlite`/`sql` are handed to rqlite's `/db/load`, which replaces the entire
 * database - the caller is responsible for confirming that with the user.
 * `json` is merged row-by-row and only touches tables present in the document.
 *
 * Every format is protected the same way: the database is backed up first, and a
 * failure anywhere after that (the load, the migrations, the third table of a
 * JSON replace) loads that snapshot back, so a restore either happens or leaves
 * the database as it was.
 */
export async function importDatabase(
  data: Uint8Array,
  options: ImportOptions = {},
): Promise<ImportResult> {
  const format = detectFormat(data);
  const warnings: string[] = [];

  // Everything that can be checked without writing is checked before the snapshot, so a refused file touches nothing.
  let sqlText: string | null = null;
  let doc: BackupDocument | null = null;
  if (format === 'sqlite' || format === 'sql') {
    if (!options.replace) throw new Error(`A ${format} backup replaces the whole database: confirm with replace=true`);
    if (format === 'sql') sqlText = prepareSqlDump(Buffer.from(data).toString('utf8'), warnings);
  } else {
    doc = parseJsonBackup(data);
  }

  const snapshot = await takeSnapshot();
  try {
    if (format === 'sqlite' || format === 'sql') {
      if (format === 'sqlite') await rqlite.load(data, 'application/octet-stream');
      else await rqlite.load(sqlText!, 'text/plain');
      await runMigrations();
      invalidateCaches();
      return { format, schemaVersion: null, counts: {}, warnings };
    }
    const counts = await importJsonTables(doc!, options, warnings);
    invalidateCaches();
    return { format, schemaVersion: doc!.meta.schemaVersion, counts, warnings };
  } catch (err) {
    throw await putBack(snapshot, err);
  }
}

/**
 * The row-by-row part of a JSON import. Each table is one transaction; the caller puts the whole database back if any
 * of them fails, so a replace never leaves the first tables restored and the rest not.
 */
async function importJsonTables(
  doc: BackupDocument,
  options: ImportOptions,
  warnings: string[],
): Promise<Record<string, number>> {
  const counts: Record<string, number> = {};
  const replace = options.replace ?? false;
  const oldGrid = Number(doc.meta.schemaVersion) < 31;
  for (const table of BACKUP_TABLES) {
    const rows = doc.tables[table];
    if (!rows) continue;
    if (rows.length === 0) {
      // A table the backup holds EMPTY must be emptied by a replace; skipping it left rows that did not exist at backup time
      // (a group, a schedule, a secret) in the restored database. A table the backup does not list at all stays untouched.
      if (replace) {
        try {
          await rqlite.executeBatch([{ sql: `DELETE FROM ${table}`, params: [] as unknown[] }], { transaction: true });
        } catch (err) {
          throw new Error(`Emptying ${table} failed: ${errorMessage(err)}`);
        }
        counts[table] = 0;
      }
      continue;
    }

    // A JSON export from before migration 31 stores the old grid units; convert its widget rows on the way in.
    const incomingRows = table === 'widgets' && oldGrid ? rows.map(row => scaleWidgetGridRow(row)) : rows;
    // Skip rows whose redacted secrets would overwrite real credentials with a placeholder.
    const usableRows = incomingRows.filter(row =>
      !SECRET_COLUMNS.some(col => row[col] === REDACTED_PLACEHOLDER),
    );
    if (usableRows.length < rows.length) {
      warnings.push(`${table}: skipped ${rows.length - usableRows.length} row(s) with redacted secrets`);
    }
    if (usableRows.length === 0) continue;

    // Column names come from the uploaded file: only this table's real columns are used (never put into SQL unchecked).
    const info = rowsToObjects(await rqlite.query(`PRAGMA table_info(${table})`));
    const known = new Set(info.map(c => String(c.name)));
    const pk = info.filter(c => Number(c.pk) > 0).sort((a, b) => Number(a.pk) - Number(b.pk)).map(c => String(c.name));
    const seen = Array.from(new Set(usableRows.flatMap(row => Object.keys(row))));
    const columns = seen.filter(c => known.has(c));
    const dropped = seen.filter(c => !known.has(c));
    if (dropped.length) warnings.push(`${table}: ignored unknown column(s) ${dropped.slice(0, 5).join(', ')}`);
    if (!columns.length || (pk.length && !pk.every(c => columns.includes(c)))) {
      warnings.push(`${table}: skipped (no usable columns)`);
      continue;
    }
    // Upsert by primary key. Unlike INSERT OR REPLACE, a clash on another unique column (a user name, a server name)
    // fails the table instead of silently deleting the existing row with a different id.
    const placeholders = columns.map(() => '?').join(', ');
    const updates = columns.filter(c => !pk.includes(c)).map(c => `${c} = excluded.${c}`).join(', ');
    const upsert = pk.length
      ? `INSERT INTO ${table} (${columns.join(', ')}) VALUES (${placeholders}) ON CONFLICT(${pk.join(',')}) DO ${updates ? `UPDATE SET ${updates}` : 'NOTHING'}`
      : `INSERT INTO ${table} (${columns.join(', ')}) VALUES (${placeholders})`;
    const statements = [
      ...(replace ? [{ sql: `DELETE FROM ${table}`, params: [] as unknown[] }] : []),
      ...usableRows.map(row => ({ sql: upsert, params: columns.map(c => row[c] ?? null) })),
    ];
    // One transaction per table: it is restored completely or not at all.
    try {
      await rqlite.executeBatch(statements, { transaction: true });
    } catch (err) {
      throw new Error(`Restoring ${table} failed: ${errorMessage(err)}`);
    }
    counts[table] = usableRows.length;
  }
  return counts;
}

/** Users, API keys and permissions were possibly rewritten: drop the cached copies in this process.
 * (Other nodes pick the changes up when their short-lived caches expire.) */
function invalidateCaches(): void {
  invalidateUserStatus();
  invalidateApiKeyCache();
  invalidatePermissionCache();
}
