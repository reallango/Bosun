/**
 * The tabs of an `editor` block (spec level 14): grouping, badge counts, the fields a tab holds and the fields a tab must
 * complain about. Kept apart from the component so it can be tested. Pure.
 */
import type { EditorField, EditorSubmit, EditorTab } from './spec-v2';
import { carriesValue, editorFieldVisible, type EditorValues } from './layout';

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

/** The fields on which an elevated option is set (their `warn` text shows, and the danger submit replaces the plain one). */
export function elevatedFields(fields: EditorField[], values: EditorValues): EditorField[] {
  return fields.filter(f => f.elevated === true && editorFieldVisible(f, values) && fieldSet(f, values));
}

/** Is any elevated option set? */
export const elevatedSet = (fields: EditorField[], values: EditorValues): boolean => elevatedFields(fields, values).length > 0;

/** The submits to offer: a danger submit appears only with an elevated option set, and the plain one steps aside for it. */
export function visibleSubmits(submits: readonly EditorSubmit[], elevated: boolean): EditorSubmit[] {
  return submits.filter(s => (!s.onlyWhenElevated || elevated) && (!s.hideWhenElevated || !elevated));
}
