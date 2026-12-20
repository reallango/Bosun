/**
 * Primitives shared by the widget spec validators (spec.ts for version 1, spec-v2.ts for the additions of
 * version 2): the result type, small checks, conditions and action parameters. Pure, no I/O.
 * (Type imports from spec.ts are erased at build time, so there is no runtime cycle.)
 */
import type { Cond, ParamPattern, ParamSpec } from './spec';
import { isPlatformId } from './platform-ids';

export type Validated<T> = { ok: true; value: T } | { ok: false; error: string };
export const fail = (error: string): { ok: false; error: string } => ({ ok: false, error });

export const ID_RE = /^[a-z][a-z0-9_]{0,39}$/;
export const FIELD_RE = /^[A-Za-z_][A-Za-z0-9_]*(\.[A-Za-z_][A-Za-z0-9_]*)*$/;
export const PARAM_RE = /^[a-z][a-zA-Z0-9_]{0,29}$/;
/** Names the MCP action layer owns (server_id, widget_id) or strips (confirm): a package parameter with one of these
 * names can never reach its script over MCP, so reject it when the package is validated instead. */
export const RESERVED_PARAM_NAMES = new Set(['confirm', 'server_id', 'widget_id']);

export type Obj = Record<string, unknown>;
export const isObj = (v: unknown): v is Obj => !!v && typeof v === 'object' && !Array.isArray(v);
export const text = (v: unknown, max: number): string | null => (typeof v === 'string' && v.trim().length > 0 && v.length <= max ? v : null);
export const scalar = (v: unknown): v is string | number | boolean => typeof v === 'string' || typeof v === 'boolean' || (typeof v === 'number' && Number.isFinite(v));

export function intIn(v: unknown, min: number, max: number, def: number): number | null {
  if (v === undefined) return def;
  return typeof v === 'number' && Number.isInteger(v) && v >= min && v <= max ? v : null;
}

const COMPOSITE = ['all', 'any', 'not'] as const;
const MAX_COND_DEPTH = 4;

/**
 * A condition. Either a comparison of one field (`equals`, `notEquals`, `in`, `exists`, and in version 2 also `gt`,
 * `gte`, `lt`, `lte` and `newerThan`), or a combination: `all`, `any` (lists of conditions) or `not`.
 */
export function cond(raw: unknown, where: string, depth = 0): Validated<Cond> {
  if (!isObj(raw)) return fail(`${where}: must be an object like {"field": "state", "equals": "running"}`);
  if (depth > MAX_COND_DEPTH) return fail(`${where}: conditions are nested too deeply`);

  const used = COMPOSITE.filter(k => raw[k] !== undefined);
  if (used.length > 0) {
    if (used.length !== 1 || Object.keys(raw).length !== 1) return fail(`${where}: give exactly one of all, any or not, and nothing else`);
    const k = used[0];
    if (k === 'not') {
      const inner = cond(raw.not, `${where} "not"`, depth + 1);
      return inner.ok ? { ok: true, value: { not: inner.value } } : inner;
    }
    const list = raw[k];
    if (!Array.isArray(list) || list.length < 1 || list.length > 10) return fail(`${where}: "${k}" must be a list of 1-10 conditions`);
    const out: Cond[] = [];
    for (const item of list) {
      const inner = cond(item, `${where} "${k}"`, depth + 1);
      if (!inner.ok) return inner;
      out.push(inner.value);
    }
    return { ok: true, value: k === 'all' ? { all: out } : { any: out } };
  }

  if (typeof raw.field !== 'string' || !FIELD_RE.test(raw.field)) {
    if (raw.field !== undefined || !isObj(raw.count) || typeof raw.count.path !== 'string' || !FIELD_RE.test(raw.count.path)) {
      return fail(`${where}: "field" must be a field name (or "count.path" must be a dotted path to a list)`);
    }
  }
  const c: Cond = typeof raw.field === 'string' ? { field: raw.field } : {};
  let n = 0;
  if (raw.count !== undefined) {
    if (!isObj(raw.count)) return fail(`${where}: "count" must be an object like {"path": "data.items", "where": {...}}`);
    const count: NonNullable<Cond['count']> = {};
    if (raw.count.path !== undefined) {
      if (typeof raw.count.path !== 'string' || !FIELD_RE.test(raw.count.path)) return fail(`${where}: "count.path" must be a dotted path such as "data.items"`);
      count.path = raw.count.path;
    }
    if (raw.count.where !== undefined) {
      const nested = cond(raw.count.where, `${where} count "where"`, depth + 1);
      if (!nested.ok) return nested;
      count.where = nested.value;
    }
    c.count = count;
  }
  if (raw.equals !== undefined) { if (!scalar(raw.equals)) return fail(`${where}: "equals" must be a string, number or boolean`); c.equals = raw.equals; n++; }
  if (raw.notEquals !== undefined) { if (!scalar(raw.notEquals)) return fail(`${where}: "notEquals" must be a string, number or boolean`); c.notEquals = raw.notEquals; n++; }
  if (raw.in !== undefined) {
    if (!Array.isArray(raw.in) || raw.in.length > 50 || !raw.in.every(scalar)) return fail(`${where}: "in" must be a list of up to 50 values`);
    c.in = raw.in as (string | number | boolean)[]; n++;
  }
  if (raw.exists !== undefined) { if (typeof raw.exists !== 'boolean') return fail(`${where}: "exists" must be true or false`); c.exists = raw.exists; n++; }
  for (const k of ['gt', 'gte', 'lt', 'lte'] as const) {
    if (raw[k] !== undefined) {
      if (typeof raw[k] !== 'number' || !Number.isFinite(raw[k] as number)) return fail(`${where}: "${k}" must be a number`);
      c[k] = raw[k] as number; n++;
    }
  }
  if (raw.newerThan !== undefined) {
    if (typeof raw.newerThan !== 'string' || !FIELD_RE.test(raw.newerThan)) return fail(`${where}: "newerThan" must be the name of a field that holds a version`);
    c.newerThan = raw.newerThan; n++;
  }
  if (n !== 1) return fail(`${where}: give exactly one of equals, notEquals, in, exists, gt, gte, lt, lte or newerThan`);
  return { ok: true, value: c };
}

/**
 * A condition whose paths may only read the namespaces a collector can see: the settings of the widget instance
 * (`config.`) and the server (`server.`). Used by `when` on a data source and on a state probe, which the poller
 * evaluates per widget instance before it runs anything on the host.
 */
export function condScoped(raw: unknown, where: string, prefixes: readonly string[] = ['config.', 'server.']): Validated<Cond> {
  const c = cond(raw, where);
  if (!c.ok) return c;
  const allowed = (path: string) => prefixes.some(p => path.startsWith(p) && path.length > p.length);
  const walk = (x: Cond): string | null => {
    if (x.field !== undefined && !allowed(x.field)) return x.field;
    if (x.count?.path !== undefined && !allowed(x.count.path)) return x.count.path;
    for (const list of [x.all, x.any]) {
      for (const item of list ?? []) {
        const bad = walk(item);
        if (bad !== null) return bad;
      }
    }
    if (x.count?.where) { const bad = walk(x.count.where); if (bad !== null) return bad; }
    if (x.not) return walk(x.not);
    return null;
  };
  const bad = walk(c.value);
  if (bad !== null) return fail(`${where}: "${bad}" must be a setting of the widget (config.) or of the server (server.)`);
  return c;
}

/** One regex a parameter may use: anchored, at most 200 characters, and it must compile. */
function patternProblem(v: unknown, where: string): string | null {
  if (typeof v !== 'string' || v.length > 200 || !v.startsWith('^') || !v.endsWith('$')) {
    return `${where} must be a regular expression anchored with ^ and $ (max 200 characters)`;
  }
  try { new RegExp(v); } catch { return `${where} is not a valid regular expression`; }
  return null;
}

/**
 * A string parameter's `pattern`: one regex, or a map from a platform id, `posix` / `powershell`, or `default` to one.
 * Every regex in a map is compiled here, so a package cannot ship a map whose lookup would fail only at run time.
 */
function validateParamPattern(raw: unknown, where: string): Validated<ParamPattern> {
  if (typeof raw === 'string') {
    const problem = patternProblem(raw, where);
    return problem ? fail(problem) : { ok: true, value: raw };
  }
  if (!isObj(raw)) return fail(`${where} must be a regular expression string or a map of platform selectors to them`);
  const keys = Object.keys(raw);
  if (keys.length === 0) return fail(`${where} map must have at least one entry`);
  if (keys.length > 16) return fail(`${where} map has too many entries`);
  const out: Record<string, string> = {};
  for (const key of keys) {
    if (key !== 'default' && key !== 'posix' && key !== 'powershell' && !isPlatformId(key)) {
      return fail(`${where} has an unknown platform selector "${key}" (use a platform id, "posix", "powershell" or "default")`);
    }
    const problem = patternProblem(raw[key], `${where} "${key}"`);
    if (problem) return fail(problem);
    out[key] = raw[key] as string;
  }
  return { ok: true, value: out };
}

export function validateParam(name: string, raw: unknown, where: string): Validated<ParamSpec> {
  if (!PARAM_RE.test(name)) return fail(`${where}: parameter names are letters, digits and underscores, starting with a lowercase letter`);
  if (RESERVED_PARAM_NAMES.has(name)) return fail(`${where}: parameter "${name}" is reserved by the MCP layer`);
  if (!isObj(raw)) return fail(`${where}: parameter "${name}" must be an object`);
  const from = raw.from === undefined ? undefined : (typeof raw.from === 'string' && FIELD_RE.test(raw.from) ? raw.from : null);
  if (from === null) return fail(`${where}: parameter "${name}": "from" must be a field name`);
  const description = raw.description === undefined ? undefined : text(raw.description, 200);
  if (description === null) return fail(`${where}: parameter "${name}": description is too long`);
  const common = { ...(from ? { from } : {}), ...(description ? { description } : {}) };
  if (raw.allowControl !== undefined && raw.type !== 'string') return fail(`${where}: "allowControl" is only for string parameters`);
  // `hash` transforms the validated value before a script receives it (a password becomes its $6$ hash in core).
  let hash: 'sha512-crypt' | undefined;
  if (raw.hash !== undefined) {
    if (raw.hash !== 'sha512-crypt') return fail(`${where}: parameter "${name}": "hash" is only "sha512-crypt"`);
    if (raw.type !== 'string' && raw.type !== 'text') return fail(`${where}: parameter "${name}": "hash" is for text parameters`);
    hash = 'sha512-crypt';
  }
  // A default is the value a caller may leave out; the runtime fills it in (validateParamValues).
  const dflt = raw.default;
  if (raw.type === 'boolean') {
    if (dflt !== undefined && typeof dflt !== 'boolean') return fail(`${where}: default of "${name}" must be true or false`);
    return { ok: true, value: { type: 'boolean', ...common, ...(dflt !== undefined ? { default: dflt } : {}) } };
  }
  if (raw.type === 'number') {
    if (typeof raw.min !== 'number' || typeof raw.max !== 'number' || !Number.isFinite(raw.min) || !Number.isFinite(raw.max) || raw.min > raw.max) {
      return fail(`${where}: number parameter "${name}" needs numeric "min" and "max"`);
    }
    if (dflt !== undefined && (typeof dflt !== 'number' || dflt < raw.min || dflt > raw.max || (raw.integer !== false && !Number.isInteger(dflt)))) {
      return fail(`${where}: default of "${name}" must be a ${raw.integer === false ? 'number' : 'whole number'} between min and max`);
    }
    return { ok: true, value: { type: 'number', min: raw.min, max: raw.max, integer: raw.integer !== false, ...common, ...(dflt !== undefined ? { default: dflt as number } : {}) } };
  }
  if (raw.type === 'string') {
    // Level 30: a string parameter may be a path, so the cap grew from 2000 to 4096 (the path cap the file manager uses).
    const maxLength = intIn(raw.maxLength, 1, 4096, 200);
    if (maxLength === null) return fail(`${where}: "maxLength" of "${name}" must be 1-4096`);
    let values: string[] | undefined;
    if (raw.values !== undefined) {
      if (!Array.isArray(raw.values) || raw.values.length < 1 || raw.values.length > 100 || !raw.values.every(v => typeof v === 'string' && v.length <= 200)) {
        return fail(`${where}: "values" of "${name}" must be a list of 1-100 strings`);
      }
      values = raw.values as string[];
    }
    let pattern: ParamPattern | undefined;
    if (raw.pattern !== undefined) {
      const parsed = validateParamPattern(raw.pattern, `${where}: "pattern" of "${name}"`);
      if (!parsed.ok) return parsed;
      pattern = parsed.value;
    }
    if (!pattern && !values) return fail(`${where}: string parameter "${name}" needs an anchored "pattern" or a list of "values"`);
    const defaultPattern = typeof pattern === 'string' ? pattern : pattern?.default;
    // Level 30: a path parameter may opt out of the default control-character refusal. It still cannot carry NUL,
    // and the package must state an explicit pattern so the opt-in is visible at review time.
    let allowControl: boolean | undefined;
    if (raw.allowControl !== undefined) {
      if (typeof raw.allowControl !== 'boolean') return fail(`${where}: "allowControl" of "${name}" must be true or false`);
      if (raw.allowControl && !pattern) return fail(`${where}: "allowControl" of "${name}" needs an explicit "pattern"`);
      allowControl = raw.allowControl;
    }
    if (dflt !== undefined && (typeof dflt !== 'string' || dflt.length > maxLength || (defaultPattern && !new RegExp(defaultPattern).test(dflt)) || (values && !values.includes(dflt)))) return fail(`${where}: default of "${name}" does not satisfy its own rules`);
    return { ok: true, value: { type: 'string', maxLength, ...(pattern ? { pattern } : {}), ...(values ? { values } : {}), ...common, ...(hash ? { hash } : {}), ...(allowControl ? { allowControl: true } : {}), ...(dflt !== undefined ? { default: dflt as string } : {}) } };
  }
  if (raw.type === 'text') {
    const maxLength = intIn(raw.maxLength, 1, 65536, 8000);
    const maxLines = intIn(raw.maxLines, 1, 2000, 200);
    if (maxLength === null || maxLines === null) return fail(`${where}: "maxLength" of "${name}" must be 1-65536 and "maxLines" 1-2000`);
    let linePattern: string | undefined;
    if (raw.linePattern !== undefined) {
      if (typeof raw.linePattern !== 'string' || raw.linePattern.length > 300 || !raw.linePattern.startsWith('^') || !raw.linePattern.endsWith('$')) {
        return fail(`${where}: "linePattern" of "${name}" must be a regular expression anchored with ^ and $ (max 300 characters)`);
      }
      try { new RegExp(raw.linePattern); } catch { return fail(`${where}: "linePattern" of "${name}" is not a valid regular expression`); }
      linePattern = raw.linePattern;
    }
    if (dflt !== undefined && typeof dflt !== 'string') return fail(`${where}: default of "${name}" must be text`);
    // A default must pass the same checks the run itself applies (see validateOne in script-run.js): a default that
    // cannot be run would make every call that leaves the parameter out fail.
    if (typeof dflt === 'string') {
      const v = dflt.replace(/\r\n?/g, '\n');
      if (v.length > maxLength) return fail(`${where}: default of "${name}" may be at most ${maxLength} characters`);
      if (/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/.test(v)) return fail(`${where}: default of "${name}" contains control characters`);
      const lines = v.split('\n');
      if (lines.length > maxLines) return fail(`${where}: default of "${name}" may have at most ${maxLines} lines`);
      if (linePattern) {
        const re = new RegExp(linePattern);
        if (lines.some(l => l !== '' && !re.test(l))) return fail(`${where}: default of "${name}" has a line with an invalid format`);
      }
    }
    return { ok: true, value: { type: 'text', maxLength, maxLines, ...(linePattern ? { linePattern } : {}), ...common, ...(hash ? { hash } : {}), ...(dflt !== undefined ? { default: dflt as string } : {}) } };
  }
  return fail(`${where}: parameter "${name}" has an unknown type (use string, number, boolean or text)`);
}
