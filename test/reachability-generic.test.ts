import { describe, it, expect } from 'vitest';
import fs from 'fs';
import path from 'path';

/**
 * The owner's rule: the reachability subsystem in core must be generic. A package can export the Docker one, rename
 * its target to "vm", give it its own check script and permissions, and Bosun must need no code change. Comments may
 * explain the example, but executable core code must not name a package type or a resource kind.
 */
const ROOTS = [
  'src/lib/reachability',
  'src/app/api/gates',
  'src/app/api/servers/[serverId]/gates',
];
const FILES = [
  'src/components/widgets/declarative/GatesBlock.tsx',
  'src/components/widgets/declarative/ReachabilityGateDialog.tsx',
];

function walk(dir: string): string[] {
  const full = path.join(process.cwd(), dir);
  if (!fs.existsSync(full)) return [];
  const out: string[] = [];
  for (const entry of fs.readdirSync(full, { withFileTypes: true })) {
    // Forward slashes on every OS, so the paths match the ROOTS and FILES above (path.join gives backslashes on Windows).
    const next = path.posix.join(dir, entry.name);
    if (entry.isDirectory()) out.push(...walk(next));
    else if (/\.(ts|tsx)$/.test(entry.name) && !/\.test\.(ts|tsx)$/.test(entry.name)) out.push(next);
  }
  return out;
}

/** Drop block comments and whole-line comments; a comment may name a package type, code may not. */
function codeOnly(source: string): string {
  return source
    .replace(/\/\*[\s\S]*?\*\//g, '')
    .replace(/^\s*\/\/.*$/gm, '');
}

describe('reachability stays generic in core', () => {
  const files = [...ROOTS.flatMap(walk), ...FILES];
  it('finds the gate subsystem', () => {
    expect(files).toContain('src/lib/reachability/engine.ts');
    expect(files.some(f => f.includes('/gates/'))).toBe(true);
  });

  it('names no widget type or resource kind outside comments', () => {
    const offenders: string[] = [];
    for (const file of files) {
      const code = codeOnly(fs.readFileSync(path.join(process.cwd(), file), 'utf8'));
      const m = code.match(/\b(container|docker)\b/i);
      if (m) offenders.push(`${file}: ${m[0]}`);
    }
    expect(offenders, `Core code must read the package's reachability spec, not a fixed kind:\n${offenders.join('\n')}`).toEqual([]);
  });
});
