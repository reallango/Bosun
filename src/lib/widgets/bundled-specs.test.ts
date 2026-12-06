import { describe, expect, it } from 'vitest';
import fs from 'fs';
import path from 'path';
import { catalogIds, readBundledPackages, widgetsDir } from './bundled';

/**
 * The parsed specs of every package in `widgets/`, recorded before level 26. A package that does not use the new
 * keys must parse exactly as it did, apart from the derived fields listed in `withoutDerived`.
 */
const fixture: Record<string, { type: string; spec: Record<string, unknown> }[]> = JSON.parse(
  fs.readFileSync(path.join(process.cwd(), 'src/lib/widgets/__fixtures__/bundled-specs.json'), 'utf8'),
);

/** The level 26 fields the parser adds to the old linux/windows form; the old aliases stay on the parsed spec. */
function withoutDerived(spec: Record<string, unknown>): Record<string, unknown> {
  const out = JSON.parse(JSON.stringify(spec)) as Record<string, any>;
  for (const script of Object.values(out.scripts ?? {})) delete (script as Record<string, unknown>).files;
  for (const action of out.actions ?? []) delete (action as Record<string, unknown>).commands;
  if (out.data && typeof out.data === 'object') delete out.data.commands;
  return out;
}

describe('bundled packages parse as they did before level 26', () => {
  const { packages, errors } = readBundledPackages(widgetsDir(), catalogIds());
  expect(errors).toEqual([]);

  for (const { manifest } of packages) {
    it(`${manifest.id} ${manifest.version}`, () => {
      const expected = fixture[manifest.id];
      expect(expected).toBeDefined();
      expect(manifest.widgets.map(w => ({ type: w.type, spec: withoutDerived(w.spec as unknown as Record<string, unknown>) }))).toEqual(expected);
    });
  }
});
