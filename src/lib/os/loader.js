'use strict';

/**
 * Loading OS packages from the image (`os/<id>/os.json`), the same way bundled widget packages are loaded
 * from `widgets/`. Plain CommonJS so the poller and ws-server (which cannot import TypeScript) use it too.
 *
 * Phase 0 only reads the manifest; later phases add files (probes, detection and provisioning scripts) and read
 * them with `readOsFile`, which is why the path checks are already here.
 */

const fs = require('fs');
const path = require('path');
const { osApiLevelProblem } = require('./api-level');
const { validateProvisioningSection } = require('./manifest-provisioning');

/** Package ids: lowercase, start with a letter, 2-40 characters. */
const OS_ID_RE = /^[a-z][a-z0-9_]{1,39}$/;
const FAMILIES = ['posix', 'powershell'];
/** The same file-name rules as FILE_NAME_RE in widgets/package-manifest.ts. */
const FILE_NAME_RE = /^[A-Za-z0-9][A-Za-z0-9._-]*(\/[A-Za-z0-9][A-Za-z0-9._-]*)*$/;
const TERMINAL_MODES = ['login-shell', 'exec'];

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

/**
 * Validate one os.json. Returns `{ ok: true, value }` or `{ ok: false, error }`.
 * @param {unknown} raw
 * @param {{ readFile?: (relPath: string) => string }} [ctx] package files, when the caller has them
 * @returns {{ ok: true, value: object } | { ok: false, error: string }}
 */
function validateOsManifest(raw, ctx) {
  if (!isObject(raw)) return fail('the manifest is not an object');
  if (raw.schema !== 1) return fail('schema must be 1');
  if (typeof raw.id !== 'string' || !OS_ID_RE.test(raw.id)) return fail('id must match ^[a-z][a-z0-9_]{1,39}$');
  if (typeof raw.name !== 'string' || !raw.name.trim()) return fail('name is required');
  if (typeof raw.version !== 'string' || !/^\d+\.\d+\.\d+$/.test(raw.version)) return fail('version must be x.y.z');
  if (!isObject(raw.requires) || !Number.isFinite(raw.requires.api) || raw.requires.api < 1) {
    return fail('requires.api must be a positive number');
  }
  const apiProblem = osApiLevelProblem(raw.requires);
  if (apiProblem) return fail(apiProblem);
  if (!FAMILIES.includes(raw.family)) return fail('family must be posix or powershell');
  if (typeof raw.label !== 'string' || !raw.label.trim()) return fail('label is required');
  if (typeof raw.icon !== 'string' || !raw.icon.trim()) return fail('icon is required');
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
  const provisioningProblem = validateProvisioningSection(raw, ctx);
  if (provisioningProblem) return fail(provisioningProblem);
  return { ok: true, value: raw };
}

/** @type {Map<string, Array<{ id: string, dir: string, manifest: object }>>} */
const cache = new Map();

/**
 * Every OS package in `dir` (default: osDir()), validated and cached per directory.
 * An invalid package throws: the built-ins must always load, and a broken third-party package must be visible.
 * @param {string} [dir]
 * @returns {Array<{ id: string, dir: string, manifest: object }>}
 */
function loadOsPackages(dir = osDir()) {
  const key = path.resolve(dir);
  const hit = cache.get(key);
  if (hit) return hit;

  const packages = [];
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
    const checked = validateOsManifest(raw, { readFile: (relPath) => readPackageFile(folder, relPath) });
    if (!checked.ok) throw new Error(`OS package "${entry.name}": ${checked.error}`);
    if (checked.value.id !== entry.name) {
      throw new Error(`OS package "${entry.name}": the manifest id is "${checked.value.id}"`);
    }
    packages.push({ id: checked.value.id, dir: folder, manifest: checked.value });
  }
  packages.sort((a, b) => a.id.localeCompare(b.id));
  cache.set(key, packages);
  return packages;
}

/** Forget the cache (tests point BOSUN_OS_DIR at a temporary folder). */
function clearOsPackagesCache() {
  cache.clear();
}

/**
 * Read a file from a package folder. The path is held to the folder: no absolute paths, no `..`, and the same
 * file-name rules as widget packages. Throws on anything unsafe or missing.
 * @param {string} dir
 * @param {string} relPath
 * @returns {string}
 */
function readPackageFile(dir, relPath) {
  if (typeof relPath !== 'string' || !relPath) throw new Error('a file path is required');
  if (path.isAbsolute(relPath)) throw new Error(`"${relPath}" is an absolute path`);
  if (relPath.split(/[\\/]/).some(part => part === '..' || part === '.')) {
    throw new Error(`"${relPath}" leaves the package folder`);
  }
  if (!FILE_NAME_RE.test(relPath) || relPath.length > 120) throw new Error(`"${relPath}" is not an allowed file name`);
  const full = path.resolve(dir, relPath);
  if (full !== dir && !full.startsWith(dir + path.sep)) {
    throw new Error(`"${relPath}" leaves the package folder`);
  }
  return fs.readFileSync(full, 'utf8');
}

/**
 * Read a file from an OS package. The path is held to the package folder: no absolute paths, no `..`, and the
 * same file-name rules as widget packages. Throws on anything unsafe or missing.
 * @param {string} id
 * @param {string} relPath
 * @param {string} [dir]
 * @returns {string}
 */
function readOsFile(id, relPath, dir = osDir()) {
  const pkg = loadOsPackages(dir).find(p => p.id === id);
  if (!pkg) throw new Error(`OS package "${id}" is not installed`);
  return readPackageFile(pkg.dir, relPath);
}

module.exports = {
  OS_ID_RE, FAMILIES, FILE_NAME_RE, osDir, validateOsManifest, loadOsPackages, clearOsPackagesCache, readOsFile,
};
