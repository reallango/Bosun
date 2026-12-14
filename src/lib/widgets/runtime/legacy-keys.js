'use strict';

/**
 * The widget spec keys that still name Linux and Windows directly. They are aliases, kept forever:
 *
 *   scripts.<id>.linux / .windows        -> files.linux / files.windows
 *   include.linux / include.windows      -> include.<platformId>
 *   action.command / .windowsCommand     -> commands.linux / commands.windows
 *   supports_linux / supports_windows    -> supports: [<platformId>]
 *
 * Everything else goes through platform ids. This is the only module allowed to spell those old keys; the OS guard
 * test exempts it for that reason (src/lib/os/guard.test.ts). Plain CommonJS so the poller and ws-server can load it.
 */

const LEGACY_PLATFORM_IDS = ['linux', 'windows'];
const SUPPORT_COLUMNS = ['supports_linux', 'supports_windows'];
const SUPPORT_COLUMNS_SQL = SUPPORT_COLUMNS.join(', ');

const { platformChain } = require('./platform-chain');

const isObject = (v) => !!v && typeof v === 'object' && !Array.isArray(v);

/**
 * Merge a raw script's `files` map with its old `linux` / `windows` fields.
 * A platform given in both forms is refused instead of picking one silently.
 * @returns {{ ok: true, files: Record<string, unknown> } | { ok: false, error: string }}
 */
function mergeScriptFiles(raw) {
  const files = {};
  if (raw.files !== undefined) {
    if (!isObject(raw.files)) return { ok: false, error: '"files" must be an object of platform ids and package files' };
    Object.assign(files, raw.files);
  }
  for (const id of LEGACY_PLATFORM_IDS) {
    if (raw[id] === undefined) continue;
    if (Object.prototype.hasOwnProperty.call(files, id)) {
      // A parsed spec carries both forms (the aliases are derived); only a conflict is an error.
      if (files[id] === raw[id]) continue;
      return { ok: false, error: `"${id}" is given twice with different values: use either "files.${id}" or "${id}", not both` };
    }
    files[id] = raw[id];
  }
  return { ok: true, files };
}

/** The old per-platform script fields of a `files` map, so a parsed spec keeps both forms. */
function legacyFileFields(files) {
  const out = {};
  for (const id of LEGACY_PLATFORM_IDS) {
    if (isObject(files) && typeof files[id] === 'string') out[id] = files[id];
  }
  return out;
}

/**
 * The package file a script uses on a platform, or null. Only an explicit `files.<id>` (or the old field for that
 * same id) counts. An OS package that extends another (`unraid` -> `linux`) resolves through that chain, so a
 * widget that ships `files.linux` also runs on Unraid; the child's own file wins when it has one.
 */
function scriptFileFor(script, platform) {
  if (!script || typeof script !== 'object') return null;
  for (const id of platformChain(platform)) {
    if (isObject(script.files) && typeof script.files[id] === 'string' && script.files[id]) return script.files[id];
    if (LEGACY_PLATFORM_IDS.includes(id) && typeof script[id] === 'string' && script[id]) return script[id];
  }
  return null;
}

/**
 * Merge a raw command holder's `commands` map with its old `command` / `windowsCommand` fields.
 * @returns {{ ok: true, commands: Record<string, unknown> } | { ok: false, error: string }}
 */
function mergeCommands(raw) {
  const commands = {};
  if (raw.commands !== undefined) {
    if (!isObject(raw.commands)) return { ok: false, error: '"commands" must be an object of platform ids and commands' };
    Object.assign(commands, raw.commands);
  }
  const legacy = { linux: raw.command, windows: raw.windowsCommand };
  for (const id of LEGACY_PLATFORM_IDS) {
    if (legacy[id] === undefined) continue;
    if (Object.prototype.hasOwnProperty.call(commands, id)) {
      // A parsed action carries both forms (the aliases are derived); only a conflict is an error.
      if (commands[id] === legacy[id]) continue;
      return { ok: false, error: `"${id}" is given twice with different values: use either "commands.${id}" or "${id === 'linux' ? 'command' : 'windowsCommand'}", not both` };
    }
    commands[id] = legacy[id];
  }
  return { ok: true, commands };
}

/** Whether a raw action or data source carries a command in any form (a general map or the old fields). */
function hasCommandFields(raw) {
  if (!isObject(raw)) return false;
  if (raw.commands !== undefined) return true;
  if (typeof raw.command === 'string' && raw.command !== '') return true;
  return raw.windowsCommand !== undefined;
}

/** An action without its command fields, for the browser (the commands never leave the server). */
function withoutCommandFields(action) {
  const { command, commands, windowsCommand, ...rest } = action;
  return rest;
}

/** The old command fields of a commands map, for a parsed action or data source (windowsCommand only when present). */
function actionCommandFields(commands) {
  const map = isObject(commands) ? commands : {};
  const out = { command: typeof map.linux === 'string' ? map.linux : '' };
  if (typeof map.windows === 'string') out.windowsCommand = map.windows;
  return out;
}

/** The old command fields of a commands map, for a collector object (a command action uses commandFor instead). */
function collectorCommandFields(commands) {
  const map = isObject(commands) ? commands : {};
  return {
    command: typeof map.linux === 'string' ? map.linux : '',
    windowsCommand: typeof map.windows === 'string' ? map.windows : null,
  };
}

/** The command an action, collector or dataset runs on a platform, or null when it has none for it. */
function commandFor(action, platform) {
  if (!action || typeof action !== 'object') return null;
  for (const id of platformChain(platform)) {
    if (isObject(action.commands) && typeof action.commands[id] === 'string' && action.commands[id]) return action.commands[id];
    if (id === 'linux' && typeof action.command === 'string' && action.command) return action.command;
    if (id === 'windows' && typeof action.windowsCommand === 'string' && action.windowsCommand) return action.windowsCommand;
  }
  return null;
}

/** The supports columns of a widget row as a platform id list (the two old columns; absent means supported). */
function supportsFromColumns(columns) {
  const out = [];
  for (let i = 0; i < LEGACY_PLATFORM_IDS.length; i += 1) {
    const value = columns ? columns[SUPPORT_COLUMNS[i]] : undefined;
    if (value === undefined || value === null || Number(value) !== 0) out.push(LEGACY_PLATFORM_IDS[i]);
  }
  return out;
}

/** The supports list a raw manifest widget declares, deriving it from the old columns when it names none. */
function supportsOfRawWidget(raw) {
  if (Array.isArray(raw.supports)) return raw.supports;
  return supportsFromColumns({ supports_linux: raw.supports_linux, supports_windows: raw.supports_windows });
}

/**
 * A `supports` entry can also select a whole transport family: `family:posix` or `family:powershell`. It matches any
 * installed OS package of that family, so a widget that only reads the canonical collector sections works on an OS
 * package added later without the widget being updated. The OS must still supply those sections.
 */
const SUPPORT_FAMILY_RE = /^family:(posix|powershell)$/;
const LEGACY_FAMILY = { linux: 'posix', windows: 'powershell' };

/** The family of the two built-in platform ids, for a list shown before the OS packages have loaded (else null). */
function legacyFamilyOf(id) {
  return Object.prototype.hasOwnProperty.call(LEGACY_FAMILY, id) ? LEGACY_FAMILY[id] : null;
}

/** Whether a value is a valid `supports` entry: a platform id or a family selector. */
function isSupportsEntry(value) {
  return typeof value === 'string' && (SUPPORT_FAMILY_RE.test(value) || /^[a-z][a-z0-9_]{1,39}$/.test(value));
}

/** Does a supports list cover a platform? `family` is the platform's transport family (null when not known). */
function supportsCovers(supports, platformId, family) {
  if (!Array.isArray(supports)) return true;
  if (!!family && supports.includes('family:' + family)) return true;
  return platformChain(platformId).some(id => supports.includes(id));
}

/** The values of the two old supports columns for a supports list (absent means both). */
function supportColumnValues(supports) {
  const list = Array.isArray(supports) ? supports : null;
  return LEGACY_PLATFORM_IDS.map(id => (list ? (supportsCovers(list, id, LEGACY_FAMILY[id]) ? 1 : 0) : 1));
}

/**
 * A script as `manifest.json` should carry it again: the old `linux` / `windows` fields when it names only those
 * platforms (so an exported old package stays byte-for-byte what an older Bosun expects), else `files`.
 */
function scriptForExport(script) {
  const { files, ...rest } = script;
  const ids = files && typeof files === 'object' ? Object.keys(files) : [];
  // The parsed spec keeps the old aliases in their original places, so dropping `files` restores the old bytes.
  if (ids.every(id => LEGACY_PLATFORM_IDS.includes(id))) return rest;
  return { ...rest, files };
}

/**
 * A command holder (action or data source) as `manifest.json` should carry it again: the old `command` /
 * `windowsCommand` fields when it names only those platforms, else `commands`.
 */
function commandsForExport(holder) {
  const { commands, ...rest } = holder;
  const ids = commands && typeof commands === 'object' ? Object.keys(commands) : [];
  // The parsed action keeps `command` / `windowsCommand` where the old manifest had them.
  if (ids.every(id => LEGACY_PLATFORM_IDS.includes(id))) return rest;
  return { ...rest, commands };
}

/** A parsed spec as `manifest.json` should carry it again (see scriptForExport and commandsForExport). */
function specForExport(spec) {
  if (!spec || typeof spec !== 'object') return spec;
  const out = { ...spec };
  if (isObject(spec.scripts)) out.scripts = Object.fromEntries(Object.entries(spec.scripts).map(([id, script]) => [id, scriptForExport(script)]));
  if (Array.isArray(spec.actions)) out.actions = spec.actions.map(action => commandsForExport(action));
  if (isObject(spec.data) && spec.data.source === 'command') out.data = commandsForExport(spec.data);
  return out;
}

/** Whether a raw spec uses a key that only widget API level 26 understands. */
function rawSpecUsesLevel26Keys(rawSpec) {
  if (!isObject(rawSpec)) return false;
  const nonLegacy = (id) => typeof id === 'string' && !LEGACY_PLATFORM_IDS.includes(id);
  if (isObject(rawSpec.scripts)) {
    for (const script of Object.values(rawSpec.scripts)) {
      if (!isObject(script)) continue;
      if (script.files !== undefined) return true;
      if (isObject(script.include) && Object.keys(script.include).some(nonLegacy)) return true;
    }
  }
  const holders = [...(Array.isArray(rawSpec.actions) ? rawSpec.actions : []), rawSpec.data];
  for (const holder of holders) {
    if (!isObject(holder)) continue;
    if (holder.commands !== undefined) return true;
  }
  return false;
}

module.exports = {
  LEGACY_PLATFORM_IDS, SUPPORT_COLUMNS, SUPPORT_COLUMNS_SQL,
  mergeScriptFiles, legacyFileFields, scriptFileFor,
  mergeCommands, hasCommandFields, withoutCommandFields, actionCommandFields, collectorCommandFields, commandFor,
  supportsFromColumns, supportsOfRawWidget, supportColumnValues, isSupportsEntry, supportsCovers, legacyFamilyOf,
  scriptForExport, commandsForExport, specForExport, rawSpecUsesLevel26Keys,
};
