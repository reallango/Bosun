import { describe, it, expect, vi, beforeEach } from 'vitest';
import fs from 'fs';
import path from 'path';

interface Row {
  id: string; name: string; version: string; description: string; author: string;
  source: string; source_ref: string | null; source_repo: string | null;
  manifest: string; files: string; protected: number; installed_by: string | null;
  content_hash: string; installed_at: string; updated_at: string;
}

const db = vi.hoisted(() => {
  const rows = new Map<string, Record<string, unknown>>();
  const batches: { sql: string; params?: unknown[] }[][] = [];
  const columns = ['id', 'name', 'version', 'description', 'author', 'source', 'source_ref', 'source_repo', 'manifest', 'files', 'protected', 'installed_by', 'content_hash', 'installed_at', 'updated_at'];
  const result = (list: Record<string, unknown>[]) => ({ columns, values: list.map(r => columns.map(c => r[c] ?? null)) });
  const rqlite = {
    async query(sql: string, params: unknown[] = []) {
      if (sql.includes('FROM os_packages')) {
        if (sql.includes('WHERE id = ?')) {
          const row = rows.get(String(params[0]));
          return result(row ? [row] : []);
        }
        return result(Array.from(rows.values()));
      }
      return { columns: [], values: [] };
    },
    async executeBatch(stmts: { sql: string; params?: unknown[] }[]) {
      batches.push(stmts);
      for (const stmt of stmts) {
        const p = stmt.params ?? [];
        if (/^\s*INSERT INTO os_packages/.test(stmt.sql)) {
          const [id, name, version, description, author, source, sourceRef, sourceRepo, manifest, files, protectedFlag, installedBy, contentHash] = p;
          rows.set(String(id), {
            id, name, version, description, author, source, source_ref: sourceRef, source_repo: sourceRepo,
            manifest, files, protected: protectedFlag, installed_by: installedBy, content_hash: contentHash,
            installed_at: 'now', updated_at: 'now',
          });
        } else if (/^\s*DELETE FROM os_packages WHERE id = \?/.test(stmt.sql)) {
          rows.delete(String(p[0]));
        }
      }
    },
    async getStatus() { return { store: { raft: { state: 'Leader' } } }; },
  };
  return { rows, batches, rqlite, cluster: { minimum: 1 } };
});

vi.mock('@/lib/db/rqlite-client', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/db/rqlite-client')>();
  return { ...actual, rqlite: db.rqlite };
});
vi.mock('./cluster-level', () => ({ osClusterState: async () => ({ nodes: [], minimum: db.cluster.minimum }) }));

import { seedBundledOsPackages } from './bundled-seed';
import { loadImageOsPackages } from './loader';

const linuxManifest = (version: string) => {
  const m = JSON.parse(fs.readFileSync(path.join(process.cwd(), 'os', 'linux', 'os.json'), 'utf8'));
  return { ...m, version };
};

function storedRow(id: string, version: string, source: string): Record<string, unknown> {
  const base = id === 'linux' ? linuxManifest(version) : { ...linuxManifest(version), id, name: 'Windows', family: 'powershell' };
  // Only bundled first-party packages may name linux-proc/windows-cim (phase 4); an upload uses the canonical one.
  const m = source === 'bundled' ? base : { ...base, collector: { ...base.collector, normalizer: 'canonical' } };
  return {
    id, name: m.name, version, description: '', author: '', source,
    source_ref: null, source_repo: null, manifest: JSON.stringify(m), files: '{}', protected: 1,
    installed_by: null, content_hash: `${id}-${version}`, installed_at: 'then', updated_at: 'then',
  };
}

const installed = (id: string) => db.rows.get(id) as Row | undefined;

beforeEach(() => {
  db.rows.clear();
  db.batches.length = 0;
  db.cluster.minimum = 1;
});

describe('seedBundledOsPackages against rqlite', () => {
  it('installs every built-in into an empty database as protected bundled packages', async () => {
    db.cluster.minimum = 4;
    await seedBundledOsPackages();
    expect(Array.from(db.rows.keys()).sort()).toEqual(['freebsd', 'linux', 'unraid', 'windows']);
    for (const row of Array.from(db.rows.values())) {
      expect(row.source).toBe('bundled');
      expect(row.protected).toBe(1);
      expect(row.version).toBe(row.id === 'freebsd' ? '1.3.2' : row.id === 'unraid' ? '1.0.0' : '1.1.0');
    }
    expect(db.batches).toHaveLength(4);
  });

  it('defers the extends package while the cluster is at OS level 3', async () => {
    db.cluster.minimum = 3;
    await seedBundledOsPackages();
    expect(Array.from(db.rows.keys()).sort()).toEqual(['freebsd', 'linux', 'windows']);
  });

  it('upgrades an older bundled package and records the replaced version', async () => {
    db.rows.set('linux', storedRow('linux', '0.9.0', 'bundled'));
    await seedBundledOsPackages();
    expect(installed('linux')?.version).toBe('1.1.0');
    const history = db.batches.flat().some(s => /INSERT INTO os_package_history/.test(s.sql));
    expect(history).toBe(true);
  });

  it('never downgrades a bundled package that is newer than the image', async () => {
    db.rows.set('linux', storedRow('linux', '2.0.0', 'bundled'));
    await seedBundledOsPackages();
    expect(installed('linux')?.version).toBe('2.0.0');
  });

  it('leaves an admin upload alone and still installs the missing built-in', async () => {
    db.rows.set('linux', storedRow('linux', '2.0.0', 'upload'));
    await seedBundledOsPackages();
    expect(installed('linux')?.version).toBe('2.0.0');
    expect(installed('linux')?.source).toBe('upload');
    expect(installed('windows')?.source).toBe('bundled');
  });

  it('refreshes an equal-version bundled package whose stored content hash differs', async () => {
    const stale = storedRow('linux', '1.1.0', 'bundled');
    stale.content_hash = 'stale';
    db.rows.set('linux', stale);
    await seedBundledOsPackages();
    expect(installed('linux')?.version).toBe('1.1.0');
    expect(installed('linux')?.content_hash).toBe(loadImageOsPackages().find(p => p.id === 'linux')!.contentHash);
    expect(db.batches.flat().some(s => /INSERT INTO os_package_history/.test(s.sql))).toBe(true);
  });

  it('leaves an equal-version admin upload with a different hash alone', async () => {
    const upload = storedRow('linux', '1.1.0', 'upload');
    upload.content_hash = 'stale';
    db.rows.set('linux', upload);
    await seedBundledOsPackages();
    expect(installed('linux')?.content_hash).toBe('stale');
    expect(installed('linux')?.source).toBe('upload');
  });

  it('defers everything while the cluster minimum is below the needed level', async () => {
    db.cluster.minimum = 0;
    await seedBundledOsPackages();
    expect(db.rows.size).toBe(0);
    expect(db.batches).toHaveLength(0);
  });
});
