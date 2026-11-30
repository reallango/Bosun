import { describe, expect, it } from 'vitest';
import { createRequire } from 'module';
import manifest from '../../../widgets/docker/manifest.json';

const req = createRequire(import.meta.url);
const { validateParamValues } = req('./runtime/script-run.js') as { validateParamValues: (d: unknown, i: unknown) => Record<string, string> };

type Script = { params: Record<string, unknown> };
const scripts = (manifest as unknown as { widgets: { spec: { scripts: Record<string, Script> } }[] }).widgets[0].spec.scripts;
const declared = scripts.reachability_check.params;

describe('reachability_check parameters (as the runtime checks them)', () => {
  it('accept the URLs a gate stores', () => {
    for (const url of ['http://bosun:3042/api/health', 'https://example.com/', 'http://10.0.0.5:8080/health?x=1']) {
      expect(validateParamValues(declared, { container: 'cloudflared', url }).url).toBe(url);
    }
  });
  it('refuse other schemes and whitespace', () => {
    for (const url of ['ftp://x/', 'http://a b/', 'bosun:3042']) {
      expect(() => validateParamValues(declared, { container: 'cloudflared', url })).toThrow();
    }
  });
});

describe('every declared pattern is a JavaScript regex, not a POSIX class', () => {
  it('has no [:class:] in any pattern', () => {
    const bad: string[] = [];
    for (const [id, s] of Object.entries(scripts)) {
      for (const [name, spec] of Object.entries(s.params ?? {})) {
        const pat = (spec as { pattern?: string; linePattern?: string });
        for (const r of [pat.pattern, pat.linePattern]) if (r && /\[:[a-z]+:\]/.test(r)) bad.push(`${id}.${name}`);
      }
    }
    expect(bad).toEqual([]);
  });
});
