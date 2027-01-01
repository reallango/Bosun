/**
 * Screens of a package widget (spec version 2): what a package adds on top of the widget's own view so that a whole
 * management UI lives in the package and nothing about it is built into Bosun.
 *
 *  - `datasets`  named read-only scripts a screen loads on demand (a list of images, the settings of one container). They run
 *                as the account the script declares, with parameters validated like any script parameter, and need a permission.
 *  - `screens`   a `dialog` (a pop-up opened from a menu entry or from the icon of a row) or a `page` (a full page opened from a
 *                menu entry), built from the layout blocks (tabs, editor, tables through `view` blocks, forms, notices ...).
 *  - `menu`      entries of the widget's ⋮ menu that open a screen.
 *
 * A screen reads `context` (the row it was opened for, when it is a row action) and `datasets.<alias>` (what its `load` fetched).
 * Pure (no I/O).
 */
import type { ActionSpec, ParamSpec, ViewSpec } from './spec';
import { fail, FIELD_RE, ID_RE, intIn, isObj, text, type Validated } from './spec-util';
import { validateLayout, validateCredentialUses, type Block, type CredentialUse, type ScriptSpec } from './spec-v2';
import type { FieldSpec } from './spec';

import { validateResourceFields, validateTarget, type ResourceFields, type ResourceTarget } from './resources';

export const MAX_DATASETS = 24;
export const MAX_SCREENS = 16;
export const MAX_MENU = 6;
/** A dataset fills its script's parameters from at most the 12 parameters a dataset may declare. */
export const MAX_DATASET_ARGS = 12;
export const SCREEN_SIZES = ['md', 'lg', 'xl'] as const;
export const MENU_ICONS = ['plus', 'settings', 'layout-grid', 'list', 'package', 'download', 'terminal', 'refresh-cw', 'info'] as const;

export interface DatasetSpec {
  /** A key of `scripts`. */
  script: string;
  /** How long a result is reused (seconds); 0 = always run. */
  cacheSec: number;
  /** The permission needed to load it (one the package declares). */
  permission: string;
  /** The script parameter naming the one stack or container it reads (checked against limited grants). */
  target?: ResourceTarget;
  /** For a list: the row fields naming each row's container/stack (rows are filtered for limited grants). */
  resources?: ResourceFields;
  /** Credentials the dataset's script receives (see credentials-schema.ts); they reach it as BOSUN_CRED_* only. */
  credentials?: CredentialUse[];
  /**
   * `registry`: the script lists local data only and Bosun asks the registry itself with the shared digest cache.
   * `ownership`: the dataset reads Bosun's own `owned_objects` report for this server (no host script runs); this is a
   * generic core surface any package may use (level 34).
   */
  runtime?: 'registry' | 'ownership';
  /**
   * Script parameter -> a path into the widget's stored settings (`config.vm.usable_csv`). A caller that leaves the
   * parameter out gets the value of the first widget instance of this type on the server (by creation), so the MCP
   * tools and the REST route return the same rows as the screens. An explicit argument always wins.
   */
  args?: Record<string, string>;
  /**
   * Level 36: names of `args` a caller may not send. Use it for an address or an account: without it anyone who may read
   * the dataset can make the host ask another address. An invalid stored value is then an error, never the default.
   */
  lockedArgs?: string[];
  /** Level 30: a larger stdout cap for this dataset (1-8192 KiB; default 256 KiB). */
  maxOutputKb?: number;
}

/** The hard cap for a dataset's stdout (8 MiB). */
export const MAX_DATASET_OUTPUT_KB = 8192;

export interface ScreenLoad {
  dataset: string;
  /** Script parameter -> a path into the screen's context (`context.name`) or `literal:<text>`. */
  args: Record<string, string>;
}

export interface ScreenSpec {
  kind: 'dialog' | 'page';
  /** A `{template}` over the screen's context. */
  title: string;
  description?: string;
  size: (typeof SCREEN_SIZES)[number];
  /** alias -> dataset, loaded when the screen opens (and again when the person presses Reload). */
  load: Record<string, ScreenLoad>;
  blocks: Block[];
  /** Pages only: close the dialog or leave the page after a submit succeeded (dialogs close by default). */
  keepOpenAfterSubmit: boolean;
}

export interface MenuEntry {
  id: string;
  label: string;
  icon?: (typeof MENU_ICONS)[number];
  screen: string;
  permission?: string;
}

const LITERAL_RE = /^[A-Za-z0-9_.:/ -]{0,100}$/;

export function validateDatasets(raw: unknown, scripts: Record<string, ScriptSpec>, own: ReadonlySet<string>, kinds: ReadonlySet<string> = new Set()): Validated<Record<string, DatasetSpec>> {
  if (raw === undefined) return { ok: true, value: {} };
  if (!isObj(raw)) return fail('"datasets" must be an object');
  const entries = Object.entries(raw);
  if (entries.length > MAX_DATASETS) return fail(`"datasets" may define at most ${MAX_DATASETS} datasets`);
  const out: Record<string, DatasetSpec> = {};
  for (const [id, d] of entries) {
    const where = `dataset "${id}"`;
    if (!ID_RE.test(id)) return fail(`${where}: ids are lowercase letters, digits and underscores`);
    if (!isObj(d)) return fail(`${where} must be an object`);
    if (typeof d.script !== 'string' || !(d.script in scripts)) return fail(`${where}: "script" must name one of the package scripts`);
    const cacheSec = intIn(d.cacheSec, 0, 3600, 10);
    if (cacheSec === null) return fail(`${where}: cacheSec must be 0-3600`);
    if (typeof d.permission !== 'string' || !own.has(d.permission)) return fail(`${where}: "permission" must be one of the permissions this package declares`);
    const target = validateTarget(d.target, where, Object.keys(scripts[d.script].params));
    if (!target.ok) return fail(target.error);
    const resources = validateResourceFields(d.resources, where);
    if (!resources.ok) return fail(resources.error);
    const credentials = validateCredentialUses(d.credentials, where, kinds, new Set(Object.keys(scripts[d.script].params)));
    if (!credentials.ok) return fail(credentials.error);
    let args: Record<string, string> | undefined;
    if (d.args !== undefined) {
      if (!isObj(d.args)) return fail(`${where}: "args" must map script parameters to settings`);
      const argEntries = Object.entries(d.args);
      if (argEntries.length > MAX_DATASET_ARGS) return fail(`${where}: "args" may map at most ${MAX_DATASET_ARGS} parameters`);
      args = {};
      for (const [name, path] of argEntries) {
        if (!(name in scripts[d.script].params)) return fail(`${where}: the script "${d.script}" has no parameter "${name}"`);
        if (typeof path !== 'string' || !path.startsWith('config.') || !FIELD_RE.test(path)) return fail(`${where}: args.${name} must be a setting such as "config.vm.usable_csv"`);
        args[name] = path;
      }
    }
    if (d.runtime !== undefined && d.runtime !== 'registry' && d.runtime !== 'ownership') return fail(`${where}: "runtime" must be "registry" or "ownership"`);
    const runtime = d.runtime === 'registry' ? 'registry' as const : d.runtime === 'ownership' ? 'ownership' as const : undefined;
    const maxOutputKb = d.maxOutputKb === undefined ? undefined : intIn(d.maxOutputKb, 1, MAX_DATASET_OUTPUT_KB, 256);
    if (maxOutputKb === null) return fail(`${where}: maxOutputKb must be a whole number from 1 to ${MAX_DATASET_OUTPUT_KB}`);
    const lockedArgs: string[] = [];
    if (d.lockedArgs !== undefined) {
      if (!Array.isArray(d.lockedArgs)) return fail(`${where}: "lockedArgs" must list names of "args"`);
      for (const name of d.lockedArgs) {
        if (typeof name !== 'string' || !args || !Object.hasOwn(args, name)) return fail(`${where}: lockedArgs: ${JSON.stringify(name)} is not one of its "args"`);
        if (!lockedArgs.includes(name)) lockedArgs.push(name);
      }
    }
    out[id] = { script: d.script, cacheSec, permission: d.permission, ...(target.value ? { target: target.value } : {}), ...(resources.value ? { resources: resources.value } : {}), ...(credentials.value ? { credentials: credentials.value } : {}), ...(runtime ? { runtime } : {}), ...(args && Object.keys(args).length ? { args } : {}), ...(lockedArgs.length ? { lockedArgs } : {}), ...(maxOutputKb !== undefined ? { maxOutputKb } : {}) };
  }
  return { ok: true, value: out };
}

type InnerView = (raw: unknown) => Validated<ViewSpec>;
type Fields = (raw: unknown, where: string) => Validated<FieldSpec[]>;

export function validateScreens(
  raw: unknown, actions: ActionSpec[], datasets: Record<string, DatasetSpec>, scripts: Record<string, ScriptSpec>, innerView: InnerView, fields: Fields,
  kinds: ReadonlySet<string> = new Set(), allowGates = false,
): Validated<Record<string, ScreenSpec>> {
  if (raw === undefined) return { ok: true, value: {} };
  if (!isObj(raw)) return fail('"screens" must be an object');
  const entries = Object.entries(raw);
  if (entries.length > MAX_SCREENS) return fail(`"screens" may define at most ${MAX_SCREENS} screens`);
  const actionIds = new Set(actions.map(a => a.id));
  const uploadActions = new Map(actions.filter(a => a.kind === 'upload').map(a => [a.id, a]));
  const out: Record<string, ScreenSpec> = {};
  for (const [id, s] of entries) {
    const where = `screen "${id}"`;
    if (!ID_RE.test(id)) return fail(`${where}: ids are lowercase letters, digits and underscores`);
    if (!isObj(s)) return fail(`${where} must be an object`);
    if (s.kind !== 'dialog' && s.kind !== 'page') return fail(`${where}: "kind" must be "dialog" or "page"`);
    const title = text(s.title, 120);
    if (!title) return fail(`${where}: a title is required`);
    const description = s.description === undefined ? undefined : text(s.description, 300);
    if (description === null) return fail(`${where}: "description" must be text`);
    const size = s.size === undefined ? 'lg' : s.size;
    if (!(SCREEN_SIZES as readonly string[]).includes(String(size))) return fail(`${where}: "size" must be ${SCREEN_SIZES.join(', ')}`);
    const load: Record<string, ScreenLoad> = {};
    if (s.load !== undefined) {
      if (!isObj(s.load) || Object.keys(s.load).length > 8) return fail(`${where}: "load" must be an object of up to 8 datasets`);
      for (const [alias, l] of Object.entries(s.load)) {
        if (!ID_RE.test(alias)) return fail(`${where}: load alias "${alias}" must be lowercase letters, digits and underscores`);
        if (!isObj(l) || typeof l.dataset !== 'string' || !(l.dataset in datasets)) return fail(`${where}: load "${alias}" must name a dataset of this widget`);
        const script = scripts[datasets[l.dataset].script];
        const args: Record<string, string> = {};
        if (l.args !== undefined) {
          if (!isObj(l.args)) return fail(`${where}: load "${alias}": "args" must map script parameters to paths`);
          for (const [name, path] of Object.entries(l.args)) {
            if (!(name in script.params)) return fail(`${where}: load "${alias}": the script has no parameter "${name}"`);
            const lit = typeof path === 'string' && path.startsWith('literal:') && LITERAL_RE.test(path.slice(8));
            if (typeof path !== 'string' || (!lit && !FIELD_RE.test(path))) return fail(`${where}: load "${alias}": argument "${name}" must be a context path such as "context.name", or "literal:<text>"`);
            args[name] = path;
          }
        }
        for (const [name, p] of Object.entries(script.params)) {
          if (!(name in args) && p.default === undefined) return fail(`${where}: load "${alias}": the dataset's script needs the parameter "${name}" in "args"`);
        }
        load[alias] = { dataset: l.dataset, args };
      }
    }
    const blocks = validateLayout(s.blocks, actionIds, innerView, fields, kinds, allowGates, uploadActions);
    if (!blocks.ok) return fail(`${where}: ${blocks.error}`);
    const bad = checkEditors(blocks.value, actions, datasets, scripts);
    if (bad) return fail(`${where}: ${bad}`);
    out[id] = { kind: s.kind, title, ...(description ? { description } : {}), size: size as ScreenSpec['size'], load, blocks: blocks.value, keepOpenAfterSubmit: s.keepOpenAfterSubmit === true };
  }
  return { ok: true, value: out };
}

/** Every submit of an editor must call an action that has the editor's text parameter and only parameters the editor can fill. */
function checkEditors(blocks: Block[], actions: ActionSpec[], datasets: Record<string, DatasetSpec> = {}, scripts: Record<string, ScriptSpec> = {}): string | null {
  const byId = new Map(actions.map(a => [a.id, a]));
  for (const b of blocks) {
    if (b.type === 'section' || b.type === 'tabs' || b.type === 'columns') {
      const inner = b.type === 'section' ? [b.blocks] : b.type === 'tabs' ? b.tabs.map(t => t.blocks) : b.columns.map(c => c.blocks);
      for (const list of inner) { const e = checkEditors(list, actions, datasets, scripts); if (e) return e; }
    }
    if (b.type !== 'editor') continue;
    const fieldNames = new Set(b.fields.map(f => f.name));
    const needs = (what: string, ds: string, args: Record<string, string>): string | null => {
      const d = datasets[ds];
      if (!d) return `${what} uses the dataset "${ds}", which is not declared`;
      const params = scripts[d.script]?.params ?? {};
      for (const k of Object.keys(args)) if (!(k in params)) return `${what}: the dataset "${ds}" has no parameter "${k}"`;
      for (const [k, p] of Object.entries(params)) if (!(k in args) && p.default === undefined) return `${what}: the dataset "${ds}" needs the parameter "${k}"`;
      for (const v of Object.values(args)) if (v.startsWith('values.') && !fieldNames.has(v.slice(7))) return `${what}: "${v}" is not a field of this editor`;
      return null;
    };
    for (const f of b.fields) {
      if (f.remote) { const e = needs(`field "${f.name}"`, f.remote.dataset, f.remote.args); if (e) return e; }
      if (f.tool) { const e = needs(`button "${f.name}"`, f.tool.dataset, f.tool.args); if (e) return e; }
    }
    for (const s of b.submits) {
      const a = byId.get(s.action);
      if (!a) return `an editor submits to the unknown action "${s.action}"`;
      if (a.kind === 'terminal' || a.kind === 'screen' || a.kind === 'power' || a.kind === 'display') return `an editor cannot submit to the ${a.kind} action "${a.id}"`;
      const p: ParamSpec | undefined = b.param ? a.params[b.param] : undefined;
      if (b.param && (!p || p.type !== 'text')) return `action "${a.id}" must declare "${b.param}" as a text parameter to receive the editor's settings`;
      for (const [name, spec] of Object.entries(a.params)) {
        if (name === b.param) continue;
        if (!(name in s.params) && spec.default === undefined) return `the submit "${s.label}" does not fill the parameter "${name}" of action "${a.id}" (map it in "params" or give the parameter a default)`;
      }
      for (const name of Object.keys(s.params)) if (!(name in a.params)) return `the submit "${s.label}" fills "${name}", which action "${a.id}" does not declare`;
    }
  }
  return null;
}

export function validateMenu(raw: unknown, screens: Record<string, ScreenSpec>, own: ReadonlySet<string>): Validated<MenuEntry[]> {
  if (raw === undefined) return { ok: true, value: [] };
  if (!Array.isArray(raw) || raw.length > MAX_MENU) return fail(`"menu" must be a list of up to ${MAX_MENU} entries`);
  const out: MenuEntry[] = [];
  for (const m of raw as unknown[]) {
    if (!isObj(m) || typeof m.id !== 'string' || !ID_RE.test(m.id) || out.some(x => x.id === m.id)) return fail('each menu entry needs a unique "id" (lowercase letters, digits, underscores)');
    const label = text(m.label, 40);
    if (!label) return fail(`menu entry "${m.id}" needs a label`);
    if (typeof m.screen !== 'string' || !(m.screen in screens)) return fail(`menu entry "${m.id}": "screen" must name a screen of this widget`);
    if (m.icon !== undefined && !(MENU_ICONS as readonly string[]).includes(String(m.icon))) return fail(`menu entry "${m.id}": "icon" must be one of ${MENU_ICONS.join(', ')}`);
    if (m.permission !== undefined && (typeof m.permission !== 'string' || !own.has(m.permission))) return fail(`menu entry "${m.id}": "permission" must be one of the permissions this package declares`);
    out.push({ id: m.id, label, ...(m.icon ? { icon: m.icon as MenuEntry['icon'] } : {}), screen: m.screen, ...(m.permission ? { permission: m.permission as string } : {}) });
  }
  return { ok: true, value: out };
}

