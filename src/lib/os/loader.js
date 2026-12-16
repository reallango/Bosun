'use strict';

/**
 * Loading OS packages from the image (`os/<id>/os.json`) and from the database, the same way bundled widget
 * packages are loaded from `widgets/`. Plain CommonJS so the poller and ws-server (which cannot import TypeScript)
 * use it too.
 *
 * `loadOsPackages()` returns the *effective* package per id: the two image built-ins are always available (the
 * fallback), and a version installed in `os_packages` replaces one when it is valid, needs an API level this Bosun
 * has, and (for a built-in) is not older than the image. Third-party ids exist only in the database.
 *
 * The runtime processes receive the database rows through an injected source: `setInstalledSource(rows)` plus
 * `refreshInstalled(queryFn)` (see db-source.js). A failed refresh, or a row that no longer validates, keeps the
 * last known good copy instead of dropping a package.
 */

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { OS_API_LEVEL, osApiLevelProblem } = require('./api-level');
const { manifestSourceProblem } = require('./manifest-source-rules');
const { validateDetectPowerSection } = require('./manifest-detect-power');
const { validateCollectorSection } = require('./manifest-collector');
const { validateProvisioningSection } = require('./manifest-provisioning');

/** Package ids: lowercase, start with a letter, 2-40 characters. */
const OS_ID_RE = /^[a-z][a-z0-9_]{1,39}$/;
const FAMILIES = ['posix', 'powershell'];
/** The same file-name rules as FILE_NAME_RE in widgets/package-manifest.ts. */
const FILE_NAME_RE = /^[A-Za-z0-9][A-Za-z0-9._-]*(\/[A-Za-z0-9][A-Za-z0-9._-]*)*$/;
const TERMINAL_MODES = ['login-shell', 'exec'];

/** OS API level 4 introduced `extends`; a package that uses it must say so in `requires.api`. */
const EXTENDS_API_LEVEL = 4;

/** Sections a package inherits from its parent when it does not define them. */
const INHERITED_SECTIONS = ['collector', 'terminal', 'provisioning', 'power', 'wol', 'detect'];

/**
 * Sections a child merges with its parent's instead of replacing: a package that changes one step of
 * `provisioning` keeps the parent's other steps, so it does not have to copy them.
 */
const DEEP_MERGED_SECTIONS = ['provisioning'];

/** Scalars and hints a package inherits from its parent when it does not define them. */
const INHERITED_FIELDS = ['shellVerifyTimeoutMs', 'adminUser', 'adminHint', 'adminKeyNote', 'provisionNote', 'transportNote'];

/** The rows the database source reads. Kept here so every process asks the same question. */
const INSTALLED_SQL = 'SELECT id, version, source, manifest, files, protected FROM os_packages';

/**
 * The directory the OS packages live in: `BOSUN_OS_DIR` when set, else `os/` next to the app (the image
 * copies it there; see Dockerfile). Mirrors widgetsDir() in widgets/bundled.ts.
 * @returns {string}
 */
function osDir() {
  return process.env.BOSUN_OS_DIR || path.join(process.cwd(), 'os');
}

function fail(error) {
  return { ok: false, error };
}

function isObject(value) {
  return !!value && typeof value === 'object' && !Array.isArray(value);
}

/** Negative when a < b, 0 when equal, positive when a > b. Both must be x.y.z versions. */
function compareVersions(a, b) {
  const pa = String(a).split('.').map(Number);
  const pb = String(b).split('.').map(Number);
  for (let i = 0; i < 3; i++) {
    if ((pa[i] || 0) !== (pb[i] || 0)) return (pa[i] || 0) - (pb[i] || 0);
  }
  return 0;
}

/**
 * Validate one os.json. Returns `{ ok: true, value }` or `{ ok: false, error }`.
 *
 * `opts.source` applies the source-dependent rules (`manifest-source-rules.js`); `opts.checkApi === false`
 * skips the API-level check so the loader can report "needs OS API level N" separately from a broken manifest.
 *
 * `opts.resolveParent(id)` returns the parent manifest of an `extends` package, or null. `opts.resolved` says the
 * manifest is already merged (a stored row) and skips the parent lookup. `opts.readFile` reads a package file, so a
 * child may inherit one from its parent.
 * @param {unknown} raw
 * @param {{ source?: string, checkApi?: boolean, readFile?: (relPath: string) => string,
 *   resolveParent?: (id: string) => object | null | undefined, resolved?: boolean }} [opts]
 * @returns {{ ok: true, value: object } | { ok: false, error: string }}
 */
function validateOsManifest(raw, opts = {}) {
  if (!isObject(raw)) return fail('the manifest is not an object');
  if (raw.schema !== 1) return fail('schema must be 1');
  if (typeof raw.id !== 'string' || !OS_ID_RE.test(raw.id)) return fail('id must match ^[a-z][a-z0-9_]{1,39}$');
  if (typeof raw.name !== 'string' || !raw.name.trim()) return fail('name is required');
  if (typeof raw.version !== 'string' || !/^\d+\.\d+\.\d+$/.test(raw.version)) return fail('version must be x.y.z');
  if (!isObject(raw.requires) || !Number.isFinite(raw.requires.api) || raw.requires.api < 1) {
    return fail('requires.api must be a positive number');
  }
  if (opts.checkApi !== false) {
    const apiProblem = osApiLevelProblem(raw.requires);
    if (apiProblem) return fail(apiProblem);
  }
  if (!FAMILIES.includes(raw.family)) return fail('family must be posix or powershell');
  if (typeof raw.label !== 'string' || !raw.label.trim()) return fail('label is required');
  if (typeof raw.icon !== 'string' || !raw.icon.trim()) return fail('icon is required');

  if (raw.extends === undefined) return validateResolvedManifest(raw, opts);
  if (typeof raw.extends !== 'string' || !OS_ID_RE.test(raw.extends)) return fail('extends must be an OS package id');
  if (raw.extends === raw.id) return fail('a package cannot extend itself');
  if (!(raw.requires.api >= EXTENDS_API_LEVEL)) {
    return fail(`"extends" needs "requires": { "api": ${EXTENDS_API_LEVEL} } (OS API level ${EXTENDS_API_LEVEL} added it)`);
  }
  if (opts.resolved) return validateResolvedManifest(raw, opts);

  if (typeof opts.resolveParent !== 'function') {
    return fail(`"extends" needs the parent package "${raw.extends}" to be installed`);
  }
  const parent = opts.resolveParent(raw.extends);
  if (!isObject(parent)) return fail(`"extends": the parent package "${raw.extends}" is not installed`);
  if (parent.extends !== undefined) {
    return fail(`"extends": the parent package "${raw.extends}" itself extends another package (only one level is allowed)`);
  }
  if (parent.family !== raw.family) {
    return fail(`"extends": the parent package "${raw.extends}" is family "${parent.family}", not "${raw.family}"`);
  }
  return validateResolvedManifest(inheritManifest(raw, parent), opts);
}

/** The child's manifest with every section it does not define taken from its parent. */
function inheritManifest(child, parent) {
  const merged = { ...parent, ...child };
  for (const key of INHERITED_SECTIONS) {
    if (child[key] === undefined) merged[key] = parent[key];
    else if (DEEP_MERGED_SECTIONS.includes(key) && isObject(child[key]) && isObject(parent[key])) {
      merged[key] = { ...parent[key], ...child[key] };
    }
  }
  for (const key of INHERITED_FIELDS) {
    if (child[key] === undefined) merged[key] = parent[key];
  }
  merged.extends = child.extends;
  return merged;
}

/** The full manifest rules, for a manifest whose inherited sections are already in place. */
function validateResolvedManifest(raw, opts) {
  const sourceProblem = manifestSourceProblem(raw, opts.source);
  if (sourceProblem) return fail(sourceProblem);
  if (typeof raw.adminUser !== 'string' || !raw.adminUser.trim()) return fail('adminUser is required');
  if (typeof raw.adminHint !== 'string' || !raw.adminHint.trim()) return fail('adminHint is required');
  if (typeof raw.adminKeyNote !== 'string') return fail('adminKeyNote must be a string');
  if (typeof raw.provisionNote !== 'string' || !raw.provisionNote.trim()) return fail('provisionNote is required');
  if (typeof raw.transportNote !== 'string' || !raw.transportNote.trim()) return fail('transportNote is required');

  if (!isObject(raw.collector) || !Array.isArray(raw.collector.tiers) || raw.collector.tiers.length === 0) {
    return fail('collector.tiers must be a non-empty list');
  }
  const tierNames = new Set();
  for (const tier of raw.collector.tiers) {
    if (!isObject(tier)) return fail('each collector tier must be an object');
    if (typeof tier.name !== 'string' || !tier.name.trim()) return fail('a collector tier needs a name');
    if (tierNames.has(tier.name)) return fail(`duplicate collector tier "${tier.name}"`);
    tierNames.add(tier.name);
    if (!Array.isArray(tier.probes) || tier.probes.some(p => typeof p !== 'string' || !p)) {
      return fail(`tier "${tier.name}" needs a list of probe names`);
    }
    if (!Number.isFinite(tier.periodMs) || tier.periodMs < 0) return fail(`tier "${tier.name}" needs periodMs`);
  }
  const collectorProblem = validateCollectorSection(raw, opts); if (collectorProblem) return fail(collectorProblem);

  if (!isObject(raw.terminal)) return fail('terminal is required');
  if (!TERMINAL_MODES.includes(raw.terminal.mode)) return fail('terminal.mode must be login-shell or exec');
  if (raw.terminal.mode === 'exec' && (typeof raw.terminal.command !== 'string' || !raw.terminal.command.trim())) {
    return fail('terminal.command is required for exec mode');
  }
  if (raw.terminal.command !== undefined && typeof raw.terminal.command !== 'string') {
    return fail('terminal.command must be a string');
  }
  if (typeof raw.terminal.banner !== 'string') return fail('terminal.banner must be a string');
  if (typeof raw.terminal.clearLoginBanner !== 'boolean') return fail('terminal.clearLoginBanner must be true or false');
  if (!Number.isFinite(raw.shellVerifyTimeoutMs) || raw.shellVerifyTimeoutMs <= 0) {
    return fail('shellVerifyTimeoutMs must be a positive number');
  }
  const sectionProblem = validateDetectPowerSection(raw); if (sectionProblem) return fail(sectionProblem);
  const provisioningProblem = validateProvisioningSection(raw, opts);
  if (provisioningProblem) return fail(provisioningProblem);
  return { ok: true, value: raw };
}

/** @type {Map<string, Array<{ id: string, dir: string, manifest: object }>>} */
const imageCache = new Map();

/**
 * Every OS package folder in `dir` (default: osDir()), validated and cached per directory.
 * An invalid package throws: the built-ins must always load, and a broken package on disk must be visible.
 * This is the image copy only; `loadOsPackages` merges the installed rows on top.
 * @param {string} [dir]
 * @returns {Array<{ id: string, dir: string, manifest: object }>}
 */
function loadImageOsPackages(dir = osDir()) {
  const key = path.resolve(dir);
  const hit = imageCache.get(key);
  if (hit) return hit;

  const raws = [];
  let entries;
  try {
    entries = fs.readdirSync(key, { withFileTypes: true });
  } catch (err) {
    throw new Error(`cannot read the OS package directory ${key}: ${err.message}`);
  }
  for (const entry of entries) {
    if (!entry.isDirectory() || entry.name.startsWith('_')) continue;
    const folder = path.join(key, entry.name);
    const manifestPath = path.join(folder, 'os.json');
    let raw;
    try {
      raw = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
    } catch (err) {
      throw new Error(`OS package "${entry.name}": cannot read os.json: ${err.message}`);
    }
    if (raw && typeof raw.id === 'string' && OS_ID_RE.test(raw.id) && raw.id !== entry.name) {
      throw new Error(`OS package "${entry.name}": the manifest id is "${raw.id}"`);
    }
    raws.push({ entry, folder, raw });
  }
  const byId = new Map(raws.filter(item => isObject(item.raw) && typeof item.raw.id === 'string').map(item => [item.raw.id, item]));

  const packages = [];
  for (const item of raws) {
    const { entry, folder, raw } = item;
    const parentFolder = isObject(raw) && typeof raw.extends === 'string' ? byId.get(raw.extends)?.folder ?? null : null;
    const checked = validateOsManifest(raw, {
      readFile: (relPath) => readPackageFileFollowing(folder, parentFolder, relPath),
      resolveParent: (id) => byId.get(id)?.raw ?? null,
    });
    if (!checked.ok) throw new Error(`OS package "${entry.name}": ${checked.error}`);
    if (checked.value.id !== entry.name) {
      throw new Error(`OS package "${entry.name}": the manifest id is "${checked.value.id}"`);
    }
    packages.push({
      id: checked.value.id, dir: folder, manifest: checked.value,
      contentHash: hashPackageContent(checked.value, readOsPackageFiles({ dir: folder })),
    });
  }
  packages.sort((a, b) => a.id.localeCompare(b.id));
  imageCache.set(key, packages);
  return packages;
}

// --------------------------------------------------------------- installed ---

/**
 * The installed-package state is kept on globalThis, not in module variables. Next.js bundles the instrumentation hook
 * and every API route separately, so each gets its own copy of this module; with module variables the 30-second
 * refresh (started from instrumentation) filled a copy that no route ever read, and after a restart the web process
 * listed only the image packages (an imported third-party OS vanished until the next import or remove).
 */
const shared = globalThis.__bosunOsLoaderState || (globalThis.__bosunOsLoaderState = {
  /** the rows from the last successful refresh, by id. */
  installedRows: new Map(),
  /** the last row of each id that validated, for "keep the last known good". */
  lastGood: new Map(),
  /** Bumped whenever the installed set changes, so the effective cache and the adapter cache are rebuilt. */
  installedGeneration: 0,
  /** effective packages keyed by `${dir}\0${generation}`. */
  effectiveCache: new Map(),
  /** file contents keyed by package content hash + path. */
  fileCache: new Map(),
});

function hashPackageContent(manifest, files) {
  const entries = Object.keys(files || {}).sort().map(name => [name, files[name]]);
  return crypto.createHash('sha256').update(JSON.stringify(manifest)).update('\0').update(JSON.stringify(entries)).digest('hex');
}

/** Parse and normalise one `os_packages` row; null when it has no usable id. */
function normalizeInstalledRow(row) {
  if (!row || typeof row !== 'object') return null;
  const id = typeof row.id === 'string' ? row.id : '';
  if (!OS_ID_RE.test(id)) return null;
  let manifest = row.manifest;
  if (typeof manifest === 'string') {
    try { manifest = JSON.parse(manifest); } catch { manifest = null; }
  }
  let files = row.files;
  if (typeof files === 'string') {
    try { files = JSON.parse(files); } catch { files = null; }
  }
  if (!files || typeof files !== 'object' || Array.isArray(files)) files = {};
  const source = typeof row.source === 'string' ? row.source : 'upload';
  const version = typeof row.version === 'string' ? row.version : (isObject(manifest) && typeof manifest.version === 'string' ? manifest.version : '');
  return { id, version, source, manifest, files, protected: Number(row.protected) === 1 };
}

/**
 * Replace the installed rows the loader uses. Invalid rows do not replace a valid earlier copy of the same id
 * (the last known good stays in force); a row with no earlier valid copy is kept so the effective resolution can
 * report why a built-in falls back to the image.
 * @param {Array<Record<string, unknown>>} rows
 */
function setInstalledSource(rows) {
  const next = new Map();
  const nextGood = new Map(shared.lastGood);
  for (const row of Array.isArray(rows) ? rows : []) {
    const norm = normalizeInstalledRow(row);
    if (!norm) continue;
    const checked = norm.manifest
      ? validateOsManifest(norm.manifest, { source: norm.source, checkApi: false, resolved: true })
      : { ok: false, error: 'the manifest is not an object' };
    if (checked.ok) {
      const good = { ...norm, manifest: checked.value };
      nextGood.set(norm.id, good);
      next.set(norm.id, good);
    } else if (shared.lastGood.has(norm.id)) {
      next.set(norm.id, shared.lastGood.get(norm.id));
    } else {
      next.set(norm.id, norm);
    }
  }
  shared.installedRows = next;
  shared.lastGood = nextGood;
  shared.installedGeneration += 1;
  shared.effectiveCache.clear();
  shared.fileCache.clear();
  clearAdapterCacheSafe();
}

/** Forget the installed rows (tests, and a process that has not refreshed yet). */
function clearInstalledSource() {
  shared.installedRows = new Map();
  shared.lastGood = new Map();
  shared.installedGeneration += 1;
  shared.effectiveCache.clear();
  shared.fileCache.clear();
  clearAdapterCacheSafe();
}

/**
 * Ask `queryFn` for the installed rows and make them the source. A failed query keeps the previous set, so one
 * failed refresh never makes a package disappear.
 * @param {(sql: string) => Promise<Array<Record<string, unknown>>>} queryFn
 * @returns {Promise<{ ok: boolean, count?: number, error?: string }>}
 */
async function refreshInstalled(queryFn) {
  let rows;
  try {
    rows = await queryFn(INSTALLED_SQL);
  } catch (err) {
    return { ok: false, error: err && err.message ? err.message : String(err) };
  }
  if (!Array.isArray(rows)) return { ok: false, error: 'the installed package query did not return rows' };
  setInstalledSource(rows);
  return { ok: true, count: shared.installedRows.size };
}

/**
 * adapter.js registers its cache clearer here at load time. A lazy require('./adapter') would load a second copy
 * of the module under some test runners, so the cache would be cleared in the wrong instance.
 */
let adapterCacheClearer = null;

function setAdapterCacheClearer(fn) {
  adapterCacheClearer = typeof fn === 'function' ? fn : null;
}

/** Forget the adapter cache when the effective package set changes. */
function clearAdapterCacheSafe() {
  try {
    if (adapterCacheClearer) adapterCacheClearer();
  } catch {
    /* the adapter module is not loaded (or is loading) in this process */
  }
}

/** The effective packages: the image copies with the installed rows applied on top. */
function resolveEffectivePackages(dir) {
  const image = loadImageOsPackages(dir);
  const imageById = new Map(image.map(pkg => [pkg.id, pkg]));
  const out = new Map();
  for (const pkg of image) {
    out.set(pkg.id, {
      id: pkg.id, manifest: pkg.manifest, source: 'image', dir: pkg.dir,
      protected: true, installed: false, contentHash: pkg.contentHash, fallbackReason: null,
    });
  }
  for (const row of shared.installedRows.values()) {
    const imagePkg = imageById.get(row.id);
    const checked = row.manifest
      ? validateOsManifest(row.manifest, { source: row.source, checkApi: false, resolved: true })
      : { ok: false, error: 'the manifest is not an object' };
    if (!checked.ok) {
      if (imagePkg) {
        const current = out.get(row.id);
        out.set(row.id, { ...current, fallbackReason: `failed validation: ${checked.error}` });
      }
      continue;
    }
    const requiresApi = checked.value.requires && checked.value.requires.api;
    if (Number.isFinite(requiresApi) && requiresApi > OS_API_LEVEL) {
      if (imagePkg) {
        const current = out.get(row.id);
        out.set(row.id, { ...current, fallbackReason: `needs OS API level ${requiresApi}` });
      }
      continue;
    }
    if (imagePkg && compareVersions(checked.value.version, imagePkg.manifest.version) < 0) {
      const current = out.get(row.id);
      out.set(row.id, { ...current, fallbackReason: `installed version ${checked.value.version} is older than the image's ${imagePkg.manifest.version}` });
      continue;
    }
    out.set(row.id, {
      id: row.id, manifest: checked.value, source: 'db', files: row.files,
      protected: !!row.protected || !!imagePkg, installed: true,
      contentHash: hashPackageContent(checked.value, row.files), fallbackReason: null,
    });
  }
  return Array.from(out.values()).sort((a, b) => a.id.localeCompare(b.id));
}

/**
 * The effective OS packages, per id. The image built-ins are always present; a valid, runnable database version
 * replaces one (and is the only source for third-party ids). Invalid or too-new database rows fall back to the
 * image copy and carry a `fallbackReason`.
 * @param {string} [dir]
 * @returns {Array<object>}
 */
function loadOsPackages(dir = osDir()) {
  const key = `${path.resolve(dir)}\0${shared.installedGeneration}`;
  const hit = shared.effectiveCache.get(key);
  if (hit) return hit;
  const packages = resolveEffectivePackages(dir);
  shared.effectiveCache.set(key, packages);
  return packages;
}

/** Forget the image and effective caches (tests point BOSUN_OS_DIR at a temporary folder). */
function clearOsPackagesCache() {
  imageCache.clear();
  shared.effectiveCache.clear();
  shared.fileCache.clear();
}

function checkRelPath(relPath) {
  if (typeof relPath !== 'string' || !relPath) throw new Error('a file path is required');
  if (path.isAbsolute(relPath)) throw new Error(`"${relPath}" is an absolute path`);
  if (relPath.split(/[\\/]/).some(part => part === '..' || part === '.')) {
    throw new Error(`"${relPath}" leaves the package folder`);
  }
  if (!FILE_NAME_RE.test(relPath) || relPath.length > 120) throw new Error(`"${relPath}" is not an allowed file name`);
}

/**
 * Read a file from the effective package. The path is held to the package: no absolute paths, no `..`, and the
 * same file-name rules as widget packages. Database packages read the stored text; image packages read the folder.
 * A package that extends another reads its own copy first, then the parent's. Throws on anything unsafe or missing.
 * @param {string} id
 * @param {string} relPath
 * @param {string} [dir]
 * @returns {string}
 */
function readOsFile(id, relPath, dir = osDir()) {
  const packages = loadOsPackages(dir);
  const pkg = packages.find(p => p.id === id);
  if (!pkg) throw new Error(`OS package "${id}" is not installed`);
  checkRelPath(relPath);
  const chain = [pkg];
  if (typeof pkg.manifest.extends === 'string') {
    const parent = packages.find(p => p.id === pkg.manifest.extends);
    if (!parent) throw new Error(`OS package "${id}" extends "${pkg.manifest.extends}", which is not installed`);
    chain.push(parent);
  }
  let missing = null;
  for (const candidate of chain) {
    try {
      return readOsFileFrom(candidate, relPath);
    } catch (err) {
      if (err && err.code !== 'ENOENT') throw err;
      missing = err;
    }
  }
  throw missing || new Error(`the OS package "${id}" does not contain "${relPath}"`);
}

/** Read one file from one effective package (no inheritance). Missing files throw with code ENOENT. */
function readOsFileFrom(pkg, relPath) {
  const cacheKey = `${pkg.id}\0${pkg.contentHash}\0${relPath}`;
  const hit = shared.fileCache.get(cacheKey);
  if (hit !== undefined) return hit;

  let text;
  if (pkg.source === 'db') {
    const value = pkg.files ? pkg.files[relPath] : undefined;
    if (typeof value !== 'string') {
      const err = new Error(`the OS package "${pkg.id}" does not contain "${relPath}"`);
      err.code = 'ENOENT';
      throw err;
    }
    text = value;
  } else {
    const full = path.resolve(pkg.dir, relPath);
    if (full !== pkg.dir && !full.startsWith(pkg.dir + path.sep)) {
      throw new Error(`"${relPath}" leaves the package folder`);
    }
    text = fs.readFileSync(full, 'utf8');
  }
  shared.fileCache.set(cacheKey, text);
  return text;
}

/** Every text file of an image package (os.json excluded), for seeding its stored copy. */
function readOsPackageFiles(pkg) {
  const out = Object.create(null);
  const walk = (rel) => {
    for (const entry of fs.readdirSync(path.join(pkg.dir, rel), { withFileTypes: true })) {
      const r = rel ? `${rel}/${entry.name}` : entry.name;
      if (entry.isDirectory()) walk(r);
      else if (r !== 'os.json') out[r] = fs.readFileSync(path.join(pkg.dir, r), 'utf8');
    }
  };
  walk('');
  return out;
}

/**
 * Read a file from an image package folder while its manifest is being validated (phase 5 checks that the scripts a
 * manifest names exist). Same path rules as readOsFile.
 * @param {string} dir
 * @param {string} relPath
 * @returns {string}
 */
function readPackageFile(dir, relPath) {
  checkRelPath(relPath);
  const full = path.resolve(dir, relPath);
  if (full !== dir && !full.startsWith(dir + path.sep)) {
    throw new Error(`"${relPath}" leaves the package folder`);
  }
  return fs.readFileSync(full, 'utf8');
}

/** Read a file from a child package folder, then from its parent's folder when the child does not have it. */
function readPackageFileFollowing(dir, parentDir, relPath) {
  try {
    return readPackageFile(dir, relPath);
  } catch (err) {
    if (!parentDir || !err || err.code !== 'ENOENT') throw err;
    return readPackageFile(parentDir, relPath);
  }
}

/**
 * A `readFile` for validating a package whose files are already in memory (a database row or an uploaded zip), so
 * the manifest check can confirm the scripts it names exist. Throws for a file the package does not contain.
 * @param {Record<string, string> | null | undefined} files
 * @returns {(relPath: string) => string}
 */
function filesReader(files) {
  return (relPath) => {
    const text = files && typeof files === 'object' ? files[relPath] : undefined;
    if (typeof text !== 'string') throw new Error(`the package does not contain "${relPath}"`);
    return text;
  };
}

/**
 * A `readFile` for a package that may inherit files: its own in-memory files first, then the installed parent's.
 * @param {Record<string, string> | null | undefined} files
 * @param {{ extends?: string } | null | undefined} manifest
 * @param {string} [dir]
 * @returns {(relPath: string) => string}
 */
function extendedFilesReader(files, manifest, dir = osDir()) {
  const own = filesReader(files);
  return (relPath) => {
    try {
      return own(relPath);
    } catch (err) {
      const parent = manifest && typeof manifest.extends === 'string' ? manifest.extends : null;
      if (!parent) throw err;
      return readOsFile(parent, relPath, dir);
    }
  };
}

module.exports = {
  filesReader, extendedFilesReader,
  OS_ID_RE, FAMILIES, FILE_NAME_RE, INSTALLED_SQL, osDir, compareVersions, validateOsManifest,
  EXTENDS_API_LEVEL, INHERITED_SECTIONS, INHERITED_FIELDS,
  loadImageOsPackages, loadOsPackages, clearOsPackagesCache, readOsFile, readOsPackageFiles,
  hashPackageContent,
  setInstalledSource, clearInstalledSource, refreshInstalled, setAdapterCacheClearer,
  getInstalledGeneration: () => shared.installedGeneration,
};
