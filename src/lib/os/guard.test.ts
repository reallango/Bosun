import { describe, it, expect } from 'vitest';
import fs from 'fs';
import path from 'path';

/**
 * Guard rail for OS packages: core code must not decide what an OS is. Every OS-specific branch goes through a
 * PlatformAdapter (src/lib/os), so adding an OS is a package, not a change to Bosun.
 *
 * Files that still hold a platform key for a later phase are listed below. Each entry names the phase that removes it;
 * adding one needs a reason a reviewer can accept.
 */

const root = process.cwd();

interface Allowed { file: string; reason: string; phase: number }

const ALLOW: Allowed[] = [];

const ALLOWED_FILES = new Set(ALLOW.map(a => a.file));

/**
 * Historical migrations keep the SQL they were written with (including the old servers.platform CHECK), so the whole
 * directory is exempt from the source-level guards. New schema changes still get a migration, they just do not rewrite
 * the old ones.
 */
const MIGRATIONS_DIR = 'src/lib/db/migrations/';

/** Where OS-specific code is allowed to live: the adapters, the two transport families and their verifiers. */
const EXEMPT = [
  'src/lib/os/',
  'src/lib/collect/windows.js',
  'src/lib/collect/linux.js',
  'src/lib/ssh/windows-',
  'src/lib/ssh/shell-account.js',
  // Level 25: the one compatibility module that still spells out the old keys (windowsCommand, supports_windows,
  // include.windows) and turns them into platform ids. Everything else goes through platform ids.
  'src/lib/widgets/runtime/legacy-keys',
];

const BRANCHES: { re: RegExp; label: string }[] = [
  { re: /===\s*['"]windows['"]/, label: "=== 'windows'" },
  { re: /!==\s*['"]windows['"]/, label: "!== 'windows'" },
  { re: /\bisWindows\s*\(/, label: 'isWindows(' },
  { re: /['"]windows['"]\s*\?/, label: "windows ?" },
  { re: /powershell\s+-NoLogo/i, label: 'PowerShell login command' },
  { re: /\bwindowsCommand\b/, label: 'windowsCommand key' },
  { re: /\bsupports_windows\b/, label: 'supports_windows key' },
  { re: /\binclude\?\.windows\b/, label: 'include.windows key' },
];

/** Files of Bosun itself (not tests, not the allow list), excluding the OS adapters and transports. */
function coreSources(): string[] {
  const out: string[] = [];
  const walk = (dir: string) => {
    for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
      const p = path.join(dir, e.name);
      if (e.isDirectory()) { if (e.name !== 'node_modules' && e.name !== '.next') walk(p); continue; }
      if (!/\.(ts|tsx|js|mjs)$/.test(e.name) || /\.test\.|\.allow\./.test(e.name)) continue;
      out.push(p);
    }
  };
  walk(path.join(root, 'src'));
  for (const f of ['poller.js', 'ws-server.js']) out.push(path.join(root, f));
  return out;
}

const rel = (file: string) => path.relative(root, file).replace(/\\/g, '/');
const isComment = (line: string) => /^\s*(\/\/|\*|\/\*)/.test(line);
const isIsWindowsDeclaration = (line: string) => /^\s*(export\s+)?(async\s+)?function\s+isWindows\b/.test(line);

describe('OS-specific branches live in the adapters', () => {
  it('no core file outside src/lib/os and the transport families compares platform to Windows', () => {
    const offenders: string[] = [];
    for (const file of coreSources()) {
      const fileRel = rel(file);
      if (fileRel.startsWith(MIGRATIONS_DIR)) continue;
      if (EXEMPT.some(prefix => fileRel.startsWith(prefix))) continue;
      if (ALLOWED_FILES.has(fileRel)) continue;
      const lines = fs.readFileSync(file, 'utf8').split(/\r?\n/);
      lines.forEach((line, i) => {
        if (isComment(line) || isIsWindowsDeclaration(line)) return;
        for (const branch of BRANCHES) {
          if (branch.re.test(line)) offenders.push(`${fileRel}:${i + 1}  ${branch.label}  ${line.trim().slice(0, 120)}`);
        }
      });
    }
    expect(offenders, `\n${offenders.join('\n')}\n`).toEqual([]);
  });

  it('no core file outside migrations still declares a closed linux | windows platform union', () => {
    const closedUnion = /'linux'\s*\|\s*'windows'/;
    const offenders: string[] = [];
    for (const file of coreSources()) {
      const fileRel = rel(file);
      if (fileRel.startsWith(MIGRATIONS_DIR)) continue;
      if (EXEMPT.some(prefix => fileRel.startsWith(prefix))) continue;
      if (ALLOWED_FILES.has(fileRel)) continue;
      fs.readFileSync(file, 'utf8').split(/\r?\n/).forEach((line, i) => {
        if (!isComment(line) && closedUnion.test(line)) offenders.push(`${fileRel}:${i + 1}  ${line.trim().slice(0, 120)}`);
      });
    }
    expect(offenders, `\n${offenders.join('\n')}\n`).toEqual([]);
  });

  it('the two built-in OS packages are present (so the check cannot pass by scanning nothing)', () => {
    for (const id of ['linux', 'windows']) {
      expect(fs.existsSync(path.join(root, 'os', id, 'os.json'))).toBe(true);
    }
  });

  it('every allow-list entry names a phase and a reason, and still exists', () => {
    const stale: string[] = [];
    for (const entry of ALLOW) {
      expect(entry.phase).toBeGreaterThan(0);
      expect(entry.reason.length).toBeGreaterThan(30);
      const file = path.join(root, entry.file);
      if (!fs.existsSync(file)) { stale.push(`${entry.file} does not exist`); continue; }
      if (!/windows|powershell/i.test(fs.readFileSync(file, 'utf8'))) stale.push(`${entry.file} no longer mentions Windows`);
    }
    expect(stale).toEqual([]);
  });
});
