/**
 * Database side of widget packages: install, upgrade, remove and list. Everything that changes
 * several tables runs in one rqlite transaction (the schema does not rely on foreign keys).
 *
 *  - widget_packages      one row per installed package (manifest + extra files)
 *  - custom_widgets       its widget types (package_id set); `enabled` is the admin's choice and survives upgrades
 *  - permission_definitions  the permissions it introduces (source `package:<id>`)
 */
import { rqlite, rowsToObjects } from '@/lib/db/rqlite-client';
import { invalidatePermissionCache } from '@/lib/permissions/store';
import { invalidateRuntimeCache } from '@/lib/widgets/runtime/execute';
import { compareVersions, validateManifest, validateScriptFiles, manifestToJson, type PackageManifest, type PackageFiles } from '@/lib/widgets/package-manifest';
import { apiLevelProblem } from '@/lib/widgets/api-level';
import { reservedPackageNames } from '@/lib/widgets/system-packages';
import { contentHashOf } from '@/lib/widgets/materialize';
import { materializeNow } from '@/lib/widgets/materialize-db';
import { markBundledRemoved, unmarkBundledRemoved, isBundledId } from '@/lib/widgets/bundled';
import { packageSecretRows } from '@/lib/widgets/package-secrets';
import { historyStatements } from '@/lib/widgets/package-history';
import { cancelJob } from '@/lib/widgets/jobs/runtime';
import { finishJob, getJob } from '@/lib/widgets/jobs/store';
import { minSizeStatements, parseMinSize, parseStoredMinSizes, type MinSizeRow } from '@/lib/widgets/instance-min-size';
import { minSizeColumn, toGridSizes } from '@/lib/widgets/min-sizes';
import { looksInGridUnits } from '@/lib/widgets/runtime/looks';
import { BUILTIN_REPO, packageRepository } from '@/lib/widgets/package-repository';
import { SUPPORT_COLUMNS, supportColumnValues } from '@/lib/widgets/runtime/legacy-keys';
import { markCatalogChanged } from '@/lib/mcp/list-changed';

export class PackageError extends Error {
  status: number;
  code: string;
  constructor(message: string, status = 400, code = 'PACKAGE_ERROR') {
    super(message);
    this.status = status;
    this.code = code;
  }
}

export interface InstalledPackage {
  id: string;
  name: string;
  version: string;
  description: string;
  author: string;
  source: 'github' | 'upload' | 'bundled';
  sourceRef: string | null;
  /** The GitHub repository a github package came from (owner/name), null for a zip or a bundled package. */
  sourceRepo?: string | null;
  installedAt: string;
  updatedAt: string;
  widgetTypes: string[];
  permissions: string[];
  manifest: PackageManifest;
}

/** Manifests stored by earlier versions carry both `min_size` and `min_sizes`, which validation refuses; `min_size` was derived. */
function dropDerivedMinSize(raw: unknown): unknown {
  const widgets = (raw as { widgets?: unknown } | null)?.widgets;
  if (Array.isArray(widgets)) {
    for (const w of widgets) if (w && typeof w === 'object' && 'min_sizes' in w) delete (w as Record<string, unknown>).min_size;
  }
  return raw;
}

function toInstalled(row: Record<string, unknown>): InstalledPackage | null {
  let raw: unknown;
  try { raw = JSON.parse(String(row.manifest)); } catch { return null; }
  const { types, ids } = reservedPackageNames();
  // Stored manifests were validated on the way in; re-parsing keeps the shape typed.
  const v = validateManifest(dropDerivedMinSize(raw), { reservedTypes: types, reservedIds: ids });
  if (!v.ok) return null;
  return {
    id: String(row.id), name: String(row.name), version: String(row.version), description: String(row.description ?? ''),
    author: String(row.author ?? ''), source: row.source === 'github' ? 'github' : row.source === 'bundled' ? 'bundled' : 'upload', sourceRef: row.source_ref ? String(row.source_ref) : null,
    sourceRepo: row.source_repo ? String(row.source_repo) : null,
    installedAt: String(row.installed_at), updatedAt: String(row.updated_at),
    widgetTypes: v.value.widgets.map(w => w.type), permissions: v.value.permissions.map(p => p.id), manifest: v.value,
  };
}

export async function listInstalledPackages(): Promise<InstalledPackage[]> {
  const r = await rqlite.query('SELECT * FROM widget_packages ORDER BY name');
  return rowsToObjects(r).map(toInstalled).filter((p): p is InstalledPackage => p !== null);
}

export async function getInstalledPackage(id: string): Promise<{ pkg: InstalledPackage; files: PackageFiles } | null> {
  const r = await rqlite.query('SELECT * FROM widget_packages WHERE id = ?', [id]);
  const row = rowsToObjects(r)[0];
  if (!row) return null;
  const pkg = toInstalled(row);
  if (!pkg) return null;
  let files: PackageFiles = {};
  try { files = JSON.parse(String(row.files || '{}')); } catch { files = {}; }
  return { pkg, files };
}

const placeholders = (n: number) => Array.from({ length: n }, () => '?').join(',');

async function instanceCount(types: string[]): Promise<number> {
  if (!types.length) return 0;
  const r = await rqlite.query(`SELECT COUNT(*) FROM widgets WHERE widget_type IN (${placeholders(types.length)})`, types);
  return Number(r.values?.[0]?.[0] ?? 0);
}

export interface InstallOptions {
  manifest: PackageManifest;
  files: PackageFiles;
  source: 'github' | 'upload' | 'bundled';
  sourceRef?: string | null;
  /** The GitHub repository (owner/name) a github package came from. */
  sourceRepo?: string | null;
  userId?: string | null;
  /** Allow replacing an installed package with an older or equal version (re-import). Off by default. */
  allowSameOrOlder?: boolean;
}

export interface InstallResult {
  id: string;
  version: string;
  previousVersion: string | null;
  widgetTypes: string[];
  permissions: string[];
  /** The installed package came from somewhere else (another source or author), so the secrets stored for it were deleted. */
  secretsCleared: boolean;
}

/**
 * Where a package comes from, for deciding whether a replacement may inherit the secrets stored for the installed one:
 * one GitHub repository (or the bundled copy of the built-in repository) or a zip upload, plus the author the manifest
 * names. A package with the same id from somewhere else is a different package and starts without secrets.
 */
export function sameOrigin(
  installed: { source: string; author: string; sourceRepo?: string | null },
  next: { source: string; author: string; sourceRepo?: string | null },
): boolean {
  if (installed.source === 'upload' || next.source === 'upload') return installed.source === next.source && installed.author.trim() === next.author.trim();
  const installedRepo = packageRepository(installed);
  return installedRepo !== null && installedRepo === packageRepository(next) && installed.author.trim() === next.author.trim();
}

/** Is this install replacing an installed package that came from a different repository? */
export function isDifferentRepository(
  installed: { source: string; sourceRepo?: string | null } | null | undefined,
  nextRepo: string | null | undefined,
): boolean {
  const installedRepo = installed ? packageRepository(installed) : null;
  return !!installedRepo && !!nextRepo && installedRepo !== nextRepo;
}

/** The SQL condition (and its parameters) that matches exactly the stored secrets of a package (no LIKE: "_" is a wildcard there). */
const secretRowsOf = packageSecretRows;

async function hasStoredSecrets(id: string): Promise<boolean> {
  const { where, params } = secretRowsOf(id);
  const r = await rqlite.query(`SELECT COUNT(*) FROM app_config WHERE ${where}`, params);
  return Number(r.values?.[0]?.[0] ?? 0) > 0;
}

/** Would installing `next` over the installed package with the same id delete the secrets stored for it? */
export async function secretsWouldBeCleared(next: { id: string; source: string; author: string; sourceRepo?: string | null }): Promise<boolean> {
  const existing = await getInstalledPackage(next.id);
  if (!existing || sameOrigin(existing.pkg, next)) return false;
  return hasStoredSecrets(next.id);
}

/**
 * Every snapshot section a widget type's data lives in: `pkg:<type>` (shared data), `pkg:<type>:state` (its state probe)
 * and `pkg:<type>#<widget id>` (data of one widget). Exact comparisons only: a type may contain "_", a LIKE wildcard.
 */
export function sectionRowsOf(types: string[]): { where: string; params: unknown[] } {
  const parts: string[] = [];
  const params: unknown[] = [];
  for (const t of types) {
    const perWidget = `pkg:${t}#`;
    parts.push('section = ?', 'section = ?', 'substr(section, 1, ?) = ?');
    params.push(`pkg:${t}`, `pkg:${t}:state`, perWidget.length, perWidget);
  }
  return { where: parts.length ? `(${parts.join(' OR ')})` : '0', params };
}

/** Install a validated package, or upgrade the installed one. */
export async function installPackage(opts: InstallOptions): Promise<InstallResult> {
  const { manifest, files } = opts;
  const apiProblem = apiLevelProblem(manifest.requires);
  if (apiProblem) throw new PackageError(apiProblem, 422, 'NEWER_BOSUN_REQUIRED');
  const scriptCheck = validateScriptFiles(manifest, files);
  if (!scriptCheck.ok) throw new PackageError(scriptCheck.error, 400, 'MISSING_SCRIPT');
  const { ids, types } = reservedPackageNames();
  if (ids.includes(manifest.id) || manifest.widgets.some(w => types.includes(w.type))) {
    throw new PackageError('That package would replace a system widget, which is not allowed', 409, 'SYSTEM_PACKAGE');
  }
  const existing = await getInstalledPackage(manifest.id);
  const previousVersion = existing?.pkg.version ?? null;
  // A package with the same id from another source or author must not inherit the secrets an admin set for the installed one.
  const secretsCleared = !!existing && !sameOrigin(existing.pkg, { source: opts.source, author: manifest.author, sourceRepo: opts.sourceRepo })
    && (await hasStoredSecrets(manifest.id));
  if (existing && !opts.allowSameOrOlder && compareVersions(manifest.version, existing.pkg.version) <= 0) {
    throw new PackageError(`Version ${existing.pkg.version} is already installed (this is ${manifest.version})`, 409, 'NOT_NEWER');
  }

  // Widget types may not collide with ones the admin created by hand or with another package.
  const newTypes = manifest.widgets.map(w => w.type);
  const clash = await rqlite.query(
    `SELECT type, package_id, builtin FROM custom_widgets WHERE type IN (${placeholders(newTypes.length)})`, newTypes);
  for (const row of rowsToObjects(clash)) {
    // A package takes over the seeded row of the widget it replaces (an old built-in that no package provides).
    if (!row.package_id && Number(row.builtin) === 1) continue;
    if (row.package_id !== manifest.id) throw new PackageError(`Widget type "${row.type}" already exists`, 409, 'TYPE_EXISTS');
  }
  // Permissions may not collide with another package's.
  if (manifest.permissions.length) {
    const pc = await rqlite.query(
      `SELECT id, source FROM permission_definitions WHERE id IN (${placeholders(manifest.permissions.length)})`, manifest.permissions.map(p => p.id));
    for (const row of rowsToObjects(pc)) {
      if (row.source !== `package:${manifest.id}`) throw new PackageError(`Permission "${row.id}" already exists`, 409, 'PERMISSION_EXISTS');
    }
  }

  // An upgrade that drops a widget type is refused while that type is on a dashboard.
  const dropped = existing ? existing.pkg.widgetTypes.filter(t => !newTypes.includes(t)) : [];
  if (dropped.length && (await instanceCount(dropped)) > 0) {
    throw new PackageError(`This version no longer provides ${dropped.join(', ')}, which is used on a dashboard. Remove those widgets first.`, 409, 'TYPE_IN_USE');
  }

  const source = `package:${manifest.id}`;
  const stmts: { sql: string; params?: unknown[] }[] = [];
  // Keep the version this install replaces (manifest and files), so a Bosun rollback can put it back. The same
  // transaction prunes the older copies, so a failed install leaves no history behind.
  if (existing) stmts.push(...historyStatements(existing.pkg, existing.files));
  // What every node compares with the copy on its disk (see materialize.ts).
  const manifestJson = JSON.stringify(manifestToJson(manifest));
  const contentHash = contentHashOf(manifestJson, files);
  stmts.push({
    sql: `INSERT INTO widget_packages (id, name, version, description, author, source, source_ref, source_repo, manifest, files, installed_by, content_hash)
          VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
          ON CONFLICT(id) DO UPDATE SET name = excluded.name, version = excluded.version, description = excluded.description,
            author = excluded.author, source = excluded.source, source_ref = excluded.source_ref, source_repo = excluded.source_repo,
            manifest = excluded.manifest, files = excluded.files, content_hash = excluded.content_hash, updated_at = CURRENT_TIMESTAMP`,
    params: [manifest.id, manifest.name, manifest.version, manifest.description, manifest.author, opts.source, opts.sourceRef ?? null,
      opts.sourceRepo ?? null, manifestJson, JSON.stringify(files), opts.userId ?? null, contentHash],
  });
  // The two built-in supports columns are still written exactly as before; a package's other platform ids live in the
  // stored manifest (manifestToJson writes `supports` there) and the loader reads them from it.
  const supportColumns = SUPPORT_COLUMNS.join(', ');
  const supportPlaceholders = SUPPORT_COLUMNS.map(() => '?').join(', ');
  const supportUpdates = SUPPORT_COLUMNS.map(column => `${column} = excluded.${column}`).join(', ');
  for (const w of manifest.widgets) {
    const c = w.columns;
    stmts.push({
      sql: `INSERT INTO custom_widgets (id, type, display_name, description, icon, category, default_size, min_size, min_sizes, max_size, phone_height, refresh_interval,
              ${supportColumns}, config_schema, enabled, builtin, package_id, spec)
            VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ${supportPlaceholders}, ?, 1, 0, ?, ?)
            ON CONFLICT(type) DO UPDATE SET display_name = excluded.display_name, description = excluded.description, icon = excluded.icon,
              category = excluded.category, default_size = excluded.default_size, min_size = excluded.min_size, min_sizes = excluded.min_sizes,
              max_size = excluded.max_size, phone_height = excluded.phone_height,
              refresh_interval = excluded.refresh_interval, ${supportUpdates}, config_schema = excluded.config_schema,
              package_id = excluded.package_id, builtin = 0, spec = excluded.spec, updated_at = CURRENT_TIMESTAMP`,
      params: [`pkg-${manifest.id}-${w.type}`, w.type, c.display_name, c.description ?? '', c.icon ?? 'puzzle', c.category ?? 'custom',
        c.default_size ?? '{"w":8,"h":6}', c.min_size ?? JSON.stringify(minSizeColumn(parseStoredMinSizes(c.min_sizes) ?? [])), c.min_sizes ?? null,
        c.max_size ?? null, c.phone_height ?? null, c.refresh_interval ?? 30,
        ...supportColumnValues(w.supports), c.config_schema ?? '[]', manifest.id, w.spec ? JSON.stringify(w.spec) : null],
    });
  }
  for (const t of dropped) stmts.push({ sql: 'DELETE FROM custom_widgets WHERE type = ? AND package_id = ?', params: [t, manifest.id] });
  if (dropped.length) {
    const sec = sectionRowsOf(dropped);
    stmts.push({ sql: `DELETE FROM host_snapshots WHERE ${sec.where}`, params: sec.params });
  }
  if (secretsCleared) {
    const sr = secretRowsOf(manifest.id);
    stmts.push({ sql: `DELETE FROM app_config WHERE ${sr.where}`, params: sr.params });
  }

  // The statistics this version tracks (and how long their history lives); the poller reads these.
  stmts.push({ sql: 'DELETE FROM metric_definitions WHERE package_id = ?', params: [manifest.id] });
  for (const w of manifest.widgets) {
    for (const m of w.spec?.metrics ?? []) {
      stmts.push({
        sql: 'INSERT INTO metric_definitions (package_id, widget_type, pattern, label, unit, raw_hours, rollup_5m_days, rollup_1h_days) VALUES (?, ?, ?, ?, ?, ?, ?, ?)',
        params: [manifest.id, w.type, m.name, m.label ?? null, m.unit ?? null, m.rawHours ?? null, m.rollup5mDays ?? null, m.rollup1hDays ?? null],
      });
    }
  }

  // Permissions: drop the ones this version no longer declares (and any grants of them), upsert the rest.
  const permIds = manifest.permissions.map(p => p.id);
  stmts.push({
    sql: `DELETE FROM permission_grants WHERE permission IN (SELECT id FROM permission_definitions WHERE source = ?${permIds.length ? ` AND id NOT IN (${placeholders(permIds.length)})` : ''})`,
    params: [source, ...permIds],
  });
  stmts.push({
    sql: `DELETE FROM permission_definitions WHERE source = ?${permIds.length ? ` AND id NOT IN (${placeholders(permIds.length)})` : ''}`,
    params: [source, ...permIds],
  });
  for (const p of manifest.permissions) {
    stmts.push({
      sql: `INSERT INTO permission_definitions (id, source, label, description, group_name, default_level, risk, scope, implies)
            VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
            ON CONFLICT(id) DO UPDATE SET label = excluded.label, description = excluded.description, group_name = excluded.group_name,
              default_level = excluded.default_level, risk = excluded.risk, scope = excluded.scope, implies = excluded.implies`,
      params: [p.id, source, p.label, p.description, p.group, p.defaultLevel, p.risk, p.scope, JSON.stringify(p.implies)],
    });
  }

  // A new version can lower a widget's smallest size. Lower the floor stored on the instances already on dashboards
  // too, so they can be made smaller without being removed and added again. An instance whose look asks for a larger
  // floor keeps it.
  const declaredMin = new Map(manifest.widgets.map(w => [w.type, toGridSizes(parseStoredMinSizes(w.columns.min_sizes) ?? [parseMinSize(w.columns.min_size)])]));
  const looksByType = new Map(manifest.widgets.map(w => [w.type, looksInGridUnits(w.spec?.looks)]));
  const instances = await rqlite.query(
    `SELECT id, widget_type, grid_min_w, grid_min_h, grid_min_sizes, config FROM widgets WHERE widget_type IN (${placeholders(newTypes.length)})`,
    newTypes,
  );
  stmts.push(...minSizeStatements(rowsToObjects(instances) as unknown as MinSizeRow[], declaredMin, looksByType));

  await rqlite.executeBatch(stmts as { sql: string; params?: never[] }[], { transaction: true });
  await unmarkBundledRemoved(manifest.id).catch(() => {});
  // Write the package's files on this node now; the other nodes pick the change up from the database.
  await materializeNow(manifest.id).catch(err => console.warn(`[widgets] could not write the files of ${manifest.id}: ${err instanceof Error ? err.message : err}`));
  invalidatePermissionCache();
  invalidateRuntimeCache();
  // The notification bell: "upgraded" (and the package's "update available" notices are closed).
  const { announceInstalled } = await import('@/lib/widgets/update-check');
  await announceInstalled({ id: manifest.id, name: manifest.name, version: manifest.version, previousVersion, source: opts.source, userId: opts.userId })
    .catch(() => {});
  markCatalogChanged();
  return { id: manifest.id, version: manifest.version, previousVersion, widgetTypes: newTypes, permissions: permIds, secretsCleared };
}

export async function removePackage(id: string, removeWidgets: boolean): Promise<{ removedWidgets: number }> {
  const found = await getInstalledPackage(id);
  if (!found) throw new PackageError('Package not found', 404, 'NOT_FOUND');
  const inUse = await instanceCount(found.pkg.widgetTypes);
  if (inUse > 0 && !removeWidgets) {
    throw new PackageError(`${inUse} widget${inUse === 1 ? ' is' : 's are'} using this package. Remove them first, or remove the package together with its widgets.`, 409, 'IN_USE');
  }
  // Jobs of the package that are still running are stopped (on this node at once, elsewhere at their next heartbeat).
  await stopRunningJobs(id);
  const stmts: { sql: string; params?: unknown[] }[] = [];
  const types = found.pkg.widgetTypes;
  if (types.length) stmts.push({ sql: `DELETE FROM widgets WHERE widget_type IN (${placeholders(types.length)})`, params: types });
  // Data the poller collected for these widgets goes with them.
  if (types.length) {
    const sec = sectionRowsOf(types);
    stmts.push({ sql: `DELETE FROM host_snapshots WHERE ${sec.where}`, params: sec.params });
  }
  stmts.push({ sql: 'DELETE FROM permission_grants WHERE permission IN (SELECT id FROM permission_definitions WHERE source = ?)', params: [`package:${id}`] });
  stmts.push({ sql: 'DELETE FROM permission_definitions WHERE source = ?', params: [`package:${id}`] });
  stmts.push({ sql: 'DELETE FROM custom_widgets WHERE package_id = ?', params: [id] });
  stmts.push({ sql: 'DELETE FROM metric_definitions WHERE package_id = ?', params: [id] });
  const sr = secretRowsOf(id);
  stmts.push({ sql: `DELETE FROM app_config WHERE ${sr.where}`, params: sr.params });   // the package's secrets go with it
  stmts.push({ sql: 'DELETE FROM widget_packages WHERE id = ?', params: [id] });
  await rqlite.executeBatch(stmts as { sql: string; params?: never[] }[], { transaction: true });
  await materializeNow(id).catch(() => undefined);   // the row is gone, so this removes the files of this node
  // A bundled package that is removed stays removed (it is not installed again at the next start).
  if (found.pkg.source === 'bundled' || isBundledId(id)) await markBundledRemoved(id).catch(() => {});
  invalidatePermissionCache();
  invalidateRuntimeCache();
  markCatalogChanged();
  return { removedWidgets: inUse };
}

/** Cancel the running jobs of a package and mark them cancelled, so none keeps running (or reporting) for a package that is gone. */
async function stopRunningJobs(packageId: string): Promise<void> {
  let ids: string[] = [];
  try {
    const r = await rqlite.query("SELECT id FROM package_jobs WHERE package_id = ? AND status = 'running'", [packageId]);
    ids = rowsToObjects(r).map(row => String(row.id));
  } catch { return; }
  for (const jobId of ids) {
    await cancelJob(jobId).catch(() => false);
    const j = await getJob(jobId).catch(() => null);
    await finishJob(jobId, 'cancelled', { steps: j?.steps ?? [], percent: j?.percent ?? null, message: 'Cancelled: the package was removed' }).catch(() => undefined);
  }
}
