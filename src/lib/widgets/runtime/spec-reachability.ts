/**
 * Reachability a widget package declares: a dataset that checks one URL, the two actions that stop and start the
 * resource the URL depends on, and the resource kind they act on. Core never knows what kind that is or what the
 * package does with it; it only runs the dataset on a timer and calls the actions when the answer changes.
 *
 *   "reachability": {
 *     "target": "container",
 *     "noun": "container",
 *     "check": "reachability_check",
 *     "state": { "field": "container_state", "running": ["running"], "missing": ["missing"] },
 *     "start": "start", "stop": "stop",
 *     "options": { "<name>": { "label": "...", "type": "string", "pattern": "...", "maxLength": 128 } },
 *     "help": "A stop made by a gate survives unless-stopped, not always.",
 *     "settings": { "screen": "manage", "tab": "reachability" }
 *   }
 *
 * `check` is a read-only dataset (no job, so a check every 30 s does not flood the job history). `start` and `stop`
 * are ordinary runnable actions aimed at one resource. The optional `options` fields are shown in the gate dialog,
 * stored with each gate and passed to the check dataset as parameters; core does not interpret them.
 *
 * Pure (no I/O).
 */
import type { ActionSpec, ParamSpec } from './spec';
import { fail, ID_RE, isObj, text, validateParam, type Validated } from './spec-util';
import type { Block, ScriptSpec } from './spec-v2';
import type { DatasetSpec, ScreenSpec } from './spec-screens';
import { fixedTargetKind } from './resources';

/** Any resource kind a package's target names; core keeps no allow-list. */
export type ReachabilityTarget = string;

export interface ReachabilityStateSpec {
  /** The check row field that holds the resource state. */
  field: string;
  /** Values of that field that mean the resource is running. */
  running: string[];
  /** Values of that field that mean the resource is missing. */
  missing: string[];
}

export type ReachabilityOptionSpec = ParamSpec & {
  /** A form label; defaults to the parameter name. */
  label?: string;
  placeholder?: string;
  help?: string;
};

export interface ReachabilitySettings {
  /** The page screen that lists this widget's gates. */
  screen: string;
  /** The tab of that screen that contains the `gates` block. */
  tab: string;
  /** Derived labels for the dialog and notices; a stored copy is accepted and recomputed. */
  screenLabel: string;
  tabLabel: string;
}

export interface ReachabilitySpec {
  /** The resource kind the check and the start/stop actions target. */
  target: ReachabilityTarget;
  /** What the UI calls one target ("container", "vm", ...); defaults to `target`. */
  noun: string;
  /** A dataset of this package: one row `{ ok, status?, error?, ms?, detail?, <state.field> }`. */
  check: string;
  state: ReachabilityStateSpec;
  /** A runnable action of this package that starts the resource. */
  start: string;
  /** A runnable action of this package that stops the resource. */
  stop: string;
  /** Widget-specific check parameters shown in the dialog and passed to the check dataset. */
  options: Record<string, ReachabilityOptionSpec>;
  /** A package note shown in the dialog (for example a restart-policy caveat). */
  help?: string;
  settings: ReachabilitySettings;
  /** The check dataset's parameter that names the resource (derived). */
  checkParam: string;
  /** The start/stop actions' parameter that names the resource (derived). */
  controlParam: string;
}

const TARGET_RE = /^[a-z][a-z0-9_-]{0,31}$/;
const RESERVED_OPTIONS = new Set(['url', 'timeout_s', 'accept']);
const MAX_OPTIONS = 8;

function runnable(action: ActionSpec | undefined): boolean {
  return !!action && (action.kind === 'script' || action.kind === 'command');
}

function blocksOf(block: Block): Block[] {
  if (block.type === 'tabs') return block.tabs.flatMap(t => t.blocks);
  if (block.type === 'section' || block.type === 'columns') return block.type === 'columns' ? block.columns.flatMap(c => c.blocks) : block.blocks;
  return [];
}

function hasGates(blocks: readonly Block[]): boolean {
  return blocks.some(b => b.type === 'gates' || hasGates(blocksOf(b)));
}

/** Find a tab by id anywhere under the screen's blocks; return its label and whether its subtree has a gates block. */
function findTab(blocks: readonly Block[], tabId: string): { found: boolean; label: string | null; gates: boolean } {
  for (const b of blocks) {
    if (b.type === 'tabs') {
      for (const t of b.tabs) {
        if (t.id === tabId) return { found: true, label: t.label, gates: hasGates(t.blocks) };
        const inner = findTab(t.blocks, tabId);
        if (inner.found) return inner;
      }
    } else if (b.type === 'section' || b.type === 'columns') {
      const lists = b.type === 'columns' ? b.columns.map(c => c.blocks) : [b.blocks];
      for (const list of lists) {
        const inner = findTab(list, tabId);
        if (inner.found) return inner;
      }
    }
  }
  return { found: false, label: null, gates: false };
}

function stateSpec(raw: unknown): Validated<ReachabilityStateSpec> {
  if (!isObj(raw)) return fail('reachability.state must be { "field": <row field>, "running": [<values>], "missing": [<values>] }');
  for (const k of Object.keys(raw)) if (k !== 'field' && k !== 'running' && k !== 'missing') return fail('reachability.state only knows "field", "running" and "missing"');
  if (typeof raw.field !== 'string' || !/^[A-Za-z_][A-Za-z0-9_]{0,63}$/.test(raw.field)) return fail('reachability.state.field must be a row field name');
  const list = (v: unknown, name: string): Validated<string[]> => {
    if (!Array.isArray(v) || v.length < 1 || v.length > 20 || !v.every(x => typeof x === 'string' && x.length > 0 && x.length <= 100)) {
      return fail(`reachability.state.${name} must be a list of 1-20 values`);
    }
    return { ok: true, value: v as string[] };
  };
  const running = list(raw.running, 'running');
  if (!running.ok) return running;
  const missing = list(raw.missing, 'missing');
  if (!missing.ok) return missing;
  return { ok: true, value: { field: raw.field, running: running.value, missing: missing.value } };
}

/** Validate the optional `reachability` block of a widget spec. */
export function validateReachability(
  raw: unknown,
  actions: ActionSpec[],
  datasets: Record<string, DatasetSpec>,
  screens: Record<string, ScreenSpec>,
  scripts: Record<string, ScriptSpec>,
): Validated<ReachabilitySpec | undefined> {
  if (raw === undefined) return { ok: true, value: undefined };
  if (!isObj(raw)) return fail('"reachability" must be an object');
  // `checkParam`, `controlParam` and the settings labels are derived below and written back with the stored
  // manifest; a stored copy that carries them must read back (they are recomputed, never trusted), or the
  // installed package could not be loaded again.
  for (const k of Object.keys(raw)) {
    if (!['target', 'noun', 'check', 'state', 'start', 'stop', 'options', 'help', 'settings', 'checkParam', 'controlParam'].includes(k)) {
      return fail('"reachability" only knows "target", "noun", "check", "state", "start", "stop", "options", "help" and "settings"');
    }
  }

  if (typeof raw.target !== 'string' || !TARGET_RE.test(raw.target)) {
    return fail('reachability.target must be a resource kind such as "container" or "vm"');
  }
  const target = raw.target;
  const noun = raw.noun === undefined ? target : text(raw.noun, 40);
  if (noun === null || noun === '') return fail('reachability.noun must be short text');

  const check = typeof raw.check === 'string' ? raw.check : '';
  if (!(check in datasets)) return fail('reachability.check must name one of the widget\'s datasets');
  const ds = datasets[check];
  const script = scripts[ds.script];
  if (!script) return fail('reachability.check must name a dataset with a script');
  if (!ds.target || !('kind' in ds.target) || fixedTargetKind(ds.target) !== target) {
    return fail(`reachability.check must be a dataset that acts on one "${target}" (target.kind "${target}")`);
  }
  const checkParam = ds.target.param;

  const state = stateSpec(raw.state);
  if (!state.ok) return state;

  let controlParam = '';
  for (const field of ['start', 'stop'] as const) {
    const id = typeof raw[field] === 'string' ? raw[field] : '';
    const found = actions.find(a => a.id === id);
    if (!runnable(found)) return fail(`reachability.${field} must name one of the widget's runnable actions`);
    const t = found!.target;
    if (!t || !('kind' in t) || fixedTargetKind(t) !== target) {
      return fail(`reachability.${field} must be an action that acts on one "${target}" (target.kind "${target}")`);
    }
    if (controlParam && t.param !== controlParam) {
      return fail(`reachability.${field} must use the same resource parameter as the other action ("${controlParam}")`);
    }
    controlParam = t.param;
  }

  const options: Record<string, ReachabilityOptionSpec> = {};
  if (raw.options !== undefined) {
    if (!isObj(raw.options) || Object.keys(raw.options).length > MAX_OPTIONS) {
      return fail(`reachability.options must be an object of up to ${MAX_OPTIONS} parameters`);
    }
    for (const [name, p] of Object.entries(raw.options)) {
      if (RESERVED_OPTIONS.has(name) || name === checkParam || name === controlParam) {
        return fail(`reachability.options.${name} collides with a parameter core passes to the check`);
      }
      if (!(name in script.params)) return fail(`reachability.options.${name} must be a parameter of the check script`);
      if (!isObj(p) || p.from !== undefined) return fail(`reachability.options.${name} must be a parameter and cannot use "from"`);
      const v = validateParam(name, p, 'reachability option');
      if (!v.ok) return v;
      const label = p.label === undefined ? undefined : text(p.label, 80);
      const placeholder = p.placeholder === undefined ? undefined : text(p.placeholder, 200);
      const help = p.help === undefined ? undefined : text(p.help, 400);
      if (label === null || placeholder === null || help === null) return fail(`reachability.options.${name}: label, placeholder and help must be short text`);
      options[name] = {
        ...v.value,
        ...(label ? { label } : {}), ...(placeholder ? { placeholder } : {}), ...(help ? { help } : {}),
      };
    }
  }

  const help = raw.help === undefined ? undefined : text(raw.help, 600);
  if (help === null) return fail('reachability.help must be at most 600 characters');
  if (!isObj(raw.settings)) return fail('reachability.settings must name a "screen" and a "tab"');
  for (const k of Object.keys(raw.settings)) {
    if (!['screen', 'tab', 'screenLabel', 'tabLabel'].includes(k)) return fail('reachability.settings only knows "screen" and "tab"');
  }
  const screenId = typeof raw.settings.screen === 'string' ? raw.settings.screen : '';
  const tabId = typeof raw.settings.tab === 'string' ? raw.settings.tab : '';
  if (!ID_RE.test(screenId) || !(screenId in screens)) return fail('reachability.settings.screen must name one of the widget\'s screens');
  const screen = screens[screenId];
  if (screen.kind !== 'page') return fail('reachability.settings.screen must be a page screen');
  if (!ID_RE.test(tabId)) return fail('reachability.settings.tab must name a tab of that screen');
  const tab = findTab(screen.blocks, tabId);
  if (!tab.found) return fail('reachability.settings.tab must name a tab of that screen');
  if (!tab.gates) return fail('reachability.settings.tab must contain a "gates" block');

  return {
    ok: true,
    value: {
      target, noun, check, state: state.value, start: String(raw.start), stop: String(raw.stop), options,
      ...(help ? { help } : {}),
      settings: { screen: screenId, tab: tabId, screenLabel: screen.title, tabLabel: tab.label ?? tabId },
      checkParam, controlParam,
    },
  };
}

/** The row-menu label a package's reachability block adds. */
export function reachabilityMenuLabel(): string {
  return 'Dependency check…';
}
