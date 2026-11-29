/**
 * Small helpers for the editor's easier data entry (spec level 14): a container name that follows the image, the pairs
 * read from a pasted `.env`, the host ports a list of containers already publishes and the suggestions a dataset offers.
 * Pure — no secret value is ever read here beyond comparing a key with `isSecretName`.
 */
import { getPath } from './spec';
import { isSecretName, type ViewContext } from './layout';

const SEALED_PREFIX = 'bosun-sealed:';

/**
 * A container name from an image reference: the last part of the path, without the tag or digest, lowercased and with
 * anything a container name cannot hold replaced by `-`. `docker.io/library/Postgres:16` -> `postgres`.
 */
export function nameFromImage(image: string): string {
  let ref = String(image ?? '').trim();
  if (!ref) return '';
  const digest = ref.indexOf('@');
  if (digest >= 0) ref = ref.slice(0, digest);
  const slash = ref.lastIndexOf('/');
  const colon = ref.lastIndexOf(':');
  if (colon > slash) ref = ref.slice(0, colon);
  ref = ref.slice(ref.lastIndexOf('/') + 1);
  ref = ref.toLowerCase().replace(/[^a-z0-9_.-]+/g, '-').replace(/^[^a-z0-9]+/, '').replace(/-+$/, '');
  return ref.slice(0, 63);
}

/** The `KEY=value` pairs of a pasted `.env` text; comments, blank lines and a leading `export` are dropped. */
export function parseEnvText(text: string): string[] {
  const out: string[] = [];
  for (const raw of String(text ?? '').split(/\r?\n/)) {
    let line = raw.trim();
    if (line === '' || line.startsWith('#')) continue;
    if (/^export\s+/i.test(line)) line = line.replace(/^export\s+/i, '');
    const eq = line.indexOf('=');
    if (eq <= 0) continue;
    const key = line.slice(0, eq).trim();
    if (!/^[A-Za-z_][A-Za-z0-9_.-]*$/.test(key)) continue;
    out.push(`${key}=${envValue(line.slice(eq + 1))}`);
  }
  return out;
}

/** A value without the quotes around it (`"a b"` -> `a b`); inner escapes are left alone. */
function envValue(raw: string): string {
  const v = raw.trim();
  if (v.length >= 2 && ((v.startsWith('"') && v.endsWith('"')) || (v.startsWith("'") && v.endsWith("'")))) return v.slice(1, -1);
  return v;
}

/**
 * The pairs of a field after a paste: a pasted key replaces the same key in place, and new keys are added at the end.
 * Everything the person typed before is kept.
 */
export function mergeEnvRows(existing: string[], pasted: string[]): string[] {
  const keyOf = (line: string): string => { const i = line.indexOf('='); return i < 0 ? line : line.slice(0, i); };
  const byKey = new Map(pasted.map(p => [keyOf(p), p]));
  const out = existing.map(line => byKey.get(keyOf(line).trim()) ?? line);
  const seen = new Set(out.map(l => keyOf(l).trim()));
  for (const p of pasted) { if (!seen.has(keyOf(p))) { out.push(p); seen.add(keyOf(p)); } }
  return out;
}

/** Is this pair's value hidden on screen (a secret name, or a sealed placeholder)? */
export const hiddenPair = (key: string, value: string): boolean => isSecretName(key) || value.startsWith(SEALED_PREFIX);

/**
 * The host ports a list of containers already publishes, mapped to the container that publishes them. Each item's
 * `value` may be a `docker ps` Ports text (`0.0.0.0:8080->80/tcp`), a number, or a list of either.
 */
export function publishedPorts(list: unknown, valueField?: string): Map<number, string> {
  const out = new Map<number, string>();
  if (!Array.isArray(list)) return out;
  for (const item of list) {
    if (!item || typeof item !== 'object') continue;
    const row = item as Record<string, unknown>;
    const name = String(row.name ?? row.Names ?? row.container ?? '').replace(/^\//, '').trim();
    const raw = valueField ? row[valueField] : row.ports;
    const texts = Array.isArray(raw) ? raw : [raw];
    for (const text of texts) {
      if (text === undefined || text === null) continue;
      if (typeof text === 'number') { if (text > 0) out.set(text, name); continue; }
      const s = String(text);
      if (/^[0-9]+$/.test(s)) { out.set(Number(s), name); continue; }
      for (const part of s.split(',')) {
        const m = /:([0-9]+)(?:-[0-9]+)?->/.exec(part);
        if (m) { const port = Number(m[1]); if (port > 0) out.set(port, name); }
      }
    }
  }
  return out;
}

/** The suggestions a `suggest` key offers from the context (`path` to a list, `value` the field of each item). */
export function suggestValues(suggest: { path: string; value: string } | undefined, ctx: ViewContext): string[] {
  if (!suggest) return [];
  const list = getPath(ctx, suggest.path);
  if (!Array.isArray(list)) return [];
  return list.map(item => String((item && typeof item === 'object' ? (item as Record<string, unknown>)[suggest.value] : item) ?? '')).filter(Boolean);
}
