/**
 * The runtime image only copies the files `poller.js` and `ws-server.js` load at runtime. A new `require()` (or a new
 * file behind an existing one) that is not in a `COPY --from=builder` line of the runtime stage fails here instead of
 * in production, where the process would crash with MODULE_NOT_FOUND. The earlier OS-package phases kept creating
 * copy-list conflicts; this test makes the list a checked closure.
 */
import { describe, it, expect } from 'vitest';
import fs from 'fs';
import path from 'path';

const root = process.cwd();

function resolveRelative(fromFile: string, specifier: string): string | null | undefined {
  if (!specifier.startsWith('.')) return null;
  const base = path.resolve(path.dirname(fromFile), specifier);
  for (const candidate of [base, `${base}.js`, `${base}.json`, path.join(base, 'index.js')]) {
    try { if (fs.statSync(candidate).isFile()) return candidate; } catch { /* try the next form */ }
  }
  return undefined;
}

/** Every relative require() reachable from the two entry points, recursively. */
function requireClosure(): { files: Set<string>; missing: { from: string; specifier: string }[] } {
  const files = new Set<string>();
  const missing: { from: string; specifier: string }[] = [];
  const queue = [path.join(root, 'poller.js'), path.join(root, 'ws-server.js')];
  while (queue.length) {
    const file = queue.pop()!;
    if (files.has(file)) continue;
    files.add(file);
    if (!file.endsWith('.js')) continue;
    const code = fs.readFileSync(file, 'utf8')
      .replace(/\/\*[\s\S]*?\*\//g, '')
      .replace(/\/\/[^\n]*/g, '');
    const re = /require\(\s*['"]([^'"]+)['"]\s*\)/g;
    let match: RegExpExecArray | null;
    while ((match = re.exec(code))) {
      const resolved = resolveRelative(file, match[1]);
      if (resolved === null) continue;
      if (resolved === undefined) {
        missing.push({ from: path.relative(root, file).replace(/\\/g, '/'), specifier: match[1] });
        continue;
      }
      queue.push(resolved);
    }
  }
  return { files, missing };
}

/** Source paths of the runtime stage's `COPY --from=builder` lines. */
function runtimeCopies(): string[] {
  const lines = fs.readFileSync(path.join(root, 'Dockerfile'), 'utf8').split(/\r?\n/);
  let inRuntime = false;
  const sources: string[] = [];
  for (const raw of lines) {
    const line = raw.trim();
    if (/^FROM\s+.*\s+AS\s+runtime\s*$/i.test(line)) { inRuntime = true; continue; }
    if (!inRuntime || !/^COPY\s+--from=builder\s+/.test(line)) continue;
    const args = line.split(/\s+/).slice(2);
    args.pop(); // the destination is the last argument
    sources.push(...args);
  }
  return sources;
}

const copies = runtimeCopies();

/** A repo file is covered by an exact source or by a copied directory prefix. */
function covered(fileRel: string): boolean {
  const absolute = `/app/${fileRel}`;
  for (const source of copies) {
    if (source === absolute) return true;
    const repoPath = source.startsWith('/app/') ? source.slice('/app/'.length) : source.replace(/^\.\//, '');
    let isDirectory = false;
    try { isDirectory = fs.statSync(path.join(root, repoPath)).isDirectory(); } catch { /* a built path, not in the repo */ }
    if (!isDirectory) continue;
    const prefix = source.replace(/\/$/, '');
    if (absolute === prefix || absolute.startsWith(`${prefix}/`)) return true;
  }
  return false;
}

const rel = (file: string) => path.relative(root, file).replace(/\\/g, '/');

describe('Dockerfile runtime stage copies the poller/ws-server require closure', () => {
  it('has a runtime stage with the expected copy lines', () => {
    expect(copies.length).toBeGreaterThan(20);
  });

  it('every relative require resolves and is copied into the image', () => {
    const { files, missing } = requireClosure();
    expect(missing, `\nunresolved requires: ${JSON.stringify(missing, null, 2)}\n`).toEqual([]);
    expect(files.size).toBeGreaterThan(40);
    const uncovered = Array.from(files).map(rel).filter(file => !covered(file)).sort();
    expect(uncovered, `\nnot copied by the runtime stage:\n${uncovered.join('\n')}\n`).toEqual([]);
  });

  it('the coverage matcher is not vacuous', () => {
    expect(covered('src/lib/os/loader.js')).toBe(true);
    expect(covered('src/lib/os/not-in-the-image.js')).toBe(false);
  });
});
