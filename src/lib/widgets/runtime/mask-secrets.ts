/**
 * Hide the values of secret-looking settings in text that is shown to people: environment lists, `.env` text, command lines and
 * compose files. Names follow the same rule as editor fields with `mask: "secret-names"` (`isSecretName`), plus names ending in
 * "key" (MASTER_KEY). A value that is only a variable reference (`${TOKEN}`, `$TOKEN`) is not a secret and stays as it is.
 * A `Replacer` decides what stands in place of a value (by default `MASK`).
 */
import { isSecretName } from './layout';

export const MASK = '********';

/** What to show instead of a secret value; `name` is the variable or flag name. */
export type Replacer = (value: string, name: string) => string;

const defaultReplace: Replacer = () => MASK;

/** True when a name is secret-looking. */
export function isSecretKey(name: string): boolean {
  return isSecretName(name) || /key$/i.test(name);
}

const isReference = (v: string) => /^\$(\{[A-Za-z_][A-Za-z0-9_]*(:?[-?+][^}]*)?\}|[A-Za-z_][A-Za-z0-9_]*)$/.test(v);

/** Replace the value unless it is empty or a variable reference; quotes around the value are kept. */
function hide(value: string, name: string, replace: Replacer): string {
  const q = /^(["'])(.*)\1$/s.exec(value);
  const inner = q ? q[2] : value;
  if (inner === '' || isReference(inner)) return value;
  const r = replace(inner, name);
  return q ? `${q[1]}${r}${q[1]}` : r;
}

/** `KEY=value` with a secret KEY gets its value hidden; anything else is returned unchanged. */
function hidePair(s: string, replace: Replacer): string {
  const eq = s.indexOf('=');
  if (eq <= 0) return s;
  const name = s.slice(0, eq);
  if (!/^[A-Za-z_][A-Za-z0-9_.-]*$/.test(name) || !isSecretKey(name)) return s;
  return `${name}=${hide(s.slice(eq + 1), name, replace)}`;
}

/** ["A=1", "API_TOKEN=abc"] -> ["A=1", "API_TOKEN=********"]. */
export function maskEnvList(env: string[], replace: Replacer = defaultReplace): string[] {
  return env.map(e => (typeof e === 'string' ? hidePair(e, replace) : e));
}

/** `.env` text: `KEY=value`, `export KEY=value` and indented lines. Comments, blank lines and line endings stay as they were. */
export function maskEnvText(text: string, replace: Replacer = defaultReplace): string {
  return text.replace(/^([ \t]*(?:export[ \t]+)?)([^\r\n#=\s][^\r\n=]*=[^\r\n]*)$/gm, (_m, lead: string, pair: string) => lead + hidePair(pair, replace));
}

const flagName = (s: string) => (/^--?[A-Za-z][A-Za-z0-9_.-]*$/.test(s) ? s.replace(/^-+/, '') : null);

/** Command arguments: `--token abc`, `--token=abc` and `KEY=value` elements. */
export function maskArgs(args: string[], replace: Replacer = defaultReplace): string[] {
  const out: string[] = [];
  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    if (typeof a !== 'string') { out.push(a); continue; }
    const eq = a.indexOf('=');
    const flag = flagName(eq > 0 ? a.slice(0, eq) : a);
    if (flag !== null && eq > 0) {
      out.push(isSecretKey(flag) ? `${a.slice(0, eq)}=${hide(a.slice(eq + 1), flag, replace)}` : a);
    } else if (flag !== null) {
      out.push(a);
      const next = args[i + 1];
      if (isSecretKey(flag) && typeof next === 'string' && !next.startsWith('-')) { out.push(hide(next, flag, replace)); i++; }
    } else {
      out.push(hidePair(a, replace));
    }
  }
  return out;
}

/** A command line string, with the same rules as maskArgs; spacing and quoting stay as they were. */
export function maskCommandLine(cmd: string, replace: Replacer = defaultReplace): string {
  const parts = cmd.split(/(\s+)/); // words at even positions, whitespace at odd ones
  const words = parts.filter((_, i) => i % 2 === 0);
  const masked = maskArgs(words.map(w => w), replace);
  return parts.map((p, i) => (i % 2 === 0 ? masked[i / 2] : p)).join('');
}

/** Compose YAML text, line by line: environment entries in list and map form, and `command:` / `entrypoint:` strings. */
export function maskComposeText(yaml: string, replace: Replacer = defaultReplace): string {
  return yaml.split(/(\r?\n)/).map((line, i) => {
    if (i % 2 === 1) return line;
    let m = /^(\s*(?:command|entrypoint):[ \t]*)(\S.*)$/.exec(line);
    if (m && !/^[[{|>]/.test(m[2])) {
      const q = /^(["'])(.*)\1$/.exec(m[2]);
      return m[1] + (q ? q[1] + maskCommandLine(q[2], replace) + q[1] : maskCommandLine(m[2], replace));
    }
    m = /^(\s*-[ \t]+)(["']?)([^"'\s][^"'=]*=.*?)\2([ \t]*(?:#.*)?)$/.exec(line);
    if (m) return m[1] + m[2] + hidePair(m[3], replace) + m[2] + m[4];
    m = /^(\s*)(["']?)([A-Za-z_][A-Za-z0-9_.-]*)\2(:[ \t]+)(.*?)([ \t]+#.*)?$/.exec(line);
    if (m && isSecretKey(m[3]) && m[5] !== '' && !/^[[{|>&*!]/.test(m[5])) {
      return m[1] + m[2] + m[3] + m[2] + m[4] + hide(m[5], m[3], replace) + (m[6] ?? '');
    }
    return line;
  }).join('');
}
