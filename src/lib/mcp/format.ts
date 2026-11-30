/** Short, scannable text for tool results, with the structured value alongside it. */
import type { ToolResult } from './types';

export const DEFAULT_MAX_CHARS = 8000;
export const DEFAULT_MAX_ROWS = 50;
/** JSON results get more room than prose; when even that is not enough, whole items are dropped (never bytes). */
export const JSON_MAX_CHARS = 32_000;

export function truncate(text: string, max = DEFAULT_MAX_CHARS): string {
  return text.length <= max ? text : `${text.slice(0, max)}\n… (${text.length - max} more characters; narrow the request to see them)`;
}

/** Keys whose array is the list a tool result is mainly about; the first one present is the one that gets paged. */
const MAIN_LIST_KEYS = [
  'items', 'data', 'rows', 'results', 'tasks', 'definitions', 'instances', 'requests', 'servers',
  'jobs', 'dashboards', 'widgets', 'notifications', 'keys', 'users', 'schedules', 'rules',
];

function stringify(value: unknown): string {
  try {
    return JSON.stringify(value, null, 2);
  } catch {
    return JSON.stringify({ error: 'The result could not be turned into JSON.' }, null, 2);
  }
}

function mainListKey(value: Record<string, unknown>): string | null {
  for (const key of MAIN_LIST_KEYS) if (Array.isArray(value[key])) return key;
  let best: string | null = null;
  let bestLength = -1;
  for (const [key, item] of Object.entries(value)) {
    if (Array.isArray(item) && item.length > bestLength) { best = key; bestLength = item.length; }
  }
  return best;
}

/** The largest n in [0, length] for which `fits(n)` holds; `fits` must stay true as n shrinks. */
function largestFitting(length: number, fits: (n: number) => boolean): number {
  let low = 0;
  let high = length;
  while (low < high) {
    const mid = Math.ceil((low + high) / 2);
    if (fits(mid)) low = mid; else high = mid - 1;
  }
  return low;
}

export interface JsonFitOptions {
  /** Characters allowed; JSON_MAX_CHARS by default. */
  max?: number;
  /** Index of the first item in `data` when the caller paged a longer list. */
  offset?: number;
  /** Number of items in the list before paging, when known (otherwise `data.length`). */
  total?: number;
}

export interface JsonFit {
  /** Valid JSON, never cut in the middle of a value. Carries `truncated`, `total`, `offset`, `limit`, `next_offset`. */
  text: string;
  /** What the text parses to: the data itself when it fits, otherwise the shortened form with the paging fields. */
  value: unknown;
  truncated: boolean;
}

function pageFields(total: number, offset: number, shown: number) {
  return { truncated: offset + shown < total, total, offset, limit: shown, next_offset: offset + shown };
}

function fitList(list: unknown[], max: number, total: number, offset: number): JsonFit {
  const fits = (n: number) => stringify({ ...pageFields(total, offset, n), items: list.slice(0, n) }).length <= max;
  const shown = largestFitting(list.length, fits);
  const value = { ...pageFields(total, offset, shown), items: list.slice(0, shown) };
  return { text: stringify(value), value, truncated: offset + shown < total };
}

function fitObject(value: Record<string, unknown>, max: number, offset: number, total: number): JsonFit {
  const key = mainListKey(value);
  if (key) {
    const list = value[key] as unknown[];
    const other = { ...value };
    delete other[key];
    const fits = (n: number) => stringify({ ...other, ...pageFields(total, offset, n), [key]: list.slice(0, n) }).length <= max;
    const shown = largestFitting(list.length, fits);
    const shortened = { ...other, ...pageFields(total, offset, shown), [key]: list.slice(0, shown) };
    if (stringify(shortened).length <= max) {
      return { text: stringify(shortened), value: shortened, truncated: offset + shown < total };
    }
  }
  // No list to page (or the object is too large even with an empty one): drop whole fields, largest first.
  const kept = { ...value };
  const omitted: string[] = [];
  const metadata = () => ({
    truncated: true,
    note: 'The result was too large; some fields were left out. Request a narrower result or use offset/limit.',
    omitted_keys: omitted,
  });
  while (stringify({ ...kept, ...metadata() }).length > max && Object.keys(kept).length) {
    let largest: string | null = null;
    let size = -1;
    for (const [k, v] of Object.entries(kept)) {
      const length = stringify(v).length;
      if (length > size) { largest = k; size = length; }
    }
    if (largest === null) break;
    delete kept[largest];
    omitted.push(largest);
  }
  const shortened = { ...kept, ...metadata() };
  return { text: stringify(shortened), value: shortened, truncated: true };
}

/**
 * Serialize `data` to JSON within `max` characters (by default JSON_MAX_CHARS). Arrays — top-level or the object's main
 * list — lose whole items, never half an item, and carry `truncated`, `total`, `offset`, `limit` and `next_offset` so a
 * client can fetch the rest with the tool's `offset`/`limit` arguments. A value too large to shrink that way (a huge
 * string, a deeply nested object) makes the object's fields be left out instead.
 */
export function fitJsonText(data: unknown, opts: JsonFitOptions = {}): JsonFit {
  const max = opts.max ?? JSON_MAX_CHARS;
  const offset = Math.max(0, Math.round(opts.offset ?? 0));
  const fits = (value: unknown) => stringify(value).length <= max;
  if (data === null || data === undefined) return { text: 'null', value: null, truncated: false };
  if (Array.isArray(data)) {
    const total = opts.total ?? data.length;
    if (offset === 0 && fits(data)) return { text: stringify(data), value: data, truncated: false };
    return fitList(data, max, total, offset);
  }
  if (typeof data === 'object') {
    const value = data as Record<string, unknown>;
    const key = mainListKey(value);
    const total = opts.total ?? (key ? (value[key] as unknown[]).length : 0);
    if (offset === 0 && fits(value)) return { text: stringify(value), value, truncated: false };
    return fitObject(value, max, offset, total);
  }
  return { text: stringify(data), value: data, truncated: false };
}

export interface PagedValue {
  value: unknown;
  /** Index of the first item in `value` within the whole list. */
  offset: number;
  /** Items in the whole list. */
  total: number;
}

/**
 * Slice a result's main list — the top-level array, or the object's list property (`data`, `items`, ...) — to `limit`
 * rows after `offset`. Other object fields stay; a result without a list is returned unchanged.
 */
export function pageValue(data: unknown, offset: number, limit?: number): PagedValue {
  const start = Math.max(0, Math.round(offset));
  const cut = (list: unknown[]) => {
    const from = Math.min(start, list.length);
    const to = limit === undefined ? list.length : Math.min(list.length, from + Math.max(0, Math.round(limit)));
    return { rows: list.slice(from, to), from };
  };
  if (Array.isArray(data)) {
    const paged = cut(data);
    return { value: paged.rows, offset: paged.from, total: data.length };
  }
  if (data && typeof data === 'object') {
    const obj = data as Record<string, unknown>;
    const key = mainListKey(obj);
    if (key) {
      const paged = cut(obj[key] as unknown[]);
      return { value: { ...obj, [key]: paged.rows }, offset: paged.from, total: (obj[key] as unknown[]).length };
    }
  }
  return { value: data, offset: 0, total: 0 };
}

export function textResult(text: string, structuredContent?: Record<string, unknown>): ToolResult {
  return { content: [{ type: 'text', text }], ...(structuredContent ? { structuredContent } : {}) };
}

export function errorResult(message: string, structuredContent?: Record<string, unknown>): ToolResult {
  return { content: [{ type: 'text', text: message }], ...(structuredContent ? { structuredContent } : {}), isError: true };
}

function shortValue(value: unknown, max = 160): string {
  if (value === null || value === undefined) return '';
  if (typeof value === 'string') return value.length <= max ? value : `${value.slice(0, max)}…`;
  if (typeof value === 'number' || typeof value === 'boolean') return String(value);
  try {
    const json = JSON.stringify(value);
    return json.length <= max ? json : `${json.slice(0, max)}…`;
  } catch {
    return String(value);
  }
}

function rowLine(row: unknown): string {
  if (row && typeof row === 'object' && !Array.isArray(row)) {
    return Object.entries(row as Record<string, unknown>)
      .filter(([, v]) => v !== null && v !== undefined && v !== '')
      .map(([k, v]) => `${k}=${shortValue(v)}`)
      .join(', ');
  }
  return shortValue(row);
}

export interface FormattedData {
  text: string;
  /** What goes into structuredContent: the shown rows, or the object when it is not too large. */
  structured: unknown;
  truncated: boolean;
  total: number | null;
}

/** One line per row for arrays; key: value lines for objects. Large answers are cut with a note. */
export function formatData(data: unknown, opts: { maxRows?: number; maxChars?: number } = {}): FormattedData {
  const maxRows = opts.maxRows ?? DEFAULT_MAX_ROWS;
  const maxChars = opts.maxChars ?? DEFAULT_MAX_CHARS;
  if (data === null || data === undefined) return { text: 'No data.', structured: null, truncated: false, total: null };

  if (Array.isArray(data)) {
    const shown = data.slice(0, maxRows);
    let text = shown.map((row, i) => `${i + 1}. ${rowLine(row)}`).join('\n');
    let truncated = data.length > shown.length;
    if (text.length > maxChars) { text = text.slice(0, maxChars); truncated = true; }
    if (truncated) text += `\n… showing ${shown.length} of ${data.length} rows; narrow the request or use a dataset that returns less.`;
    return { text, structured: shown, truncated, total: data.length };
  }

  if (typeof data === 'object') {
    const entries = Object.entries(data as Record<string, unknown>);
    let text = entries.map(([k, v]) => `${k}: ${shortValue(v)}`).join('\n');
    let truncated = false;
    if (text.length > maxChars) { text = text.slice(0, maxChars); truncated = true; }
    if (truncated) text += '\n… (the object is larger; request a narrower dataset)';
    let structured: unknown = data;
    try {
      if (JSON.stringify(data).length > maxChars * 2) structured = { truncated: true, preview: text };
    } catch { structured = { truncated: true, preview: text }; }
    return { text, structured, truncated, total: null };
  }

  return { text: shortValue(data, maxChars), structured: data, truncated: false, total: null };
}

export interface JobLike {
  id: string;
  status: string;
  steps?: string[];
  percent?: number | null;
  message?: string | null;
  startedAt?: number;
  finishedAt?: number | null;
}

export function formatJob(job: JobLike, maxSteps = 10): string {
  const percent = job.percent === null || job.percent === undefined ? '' : ` (${job.percent}%)`;
  const lines = [`Job ${job.id}: ${job.status}${percent}`];
  if (job.message) lines.push(`message: ${job.message}`);
  const steps = job.steps ?? [];
  if (steps.length) {
    lines.push(`steps (last ${Math.min(steps.length, maxSteps)}):`);
    for (const step of steps.slice(-maxSteps)) lines.push(`  - ${step}`);
  } else {
    lines.push('steps: none yet');
  }
  return lines.join('\n');
}

export function formatAccessRequest(r: {
  id: string; kind: string; status: string; summary?: string; permission_label?: string; server_name?: string | null;
  decided_by?: string | null; decision_note?: string | null; expires_at?: string; result?: unknown;
}): string {
  const lines = [`Request ${r.id}: ${r.status} (${r.kind})`];
  if (r.summary) lines.push(`what: ${r.summary}`);
  if (r.permission_label) lines.push(`permission: ${r.permission_label}`);
  if (r.server_name) lines.push(`server: ${r.server_name}`);
  if (r.expires_at) lines.push(`expires: ${r.expires_at}`);
  if (r.decided_by) lines.push(`decided by: ${r.decided_by}${r.decision_note ? ` — ${r.decision_note}` : ''}`);
  if (r.result !== undefined && r.result !== null) lines.push(`result: ${shortValue(r.result, 500)}`);
  return lines.join('\n');
}
