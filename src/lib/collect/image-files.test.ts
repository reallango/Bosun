import { describe, expect, it } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';

/**
 * The runtime image copies only selected source files for the processes that run outside Next.js (poller.js and
 * ws-server.js). A new relative `require` of a file that the Dockerfile does not copy crash-loops the poller in the
 * image while every unit test still passes, so this test follows the requires and checks them against the COPY lines.
 */
const root = path.resolve(__dirname, '../../..');

function copiedPaths(): string[] {
  const out: string[] = [];
  for (const line of fs.readFileSync(path.join(root, 'Dockerfile'), 'utf8').split('\n')) {
    const m = /^COPY\s+--from=builder\s+(.+)$/.exec(line.trim());
    if (!m) continue;
    const parts = m[1].trim().split(/\s+/);
    for (const src of parts.slice(0, -1)) {
      const rel = src.replace(/^\/app\//, '');
      const abs = path.join(root, rel);
      out.push(fs.existsSync(abs) && fs.statSync(abs).isDirectory() ? `${rel.replace(/\/$/, '')}/` : rel);
    }
  }
  return out;
}

function resolveLocal(from: string, spec: string): string | null {
  const base = path.normalize(path.join(path.dirname(from), spec));
  for (const cand of [base, `${base}.js`, path.join(base, 'index.js')]) {
    if (fs.existsSync(path.join(root, cand)) && fs.statSync(path.join(root, cand)).isFile()) return cand;
  }
  return null;
}

describe('runtime image files', () => {
  it('copies every local file that poller.js and ws-server.js require', () => {
    const copied = copiedPaths();
    const inImage = (p: string) => copied.some(c => (c.endsWith('/') ? p.startsWith(c) : p === c));
    const seen = new Set<string>();
    const todo = ['poller.js', 'ws-server.js'];
    const missing: string[] = [];
    while (todo.length) {
      const file = todo.pop() as string;
      if (seen.has(file)) continue;
      seen.add(file);
      if (!inImage(file)) missing.push(file);
      const src = fs.readFileSync(path.join(root, file), 'utf8');
      for (const m of Array.from(src.matchAll(/require\(\s*['"](\.{1,2}\/[^'"]+)['"]\s*\)/g))) {
        const dep = resolveLocal(file, m[1]);
        if (dep) todo.push(dep);
        else missing.push(`unresolved ${m[1]} (from ${file})`);
      }
    }
    expect(missing).toEqual([]);
  });
});
