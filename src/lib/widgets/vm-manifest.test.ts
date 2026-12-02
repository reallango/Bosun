import { describe, expect, it } from 'vitest';
import fs from 'fs';
import path from 'path';

/**
 * Parse JSON and fail on a duplicate key. `JSON.parse` silently keeps the last one, which hides a bad merge (for
 * example two `datasets` blocks in the VM manifest). This is a small parser so the test needs no new dependency.
 */
function parseJsonNoDuplicateKeys(text: string): unknown {
  let at = 0;
  const fail = (why: string): never => { throw new Error(`${why} at ${at}`); };
  const ws = () => { while (at < text.length && /\s/.test(text[at])) at++; };
  const string = (): string => {
    if (text[at] !== '"') fail('expected a string');
    at++;
    let out = '';
    while (at < text.length) {
      const ch = text[at++];
      if (ch === '"') return out;
      if (ch !== '\\') { out += ch; continue; }
      const esc = text[at++];
      const simple: Record<string, string> = { '"': '"', '\\': '\\', '/': '/', b: '\b', f: '\f', n: '\n', r: '\r', t: '\t' };
      if (esc === 'u') {
        const hex = text.slice(at, at + 4);
        if (!/^[0-9a-fA-F]{4}$/.test(hex)) fail('bad unicode escape');
        out += String.fromCharCode(parseInt(hex, 16));
        at += 4;
      } else if (simple[esc] !== undefined) out += simple[esc];
      else fail('bad escape');
    }
    return fail('unterminated string');
  };
  const value = (where: string): unknown => {
    ws();
    const ch = text[at];
    if (ch === '{') return object(where);
    if (ch === '[') return array(where);
    if (ch === '"') return string();
    if (text.startsWith('true', at)) { at += 4; return true; }
    if (text.startsWith('false', at)) { at += 5; return false; }
    if (text.startsWith('null', at)) { at += 4; return null; }
    const number = /^-?(0|[1-9]\d*)(\.\d+)?([eE][+-]?\d+)?/.exec(text.slice(at));
    if (!number) fail('expected a value');
    const token = number![0];
    at += token.length;
    return Number(token);
  };
  const object = (where: string): Record<string, unknown> => {
    at++;
    const out: Record<string, unknown> = {};
    const seen = new Set<string>();
    ws();
    if (text[at] === '}') { at++; return out; }
    while (true) {
      ws();
      const key = string();
      if (seen.has(key)) fail(`duplicate key "${key}" in ${where || 'the manifest'}`);
      seen.add(key);
      ws();
      if (text[at++] !== ':') fail('expected :');
      out[key] = value(`${where}/${key}`);
      ws();
      const ch = text[at++];
      if (ch === '}') return out;
      if (ch !== ',') fail('expected ,');
    }
  };
  const array = (where: string): unknown[] => {
    at++;
    const out: unknown[] = [];
    ws();
    if (text[at] === ']') { at++; return out; }
    while (true) {
      out.push(value(`${where}[]`));
      ws();
      const ch = text[at++];
      if (ch === ']') return out;
      if (ch !== ',') fail('expected ,');
    }
  };
  const result = value('');
  ws();
  if (at !== text.length) fail('trailing characters');
  return result;
}

describe('VM widget manifest', () => {
  it('parses without duplicate keys', () => {
    const text = fs.readFileSync(path.join(process.cwd(), 'widgets/vm/manifest.json'), 'utf8');
    const parsed = parseJsonNoDuplicateKeys(text) as { id?: string; widgets?: unknown[] };
    expect(parsed.id).toBe('vm');
    expect(parsed.widgets).toHaveLength(1);
  });

  it('the duplicate check catches a repeated key', () => {
    expect(() => parseJsonNoDuplicateKeys('{"datasets":{},"datasets":{}}')).toThrow(/duplicate key "datasets"/);
  });
});
