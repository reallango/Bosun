import { describe, it, expect } from 'vitest';
import { readBundledPackages } from './bundled';
import { HISTORY_KEEP, historyStatements, parseHistoryRow } from './package-history';
import { manifestToJson, validateManifest } from './package-manifest';
import { reservedPackageNames } from './system-packages';

const sample = readBundledPackages().packages[0];
const find = (stmts: { sql: string; params: unknown[] }[], re: RegExp) => stmts.find(x => re.test(x.sql))!;

describe('historyStatements', () => {
  it('saves the version being replaced with its manifest, files and origin', () => {
    const stmts = historyStatements(
      { id: sample.manifest.id, version: '1.2.3', manifest: sample.manifest, source: 'bundled', sourceRef: null },
      sample.files,
    );
    const insert = find(stmts, /INSERT INTO widget_package_history/);
    expect(insert.params[1]).toBe(sample.manifest.id);
    expect(insert.params[2]).toBe('1.2.3');
    expect(JSON.parse(String(insert.params[3]))).toEqual(manifestToJson(sample.manifest));
    expect(JSON.parse(String(insert.params[4]))).toEqual(sample.files);
    expect(insert.params[5]).toBe('bundled');
    expect(insert.params[6]).toBeNull();
  });

  it(`prunes to the last ${HISTORY_KEEP} versions`, () => {
    const stmts = historyStatements(
      { id: 'alpha', version: '1.0.0', manifest: sample.manifest, source: 'github', sourceRef: 'dev' },
      {},
    );
    expect(HISTORY_KEEP).toBe(3);
    const prune = find(stmts, new RegExp(`LIMIT ${HISTORY_KEEP}`));
    expect(prune.params).toEqual(['alpha', 'alpha']);
    const insert = find(stmts, /INSERT INTO widget_package_history/);
    expect(insert.params[5]).toBe('github');
    expect(insert.params[6]).toBe('dev');
  });

  it('replaces a saved copy of the same version first, so re-installs cannot push older versions out', () => {
    const stmts = historyStatements(
      { id: 'alpha', version: '1.0.0', manifest: sample.manifest, source: 'bundled', sourceRef: null },
      {},
    );
    const sqls = stmts.map(x => x.sql);
    const dedupe = sqls.findIndex(q => /^DELETE FROM widget_package_history WHERE package_id = \? AND version = \?$/.test(q));
    expect(dedupe).toBeGreaterThanOrEqual(0);
    expect(stmts[dedupe].params).toEqual(['alpha', '1.0.0']);
    expect(dedupe).toBeLessThan(sqls.findIndex(q => /INSERT INTO/.test(q)));
  });
});

describe('a history row round-trips like an installed package', () => {
  const { types, ids } = reservedPackageNames();
  for (const { manifest, files } of readBundledPackages().packages) {
    it(`${manifest.id} ${manifest.version}`, () => {
      const row = {
        package_id: manifest.id, version: manifest.version,
        manifest: JSON.stringify(manifestToJson(manifest)), files: JSON.stringify(files),
        source: 'bundled', source_ref: null, replaced_at: '2026-01-01 00:00:00',
      };
      const parsed = parseHistoryRow(row);
      expect(parsed).not.toBeNull();
      const again = validateManifest(JSON.parse(JSON.stringify(manifestToJson(parsed!.manifest))), { reservedTypes: types, reservedIds: ids });
      expect(again.ok ? 'ok' : (again as { error: string }).error).toBe('ok');
      if (again.ok) expect(JSON.stringify(manifestToJson(again.value))).toBe(JSON.stringify(manifestToJson(manifest)));
      expect(parsed!.files).toEqual(files);
      expect(parsed!.source).toBe('bundled');
    });
  }

  it('refuses a row whose manifest is not valid', () => {
    expect(parseHistoryRow({ manifest: '{"id":"Bad Id"}', files: '{}', source: 'bundled' })).toBeNull();
    expect(parseHistoryRow({ manifest: 'not json', files: '{}', source: 'bundled' })).toBeNull();
  });
});
