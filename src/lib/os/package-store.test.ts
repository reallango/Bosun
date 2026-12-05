import { describe, it, expect, vi, beforeEach } from 'vitest';
import fs from 'fs';
import path from 'path';

const db = vi.hoisted(() => {
  const rows = new Map<string, Record<string, unknown>>();
  const servers: { id: string; name: string; platform: string }[] = [];
  const batches: { sql: string; params?: unknown[] }[][] = [];
  const columns = ['id', 'name', 'version', 'description', 'author', 'source', 'source_ref', 'source_repo', 'manifest', 'files', 'protected', 'installed_by', 'content_hash', 'installed_at', 'updated_at'];
  const result = (list: Record<string, unknown>[]) => ({ columns, values: list.map(r => columns.map(c => r[c] ?? null)) });
  const rqlite = {
    async query(sql: string, params: unknown[] = []) {
      if (sql.includes('FROM servers')) {
        const list = servers.filter(s => s.platform === String(params[0]));
        return { columns: ['id', 'name'], values: list.map(s => [s.id, s.name]) };
      }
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
  return { rows, servers, batches, rqlite };
});

vi.mock('@/lib/db/rqlite-client', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/db/rqlite-client')>();
  return { ...actual, rqlite: db.rqlite };
});

import { installOsPackage, removeOsPackage, OsPackageError } from './package-store';

const linuxManifest = (): Record<string, unknown> =>
  JSON.parse(fs.readFileSync(path.join(process.cwd(), 'os', 'linux', 'os.json'), 'utf8'));

/** The text files of the built-in Linux package (provision/*.sh and the rest), which an upload of it must carry. */
function linuxFiles(): Record<string, string> {
  const out: Record<string, string> = {};
  const root = path.join(process.cwd(), 'os', 'linux');
  const walk = (rel: string) => {
    for (const e of fs.readdirSync(path.join(root, rel), { withFileTypes: true })) {
      const r = rel ? `${rel}/${e.name}` : e.name;
      if (e.isDirectory()) walk(r); else if (r !== 'os.json') out[r] = fs.readFileSync(path.join(root, r), 'utf8');
    }
  };
  walk('');
  return out;
}

// A third-party package may only name the canonical normalizer (phase 4).
const freebsdManifest = (version = '2.0.0') => {
  const m = linuxManifest();
  return { ...m, id: 'freebsd', name: 'FreeBSD', version, collector: { ...(m.collector as object), normalizer: 'canonical' } };
};

function stored(id: string, manifest: Record<string, unknown>, opts: { source?: string; protected?: number } = {}) {
  db.rows.set(id, {
    id, name: manifest.name, version: manifest.version, description: '', author: '',
    source: opts.source ?? 'upload', source_ref: null, source_repo: null, manifest: JSON.stringify(manifest),
    files: '{}', protected: opts.protected ?? 0, installed_by: 'u1', content_hash: 'h', installed_at: 'then', updated_at: 'then',
  });
}

beforeEach(() => {
  db.rows.clear();
  db.servers.length = 0;
  db.batches.length = 0;
});

describe('OS package protections', () => {
  it('refuses to remove a protected built-in with a clear 409', async () => {
    stored('linux', linuxManifest(), { source: 'bundled', protected: 1 });
    await expect(removeOsPackage('linux')).rejects.toMatchObject({ status: 409, code: 'PROTECTED' });
    expect(db.rows.has('linux')).toBe(true);
  });

  it('refuses an upload at or below the image version (the floor)', async () => {
    // An upload may only name the canonical normalizer (phase 4), so the floor is what is under test here.
    const base = linuxManifest() as { collector: object };
    const canonical = { ...base.collector, normalizer: 'canonical' };
    const manifest = { ...base, version: '1.0.0', collector: canonical };
    await expect(installOsPackage({ manifest: manifest as never, files: linuxFiles(), source: 'upload' }))
      .rejects.toMatchObject({ status: 409, code: 'VERSION_FLOOR' });
    const newer = { ...base, version: '1.0.1', collector: canonical };
    const result = await installOsPackage({ manifest: newer as never, files: linuxFiles(), source: 'upload' });
    expect(result.version).toBe('1.0.1');
    expect(result.protected).toBe(true);
  });

  it('lists the servers that use a third-party package and refuses unless forced', async () => {
    stored('freebsd', freebsdManifest());
    db.servers.push({ id: 's1', name: 'web-1', platform: 'freebsd' }, { id: 's2', name: 'web-2', platform: 'freebsd' });
    const err = await removeOsPackage('freebsd').catch(e => e);
    expect(err).toBeInstanceOf(OsPackageError);
    expect(err.status).toBe(409);
    expect(err.code).toBe('IN_USE');
    expect(err.message).toContain('web-1, web-2');
    expect(db.rows.has('freebsd')).toBe(true);

    const result = await removeOsPackage('freebsd', { force: true });
    expect(result.servers.map(s => s.name)).toEqual(['web-1', 'web-2']);
    expect(db.rows.has('freebsd')).toBe(false);
    expect(db.batches.flat().some(s => /INSERT INTO os_package_history/.test(s.sql))).toBe(true);
  });

  it('removes a third-party package nobody uses', async () => {
    stored('freebsd', freebsdManifest());
    await removeOsPackage('freebsd');
    expect(db.rows.has('freebsd')).toBe(false);
  });
});
