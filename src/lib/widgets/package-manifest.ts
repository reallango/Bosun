/**
 * Widget package manifests (`manifest.json`): validation and version handling.
 *
 * A package is a folder (GitHub `widgets/<id>/`) or a zip with a `manifest.json` at its root and
 * optional text files next to it. Installing one registers its widget types and the permissions
 * they introduce. Pure (no I/O) so it can be tested and used from routes and the browser.
 */
import { sanitizeCustomWidget, type CustomWidgetColumns } from '@/lib/widgets/custom-widget-input';
import { CATALOG } from '@/lib/permissions/catalog';
import { validateWidgetSpec, type WidgetSpec } from '@/lib/widgets/runtime/spec';
import { lookSizesProblem, readLookSize } from '@/lib/widgets/runtime/looks';
import { lookupHosts } from '@/lib/widgets/runtime/spec-v2';
import type { WidgetApiRequires } from '@/lib/widgets/api-level';
import { validateCredentialKinds, type CredentialKindDef } from '@/lib/widgets/credentials-schema';
import { isPlatformId } from '@/lib/widgets/runtime/platform-ids';
import {
  LEGACY_PLATFORM_IDS, SUPPORT_COLUMNS, isSupportsEntry, rawSpecUsesLevel26Keys, supportsOfRawWidget, supportColumnValues, specForExport,
} from '@/lib/widgets/runtime/legacy-keys';

export const MANIFEST_SCHEMA = 1;
export const PACKAGE_ID_RE = /^[a-z][a-z0-9_]{1,39}$/;
export const WIDGET_TYPE_RE = /^[a-z][a-z0-9_]{0,63}$/;
export const VERSION_RE = /^\d{1,6}\.\d{1,6}\.\d{1,6}$/;

export const MAX_FILE_BYTES = 2 * 1024 * 1024;
export const MAX_FILES_BYTES = 8 * 1024 * 1024;
export const MAX_FILES = 100;
// Headroom for declarative packages that combine several features (the VM package is one).
export const MAX_SPEC_BYTES = 192 * 1024;
const FILE_NAME_RE = /^[A-Za-z0-9][A-Za-z0-9._-]*(\/[A-Za-z0-9][A-Za-z0-9._-]*)*$/;

export interface PackageWidget {
  type: string;
  /** Column values ready for `custom_widgets` (JSON serialised, booleans as 0/1). */
  columns: CustomWidgetColumns;
  /** The platform ids this widget runs on (`supports`, derived from the two old columns when it names none). */
  supports: string[];
  /** Declarative definition interpreted by the widget runtime; stored as given. */
  spec: WidgetSpec | null;
}

export interface PackagePermission {
  id: string;
  label: string;
  description: string;
  group: string;
  defaultLevel: 'viewer' | 'operator' | 'admin' | 'explicit';
  risk: 'low' | 'medium' | 'high';
  scope: 'server' | 'global';
  implies: string[];
}

export interface PackageManifest {
  schema: number;
  id: string;
  name: string;
  version: string;
  description: string;
  author: string;
  widgets: PackageWidget[];
  permissions: PackagePermission[];
  /** Host names the package's lookups may contact (shown in the install review; anything else is refused). */
  network: string[];
  /** Secrets an admin sets for the package (a token); only scripts that name them receive them. */
  secrets: PackageSecret[];
  /** Credential kinds: values per server or per repository, managed on a screen instead of Settings. */
  credentials: CredentialKindDef[];
  /** The widget API level this package needs (`requires.api`); absent means level 1. */
  requires?: WidgetApiRequires;
}

export interface PackageSecret { id: string; label: string; description: string; /** Only read by the credential migration; not shown in Settings. */ legacy?: boolean }

/** Text files shipped next to the manifest (relative path -> content). */
export type PackageFiles = Record<string, string>;

export type Validated<T> = { ok: true; value: T } | { ok: false; error: string };

const fail = (error: string): { ok: false; error: string } => ({ ok: false, error });

/** Negative when a < b, 0 when equal, positive when a > b. Both must be valid versions. */
export function compareVersions(a: string, b: string): number {
  const pa = a.split('.').map(Number);
  const pb = b.split('.').map(Number);
  for (let i = 0; i < 3; i++) {
    if (pa[i] !== pb[i]) return pa[i] - pb[i];
  }
  return 0;
}

function str(v: unknown, max: number): string | null {
  return typeof v === 'string' && v.trim().length > 0 && v.length <= max ? v.trim() : null;
}

/** The fields a listing can show before full validation, read best-effort from raw JSON. */
export interface ManifestPreview {
  id: string;
  name: string;
  version: string;
  description: string;
  author: string;
  requiresApi: number;
}

/**
 * Read the fields the package list needs without validating the rest of the manifest. A package that needs a newer
 * widget API may use keys this Bosun does not know, so its API level is checked before validation.
 */
export function previewManifest(raw: unknown): ManifestPreview {
  const m = raw && typeof raw === 'object' && !Array.isArray(raw) ? raw as Record<string, unknown> : {};
  const text = (v: unknown, max: number) => typeof v === 'string' && v.trim() ? v.trim().slice(0, max) : '';
  const req = m.requires && typeof m.requires === 'object' && !Array.isArray(m.requires)
    ? (m.requires as Record<string, unknown>).api
    : undefined;
  return {
    id: text(m.id, 40), name: text(m.name, 80), version: text(m.version, 40),
    description: text(m.description, 500), author: text(m.author, 120),
    requiresApi: typeof req === 'number' && Number.isInteger(req) && req >= 1 && req <= 1_000_000 ? req : 1,
  };
}

/** A safe, minimal manifest for a package that is listed but refused before validation. */
export function previewPackageManifest(raw: unknown, fallbackId: string): PackageManifest {
  const p = previewManifest(raw);
  return {
    schema: MANIFEST_SCHEMA,
    id: PACKAGE_ID_RE.test(p.id) ? p.id : fallbackId,
    name: p.name || fallbackId,
    version: VERSION_RE.test(p.version) ? p.version : '0.0.0',
    description: p.description,
    author: p.author,
    widgets: [],
    permissions: [],
    network: [],
    secrets: [],
    credentials: [],
    requires: { api: p.requiresApi },
  };
}

/**
 * Validate a parsed manifest. `reservedTypes` / `reservedIds` are the system widget types and
 * package ids a package must not take over.
 */
export function validateManifest(
  raw: unknown,
  opts: { reservedTypes?: readonly string[]; reservedIds?: readonly string[] } = {},
): Validated<PackageManifest> {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return fail('manifest.json must be a JSON object');
  const m = raw as Record<string, unknown>;
  if (m.schema !== MANIFEST_SCHEMA) return fail(`manifest "schema" must be ${MANIFEST_SCHEMA}`);

  const id = typeof m.id === 'string' ? m.id : '';
  if (!PACKAGE_ID_RE.test(id)) return fail('manifest "id" must be 2-40 characters: lowercase letters, digits and underscores, starting with a letter');
  if ((opts.reservedIds ?? []).includes(id)) return fail(`"${id}" is the id of a system package and cannot be used`);
  const name = str(m.name, 80);
  if (!name) return fail('manifest "name" is required (max 80 characters)');
  const version = typeof m.version === 'string' ? m.version : '';
  if (!VERSION_RE.test(version)) return fail('manifest "version" must look like 1.2.3');
  const description = m.description === undefined ? '' : (typeof m.description === 'string' && m.description.length <= 500 ? m.description : null);
  if (description === null) return fail('manifest "description" must be text (max 500 characters)');
  const author = m.author === undefined ? '' : (typeof m.author === 'string' && m.author.length <= 120 ? m.author : null);
  if (author === null) return fail('manifest "author" must be text (max 120 characters)');

  let requires: WidgetApiRequires | undefined;
  if (m.requires !== undefined) {
    if (!m.requires || typeof m.requires !== 'object' || Array.isArray(m.requires)) return fail('manifest "requires" must be an object like { "api": 3 }');
    const api = (m.requires as Record<string, unknown>).api;
    if (typeof api !== 'number' || !Number.isInteger(api) || api < 1 || api > 1_000_000) {
      return fail('manifest "requires.api" must be a whole number (the widget API level the package needs)');
    }
    requires = { api };
  }

  const permissions: PackagePermission[] = [];
  const ownPermissions = new Set<string>();
  if (m.permissions !== undefined) {
    if (!Array.isArray(m.permissions) || m.permissions.length > 30) return fail('"permissions" must be a list of at most 30 entries');
    const catalogIds = new Set(CATALOG.map(p => p.id));
    const own = new Set<string>();
    for (const p of m.permissions as Record<string, unknown>[]) {
      const pid = typeof p?.id === 'string' ? p.id : '';
      if (!new RegExp(`^${id}\\.[a-z][a-z0-9_.]{0,40}$`).test(pid)) return fail(`permission ids must start with "${id}." (got "${pid}")`);
      if (catalogIds.has(pid) || own.has(pid)) return fail(`permission "${pid}" is declared twice or already exists`);
      const label = str(p.label, 100);
      const desc = str(p.description, 400);
      const group = str(p.group, 60);
      if (!label || !desc || !group) return fail(`permission "${pid}" needs a label, description and group`);
      if (p.defaultLevel !== 'viewer' && p.defaultLevel !== 'operator' && p.defaultLevel !== 'admin' && p.defaultLevel !== 'explicit') {
        return fail(`permission "${pid}": defaultLevel must be "viewer" (everyone), "operator", "admin" or "explicit" (no level holds it)`);
      }
      if (p.risk !== 'low' && p.risk !== 'medium' && p.risk !== 'high') return fail(`permission "${pid}": risk must be low, medium or high`);
      if (p.scope !== 'server' && p.scope !== 'global') return fail(`permission "${pid}": scope must be "server" or "global"`);
      const implies = p.implies === undefined ? [] : p.implies;
      if (!Array.isArray(implies) || implies.some(i => typeof i !== 'string')) return fail(`permission "${pid}": implies must be a list of permission ids`);
      own.add(pid);
      ownPermissions.add(pid);
      permissions.push({ id: pid, label, description: desc, group, defaultLevel: p.defaultLevel, risk: p.risk, scope: p.scope, implies: implies as string[] });
    }
    if (permissions.some(p => p.defaultLevel === 'explicit') && (requires?.api ?? 1) < 31) {
      return fail(`permission "${permissions.find(p => p.defaultLevel === 'explicit')!.id}": "explicit" needs "requires.api" 31 or higher`);
    }
    // explicit is the strongest: a permission that implies it would hand it out without the explicit grant.
    const levelRank = { viewer: 0, operator: 1, admin: 2, explicit: 3 } as const;
    for (const p of permissions) {
      for (const i of p.implies) {
        // A package must not hand out a built-in permission through "implies": whoever holds the package's permission
        // (possibly every viewer) would gain it.
        if (catalogIds.has(i)) return fail(`permission "${p.id}" may not imply the built-in permission "${i}"`);
        if (!own.has(i)) return fail(`permission "${p.id}" implies unknown permission "${i}"`);
        // Nor may a lower-level permission of the package imply one of its own that a higher level is meant to hold.
        const target = permissions.find(x => x.id === i) as PackagePermission;
        if (levelRank[target.defaultLevel] > levelRank[p.defaultLevel]) {
          return fail(`permission "${p.id}" (default level ${p.defaultLevel}) may not imply "${i}", whose default level is ${target.defaultLevel}`);
        }
      }
    }
  }

  const secrets: PackageSecret[] = [];
  if (m.secrets !== undefined) {
    if (!Array.isArray(m.secrets) || m.secrets.length > 5) return fail('"secrets" must be a list of at most 5 entries');
    for (const s of m.secrets as Record<string, unknown>[]) {
      const sid = typeof s?.id === 'string' ? s.id : '';
      if (!/^[a-z][a-z0-9_]{0,29}$/.test(sid) || secrets.some(x => x.id === sid)) return fail(`secret ids are lowercase letters, digits and underscores, and unique (got "${sid}")`);
      const label = str(s.label, 80);
      const desc = s.description === undefined ? '' : str(s.description, 300);
      if (!label || desc === null) return fail(`secret "${sid}" needs a label (max 80 characters) and an optional description (max 300)`);
      secrets.push({ id: sid, label, description: desc ?? '', ...(s.legacy === true ? { legacy: true } : {}) });
    }
  }

  const credentials = validateCredentialKinds(m.credentials, ownPermissions, new Set(secrets.map(s => s.id)));
  if (!credentials.ok) return credentials;

  const network: string[] = [];
  if (m.network !== undefined) {
    if (!Array.isArray(m.network) || m.network.length > 8) return fail('"network" must list at most 8 host names');
    for (const h of m.network as unknown[]) {
      if (typeof h !== 'string' || !NETWORK_HOST_RE.test(h)) return fail(`network host "${String(h)}" must be a lowercase host name such as api.github.com`);
      if (!network.includes(h)) network.push(h);
    }
  }

  if (!Array.isArray(m.widgets) || m.widgets.length < 1 || m.widgets.length > 10) return fail('"widgets" must list 1-10 widget types');
  const widgets: PackageWidget[] = [];
  const types = new Set<string>();
  for (const w of m.widgets as Record<string, unknown>[]) {
    const type = typeof w?.type === 'string' ? w.type : '';
    if (!WIDGET_TYPE_RE.test(type)) return fail(`widget type "${type}" must be a lowercase identifier`);
    if ((opts.reservedTypes ?? []).includes(type)) return fail(`widget type "${type}" belongs to a system widget and cannot be used`);
    if (types.has(type)) return fail(`widget type "${type}" is listed twice`);
    types.add(type);
    const v = sanitizeCustomWidget(w, true);
    if ('error' in v) return fail(`widget "${type}": ${v.error}`);
    let supports: string[];
    if (w.supports !== undefined) {
      if (!Array.isArray(w.supports) || w.supports.length < 1 || w.supports.length > 32) {
        return fail(`widget "${type}": "supports" must list 1-32 platform ids`);
      }
      if (!w.supports.every(isSupportsEntry)) return fail(`widget "${type}": "supports" must list platform ids or "family:posix" / "family:powershell"`);
      if (new Set(w.supports).size !== w.supports.length) return fail(`widget "${type}": "supports" lists a platform twice`);
      supports = w.supports as string[];
    } else {
      supports = supportsOfRawWidget(w);
    }
    let spec: WidgetSpec | null = null;
    if (w.spec !== undefined) {
      if (!w.spec || typeof w.spec !== 'object' || Array.isArray(w.spec)) return fail(`widget "${type}": "spec" must be an object`);
      if (JSON.stringify(w.spec).length > MAX_SPEC_BYTES) return fail(`widget "${type}": "spec" is too large`);
      const s = validateWidgetSpec(w.spec, permissions.map(p => p.id), id, credentials.value.map(c => c.id));
      if (!s.ok) return fail(`widget "${type}": ${s.error}`);
      spec = s.value;
      for (const sc of Object.values(spec.scripts ?? {})) {
        for (const sid of sc.secrets ?? []) if (!secrets.some(x => x.id === sid)) return fail(`widget "${type}": a script uses the secret "${sid}", which the manifest does not declare under "secrets"`);
      }
      for (const host of lookupHosts(spec.lookups)) {
        if (!network.includes(host)) return fail(`widget "${type}": a lookup contacts ${host}, which the manifest does not list under "network"`);
      }
    }
    // Level 26 keys are the general form of the old linux/windows ones. A package that uses them must say so, so an
    // older Bosun refuses it instead of silently ignoring them.
    if ((w.supports !== undefined || rawSpecUsesLevel26Keys(w.spec)) && (requires?.api ?? 1) < 26) {
      return fail(`widget "${type}": "files", "commands", "supports" and platform ids other than "linux"/"windows" need "requires.api" 26 or higher`);
    }
    // A settings field can require a permission of the package to be changed (for example the command of a Custom Command).
    for (const field of parseSchema(v.values.config_schema)) {
      if (field.requires_permission !== undefined && !permissions.some(p => p.id === field.requires_permission)) {
        return fail(`widget "${type}": setting "${field.key}" requires the permission "${field.requires_permission}", which this package does not declare`);
      }
    }
    // A look may need a different floor, but never more room than the widget's own default size.
    if (spec?.looks) {
      const declared = (raw: unknown) => {
        if (typeof raw !== 'string') return readLookSize(raw);
        try { return readLookSize(JSON.parse(raw)); } catch { return null; }
      };
      const problem = lookSizesProblem(spec.looks, declared(v.values.default_size) ?? { w: 8, h: 6 }, declared(v.values.max_size));
      if (problem) return fail(`widget "${type}": ${problem}`);
    }
    widgets.push({ type, columns: v.values, supports, spec });
  }

  return { ok: true, value: { schema: MANIFEST_SCHEMA, id, name, version, description, author, widgets, permissions, network, secrets, credentials: credentials.value, ...(requires ? { requires } : {}) } };
}

/** Validate the extra files of a package: text only, sane names, bounded size. */
export function validateFiles(files: Record<string, Uint8Array | string>): Validated<PackageFiles> {
  const out: PackageFiles = {};
  const names = Object.keys(files);
  if (names.length > MAX_FILES) return fail(`a package may contain at most ${MAX_FILES} files besides manifest.json`);
  let total = 0;
  for (const name of names) {
    if (!FILE_NAME_RE.test(name) || name.split('/').some(s => s === '.' || s === '..') || name.length > 120) return fail(`file name "${name}" is not allowed`);
    const data = files[name];
    let text: string;
    if (typeof data === 'string') text = data;
    else {
      if (data.includes(0)) return fail(`"${name}" is not a text file`);
      try { text = new TextDecoder('utf-8', { fatal: true }).decode(data); } catch { return fail(`"${name}" is not valid UTF-8 text`); }
    }
    const bytes = Buffer.byteLength(text, 'utf8');
    if (bytes > MAX_FILE_BYTES) return fail(`"${name}" is larger than ${MAX_FILE_BYTES / 1024} KB`);
    total += bytes;
    if (total > MAX_FILES_BYTES) return fail(`a package's files may total at most ${MAX_FILES_BYTES / 1024} KB`);
    out[name] = text;
  }
  return { ok: true, value: out };
}

/** The manifest as written to `manifest.json` again (used by export). */
export function manifestToJson(m: PackageManifest): Record<string, unknown> {
  return {
    schema: m.schema, id: m.id, name: m.name, version: m.version, description: m.description, author: m.author,
    ...(m.requires ? { requires: m.requires } : {}),
    permissions: m.permissions,
    ...(m.network.length ? { network: m.network } : {}),
    ...(m.secrets.length ? { secrets: m.secrets } : {}),
    ...(m.credentials.length ? { credentials: m.credentials.map(c => ({
      id: c.id, label: c.label, permission: c.permission, ...(c.viewPermission !== c.permission ? { view_permission: c.viewPermission } : {}),
      fields: c.fields, ...(c.match ? { match: c.match } : {}), servers: c.servers, ...(c.defaultPerServer ? { default_per_server: true } : {}),
      ...(c.migrate.length ? { migrate: c.migrate.map(r => ({ name: r.name, ...(r.fields ? { fields: r.fields } : {}), ...(r.hostList ? { host_list: r.hostList } : {}), ...(r.defaultForPackageServers ? { default_for_package_servers: true } : {}) })) } : {}),
    })) } : {}),
    widgets: m.widgets.map(w => {
      const c = w.columns;
      const j = (s: unknown) => {
        if (s === null || s === undefined) return undefined;
        try { return JSON.parse(String(s)); } catch { return undefined; }
      };
      const supportValues = supportColumnValues(w.supports);
      // Keep an undeclared column out of the exported manifest, so an old package exports byte-for-byte as before.
      const supportFields = Object.fromEntries(SUPPORT_COLUMNS.map((column, i) => [column, c[column] === undefined ? undefined : supportValues[i] === 1]));
      const extraPlatforms = w.supports.some(platform => !LEGACY_PLATFORM_IDS.includes(platform));
      return {
        type: w.type, display_name: c.display_name, description: c.description, icon: c.icon, category: c.category,
        default_size: j(c.default_size), // The parsed columns hold a min_size derived from min_sizes; the manifest form allows only one of them.
        min_size: c.min_sizes ? undefined : j(c.min_size), min_sizes: j(c.min_sizes), max_size: j(c.max_size), phone_height: c.phone_height, refresh_interval: c.refresh_interval,
        ...supportFields,
        ...(extraPlatforms ? { supports: w.supports } : {}),
        config_schema: j(c.config_schema), ...(w.spec ? { spec: specForExport(w.spec) } : {}),
      };
    }),
  };
}

const NETWORK_HOST_RE = /^[a-z0-9]([a-z0-9-]*[a-z0-9])?(\.[a-z0-9]([a-z0-9-]*[a-z0-9])?)+$/;

/** The fields of a stored `config_schema` (JSON text), tolerant of anything unreadable. */
function parseSchema(raw: unknown): { key: string; requires_permission?: string }[] {
  try {
    const list = JSON.parse(String(raw ?? '[]'));
    return Array.isArray(list) ? list.filter(f => f && typeof f.key === 'string') : [];
  } catch { return []; }
}

/** Every file the scripts of a package name (the scripts themselves and their included fragments). */
export function scriptFilesOf(m: PackageManifest): string[] {
  const out = new Set<string>();
  for (const w of m.widgets) {
    for (const s of Object.values(w.spec?.scripts ?? {})) {
      for (const file of Object.values(s.files ?? {})) out.add(file);
      for (const list of Object.values(s.include ?? {})) for (const p of list) out.add(p);
    }
  }
  return Array.from(out);
}

/** Do the files shipped with a package include every script and fragment its specs name? */
export function validateScriptFiles(m: PackageManifest, files: PackageFiles): Validated<true> {
  for (const f of scriptFilesOf(m)) {
    if (typeof files[f] !== 'string') return fail(`the package does not contain the script file "${f}"`);
    if (files[f].trim().length === 0) return fail(`the script file "${f}" is empty`);
  }
  return { ok: true, value: true };
}
