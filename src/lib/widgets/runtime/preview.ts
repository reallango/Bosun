/**
 * The Review panel of an editor on a screen (spec level 14): the command the settings become. It is only a text preview —
 * nothing here is run, and no secret value is written into it (a secret pair and a sealed placeholder show `••••`). Pure.
 */
import { carriesValue, isSecretName, serializeEditor, type EditorValues } from './layout';
import type { EditorField, EditorPreview } from './spec-v2';

const SEALED_PREFIX = 'bosun-sealed:';
const HIDDEN = '••••';

/** One shell argument: bare when it is plainly safe, in single quotes otherwise. */
export function shellQuote(arg: string): string {
  if (arg === '') return "''";
  if (/^[A-Za-z0-9_@%+=:,./-]+$/.test(arg)) return arg;
  return `'${arg.replace(/'/g, "'\\''")}'`;
}

/** The value of a settings line, with secret pairs masked. */
function shownValue(field: EditorField | undefined, value: string): string {
  if (field?.mask === 'secret-names' && field.input === 'pairs') {
    const eq = value.indexOf('=');
    if (eq > 0) {
      const key = value.slice(0, eq);
      if (isSecretName(key) || value.includes(SEALED_PREFIX)) return `${key}=${HIDDEN}`;
    }
  }
  if (value.includes(SEALED_PREFIX)) return HIDDEN;
  return value;
}

/** The arguments a field holds: a string is one argument, a list one per line (empty lines dropped). */
const fieldArgs = (values: EditorValues, name: string): string[] => {
  const v = values[name];
  return (Array.isArray(v) ? (v as unknown[]) : [v]).filter((x): x is string => typeof x === 'string' && x !== '');
};

/** The command line of the settings: `program`, the mapped options, then the fields named in `args` (the image, the command). */
export function previewCommand(preview: EditorPreview, fields: EditorField[], values: EditorValues): string {
  const byKey = new Map(fields.filter(carriesValue).map(f => [f.key ?? f.name, f]));
  const entrypointField = preview.entrypoint ? fields.find(f => f.name === preview.entrypoint) : undefined;
  const entrypointKey = entrypointField ? (entrypointField.key ?? entrypointField.name) : undefined;
  const parts: string[] = [preview.program];
  const entrypoint: string[] = [];
  const valueOf = (line: string): [string, string] => {
    const eq = line.indexOf('=');
    return eq < 0 ? [line, ''] : [line.slice(0, eq), line.slice(eq + 1)];
  };

  for (const line of serializeEditor(fields, values).split('\n')) {
    if (line === '') continue;
    const [key, raw] = valueOf(line);
    if (entrypointKey !== undefined && key === entrypointKey) { entrypoint.push(raw); continue; }
    if (preview.flags && preview.flags[key] !== undefined) {
      if (raw === 'true') parts.push(preview.flags[key]);
      continue;
    }
    const flag = preview.settings?.[key];
    if (!flag) continue;
    const field = byKey.get(key);
    const shown = shownValue(field, raw);
    // The Docker script reads a bare memory number as bytes and appends "m"; the preview says what it will become.
    const value = field?.validate === 'memory' && /^[0-9]+$/.test(shown) ? `${shown}m` : shown;
    parts.push(`${flag}=${shellQuote(value)}`);
  }

  let entrypointWritten = false;
  if (entrypoint.length > 0) parts.push(`--entrypoint=${shellQuote(entrypoint[0])}`);
  for (const name of preview.args ?? []) {
    const field = fields.find(f => f.name === name);
    for (const arg of fieldArgs(values, name)) parts.push(shellQuote(shownValue(field, arg)));
    if (name === preview.image && entrypoint.length > 1) {
      for (const e of entrypoint.slice(1)) parts.push(shellQuote(e));
      entrypointWritten = true;
    }
  }
  if (!entrypointWritten && entrypoint.length > 1) for (const e of entrypoint.slice(1)) parts.push(shellQuote(e));
  return parts.join(' ');
}
