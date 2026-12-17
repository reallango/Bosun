/**
 * The tabs of an `editor` block (spec level 14): grouping, badge counts, the fields a tab holds and the fields a tab must
 * complain about. Kept apart from the component so it can be tested. Pure.
 */
import type { EditorField, EditorSubmit, EditorTab } from './spec-v2';
import { carriesValue, editorFieldVisible, type EditorValues, type RowValue } from './layout';

export interface EditorTabGroup { id: string; label: string; fields: EditorField[] }

/** The tab a field belongs to: its own `tab`, else the first tab. */
export function fieldTab(f: EditorField, tabs: readonly EditorTab[]): string | undefined {
  if (f.tab && tabs.some(t => t.id === f.tab)) return f.tab;
  return tabs[0]?.id;
}

const isEmpty = (v: EditorValues[string] | undefined): boolean => (
  Array.isArray(v)
    ? v.every(x => (typeof x === 'string' ? x.trim() === '' : Object.values(x as Record<string, string>).every(c => String(c ?? '').trim() === '')))
    : String(v ?? '').trim() === ''
);

/** Is the field filled in? A checkbox counts when it is on; a heading and a button never count. */
export function fieldSet(f: EditorField, values: EditorValues): boolean {
  if (!carriesValue(f) || f.transient) return false;
  if (f.input === 'checkbox') return values[f.name] === true;
  return !isEmpty(values[f.name]);
}

/** The fields of each tab, in field order, for the fields that are visible now (headings included). */
export function editorTabGroups(fields: EditorField[], tabs: readonly EditorTab[], values: EditorValues): EditorTabGroup[] {
  return tabs.map(t => ({ id: t.id, label: t.label, fields: fields.filter(f => fieldTab(f, tabs) === t.id && editorFieldVisible(f, values)) }));
}

/** How many fields of each tab are set (the badge after its label). */
export function editorTabBadges(fields: EditorField[], tabs: readonly EditorTab[], values: EditorValues): Record<string, number> {
  const out: Record<string, number> = {};
  for (const t of tabs) out[t.id] = 0;
  for (const f of fields) {
    if (!editorFieldVisible(f, values) || !fieldSet(f, values)) continue;
    const id = fieldTab(f, tabs);
    if (id !== undefined) out[id] += 1;
  }
  return out;
}

/**
 * Is this host path one the scripts call sensitive? It mirrors `sensitive()` in the Docker scripts: the root, a socket,
 * a folder at, inside or around one of `paths`, and a home folder (or a hidden entry in one) under `homes`. Only the
 * text is resolved (no symlinks), so a path reached through a link is not seen here.
 */
export function riskyHostPath(raw: string, paths: readonly string[], homes?: string): boolean {
  const v = String(raw ?? '').trim();
  if (!v.startsWith('/')) return false;
  const parts: string[] = [];
  for (const seg of v.split('/')) {
    if (seg === '' || seg === '.') continue;
    if (seg === '..') { parts.pop(); continue; }
    parts.push(seg);
  }
  if (parts.length === 0) return true;
  const p = `/${parts.join('/')}`;
  if (/(docker|containerd|crio|podman)\.sock$/.test(parts[parts.length - 1].toLowerCase())) return true;
  const around = (root: string, path: string) => path === root || path.startsWith(`${root}/`) || root.startsWith(`${path}/`);
  if (paths.some(r => around(r.replace(/\/+$/, ''), p))) return true;
  if (homes) {
    const first = homes.split('/').filter(Boolean)[0];
    if (first !== undefined && parts[0] === first && (parts.length <= 2 || (parts[2] ?? '').startsWith('.'))) return true;
  }
  return false;
}

/** Normalizes an entry of a `lines`/`pairs` field for comparison with the rule's `except` list. */
const normalized = (x: string): string => String(x ?? '').trim().toLowerCase().replace(/^cap_/, '');

/** Does this field hold an elevated option now? The rule follows the script's own classification (see `EditorField.elevated`). */
export function fieldElevated(f: EditorField, values: EditorValues): boolean {
  const rule = f.elevated;
  if (rule === undefined || !editorFieldVisible(f, values)) return false;
  const v = values[f.name];
  if (rule === true) return fieldSet(f, values);
  if (rule.values) return rule.values.includes(String(v ?? ''));
  const items = Array.isArray(v) ? (v as unknown[]) : [];
  if (rule.except) {
    const safe = new Set(rule.except.map(normalized));
    return items.some(item => { const t = normalized(String(item ?? '')); return t !== '' && !safe.has(t); });
  }
  if (rule.any) {
    const bad = new Set(rule.any.map(normalized));
    const list = Array.isArray(v) ? (v as unknown[]) : String(v ?? '').split(/[\s,]+/);
    return list.some(item => {
      const t = normalized(String(item ?? ''));
      if (t === '') return false;
      if (bad.has(t)) return true;
      const eq = t.indexOf('=');
      return eq > 0 && bad.has(t.slice(eq + 1));
    });
  }
  if (rule.pathColumn) {
    return (items as RowValue[]).some(r => riskyHostPath(String(r?.[rule.pathColumn!] ?? ''), rule.paths ?? [], rule.homes));
  }
  return false;
}

/** The visible fields on which an elevated option is set. */
export function elevatedFields(fields: EditorField[], values: EditorValues): EditorField[] {
  return fields.filter(f => fieldElevated(f, values));
}

/** Is any elevated option set? */
export const elevatedSet = (fields: EditorField[], values: EditorValues): boolean => elevatedFields(fields, values).length > 0;

/**
 * The submits to offer: the danger submit only while an elevated option is set. A plain submit always stays, so a person
 * whose rights do not include the danger action can still submit (the script refuses only what truly needs elevation).
 */
export function visibleSubmits(submits: readonly EditorSubmit[], elevated: boolean): EditorSubmit[] {
  return submits.filter(s => !s.onlyWhenElevated || elevated);
}
