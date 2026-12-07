/**
 * Checks an editor's boxes before the form is sent (spec level 14): the plain messages the renderer shows under a field.
 * The checks are small and fixed (a manifest names one; it cannot supply a regular expression), so nothing a package
 * writes here reaches the browser as code. Pure.
 */
import type { EditorField, EditorValidator, RowColumn } from './spec-v2';
import { editorFieldVisible, type EditorValues, type RowValue } from './layout';
import { yamlProblems } from './yaml';

const MEMORY_RE = /^[0-9]+[bkmgBKMG]?$/;
const CPUS_RE = /^[0-9]+(\.[0-9]+)?$/;
const WHOLE_RE = /^[0-9]{1,9}$/;
const DURATION_RE = /^[0-9]+(ns|us|ms|s|m|h)$/;

/** The message of one check, or null when the value passes. An empty value passes (use `required` for that). */
export function validateValue(kind: EditorValidator, raw: string): string | null {
  const v = raw.trim();
  if (v === '') return null;
  switch (kind) {
    case 'memory': return MEMORY_RE.test(v) ? null : 'Use a size such as 512m or 2g.';
    case 'cpus': return CPUS_RE.test(v) ? null : 'Use a number such as 1.5.';
    case 'port': {
      if (!/^[0-9]+$/.test(v)) return 'Use a port number from 1 to 65535.';
      const n = Number(v);
      return n >= 1 && n <= 65535 ? null : 'Use a port number from 1 to 65535.';
    }
    case 'duration': return DURATION_RE.test(v) ? null : 'Use a duration such as 30s or 1m.';
    case 'number': return WHOLE_RE.test(v) ? null : 'Use a whole number (up to 9 digits).';
    case 'yaml': {
      const problems = yamlProblems(v);
      return problems.length ? `Line ${problems[0].line}: ${problems[0].message}` : null;
    }
  }
}

/** The problems of one column of a row, or null. */
export function columnProblem(column: RowColumn, row: RowValue): string | null {
  if (!column.validate) return null;
  return validateValue(column.validate, String(row[column.name] ?? ''));
}

/** The problems of one field (its own value, or the first bad cell of a rows field), or null. */
export function fieldProblem(field: EditorField, values: EditorValues): string | null {
  const v = values[field.name];
  if (field.input === 'rows') {
    const rows = Array.isArray(v) ? (v as RowValue[]) : [];
    for (let i = 0; i < rows.length; i += 1) {
      for (const column of field.columns ?? []) {
        const problem = columnProblem(column, rows[i]);
        if (problem) return `Row ${i + 1}, ${column.label}: ${problem}`;
      }
    }
    return null;
  }
  if (!field.validate) return null;
  if (field.input === 'textarea') return field.validate === 'yaml' ? validateValue('yaml', String(v ?? '')) : null;
  if (field.input === 'lines' || field.input === 'pairs') return null;
  return validateValue(field.validate, String(v ?? ''));
}

export interface EditorProblem { name: string; label: string; message: string }

/** The problems of the fields that are visible now, in field order (one per field at most). */
export function editorProblems(fields: EditorField[], values: EditorValues): EditorProblem[] {
  const out: EditorProblem[] = [];
  for (const f of fields) {
    if (f.input === 'heading' || f.input === 'button' || f.input === 'catalog' || !editorFieldVisible(f, values)) continue;
    const message = fieldProblem(f, values);
    if (message) out.push({ name: f.name, label: f.label, message });
  }
  return out;
}
