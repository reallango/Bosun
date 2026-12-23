import { afterAll, describe, expect, it } from 'vitest';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { spawnSync } from 'child_process';
import { validateManifest } from './package-manifest';
import { includePathsFor } from './runtime/script-compose';
import { buildScriptInvocation } from './runtime/script-run';

/**
 * Replacing an existing item in the File Manager. The old destination must never be deleted before the replacement
 * is in place: a destination that contains the source is refused, and a failed move or copy puts the old item back.
 * The scripts are composed with the real common fragment and run against temporary folders.
 */
const pkg = path.join(process.cwd(), 'widgets', 'files');
const manifest = JSON.parse(fs.readFileSync(path.join(pkg, 'manifest.json'), 'utf8'));
const parsed = validateManifest(manifest);
if (!parsed.ok) throw new Error(parsed.error);
const scripts = parsed.value.widgets[0].spec!.scripts ?? {};

// Stands in for `priv`, so a test can make one move or copy fail after writing a partial destination, or after it
// copied everything and removed part of the source, as a cross-device move can.
const FAILING_PRIV = `
priv() {
  if [ -n "\${BOSUN_TEST_FAIL_TOOL:-}" ] && [ "$1" = "$BOSUN_TEST_FAIL_TOOL" ]; then
    _match=
    _last=
    for _arg in "$@"; do
      if [ "$_arg" = "\${BOSUN_TEST_FAIL_FROM:-}" ]; then _match=1; fi
      _last=$_arg
    done
    if [ -n "$_match" ]; then
      if [ "\${BOSUN_TEST_REMOVE_SOURCE:-}" = true ]; then
        cp -a -- "$BOSUN_TEST_FAIL_FROM" "$_last" || return 1
        rm -f -- "$BOSUN_TEST_FAIL_FROM/one" || return 1
      elif [ "\${BOSUN_TEST_PARTIAL:-}" = true ]; then
        printf 'partial\\n' > "$_last"
      fi
      return 1
    fi
  fi
  if [ "\${BOSUN_TEST_RESTORE_FAIL:-}" = true ] && [ "$1" = mv ]; then
    case "$3" in */.bosun-replace.*) return 1 ;; esac
  fi
  "$@"
}
`;

function scriptText(id: string): string {
  const script = scripts[id];
  const file = script.files?.linux;
  if (!file) throw new Error(`no Linux file for ${id}`);
  const fragments = includePathsFor(script, 'linux').map(p => fs.readFileSync(path.join(pkg, p), 'utf8'));
  const lines = fs.readFileSync(path.join(pkg, file), 'utf8').split('\n');
  return [lines[0], ...fragments, FAILING_PRIV, ...lines.slice(1)].join('\n');
}

function runText(text: string, env: Record<string, string> = {}, params: Record<string, string> = {}) {
  const inv = buildScriptInvocation('linux', text, params, { account: 'shell' });
  return spawnSync('sh', ['-c', inv.command], {
    input: inv.stdin,
    encoding: 'utf8',
    timeout: 60_000,
    env: { ...process.env, ...env },
  });
}

function run(id: string, params: Record<string, string>, env: Record<string, string> = {}) {
  const script = scripts[id];
  const inv = buildScriptInvocation('linux', scriptText(id), params, { account: script.as });
  return spawnSync('sh', ['-c', inv.command], {
    input: inv.stdin,
    encoding: 'utf8',
    timeout: 60_000,
    env: { ...process.env, ...env },
  });
}

const base = fs.mkdtempSync(path.join(os.tmpdir(), 'bosun-files-overwrite-'));
afterAll(() => fs.rmSync(base, { recursive: true, force: true }));

let n = 0;
function folder(): string {
  const dir = path.join(base, `case-${n++}`);
  fs.mkdirSync(dir);
  return dir;
}

function asideNames(dir: string): string[] {
  return fs.readdirSync(dir).filter(name => name.startsWith('.bosun-replace.'));
}

describe('the File Manager never deletes a destination before its replacement is in place', () => {
  it('refuses to move a folder one level up into its own parent', () => {
    const root = folder();
    const x = path.join(root, 'a', 'x');
    fs.mkdirSync(path.join(x, 'x'), { recursive: true });
    fs.writeFileSync(path.join(x, 'x', 'keep.txt'), 'keep\n');
    const r = run('move', { paths: path.join(x, 'x'), to: path.join(root, 'a'), jail: root, overwrite: 'true' });
    expect(r.status, r.stderr).not.toBe(0);
    expect(fs.readFileSync(path.join(x, 'x', 'keep.txt'), 'utf8')).toBe('keep\n');
    expect(fs.existsSync(path.join(x, 'keep.txt'))).toBe(false);
    expect(asideNames(x)).toEqual([]);
  });

  it('refuses to copy a folder one level up into its own parent', () => {
    const root = folder();
    const x = path.join(root, 'a', 'x');
    fs.mkdirSync(path.join(x, 'x'), { recursive: true });
    fs.writeFileSync(path.join(x, 'x', 'keep.txt'), 'keep\n');
    const r = run('copy', { paths: path.join(x, 'x'), to: path.join(root, 'a'), jail: root, overwrite: 'true' });
    expect(r.status, r.stderr).not.toBe(0);
    expect(fs.readFileSync(path.join(x, 'x', 'keep.txt'), 'utf8')).toBe('keep\n');
    expect(asideNames(x)).toEqual([]);
  });

  it('refuses the same move through a symlinked parent on either side', () => {
    const root = folder();
    const real = path.join(root, 'a');
    fs.mkdirSync(path.join(real, 'x', 'x'), { recursive: true });
    fs.writeFileSync(path.join(real, 'x', 'x', 'keep.txt'), 'keep\n');
    fs.symlinkSync(real, path.join(root, 'link'), 'dir');
    let r = run('move', { paths: path.join(real, 'x', 'x'), to: path.join(root, 'link'), jail: root, overwrite: 'true' });
    expect(r.status, r.stderr).not.toBe(0);
    expect(fs.readFileSync(path.join(real, 'x', 'x', 'keep.txt'), 'utf8')).toBe('keep\n');
    r = run('move', { paths: path.join(root, 'link', 'x', 'x'), to: real, jail: root, overwrite: 'true' });
    expect(r.status, r.stderr).not.toBe(0);
    expect(fs.readFileSync(path.join(real, 'x', 'x', 'keep.txt'), 'utf8')).toBe('keep\n');
  });

  it('refuses to replace a hard link to the source', () => {
    const root = folder();
    fs.mkdirSync(path.join(root, 'a'));
    fs.mkdirSync(path.join(root, 'b'));
    fs.writeFileSync(path.join(root, 'a', 'f'), 'keep\n');
    fs.linkSync(path.join(root, 'a', 'f'), path.join(root, 'b', 'f'));
    const r = run('move', { paths: path.join(root, 'a', 'f'), to: path.join(root, 'b'), jail: root, overwrite: 'true' });
    expect(r.status, r.stderr).not.toBe(0);
    expect(fs.readFileSync(path.join(root, 'a', 'f'), 'utf8')).toBe('keep\n');
    expect(fs.readFileSync(path.join(root, 'b', 'f'), 'utf8')).toBe('keep\n');
  });

  it('keeps a partial move destination and restores the old one when the move fails', () => {
    const root = folder();
    fs.mkdirSync(path.join(root, 'a'));
    fs.mkdirSync(path.join(root, 'b'));
    const src = path.join(root, 'a', 'f');
    const dest = path.join(root, 'b', 'f');
    fs.writeFileSync(src, 'new\n');
    fs.writeFileSync(dest, 'old\n');
    const r = run('move', { paths: src, to: path.join(root, 'b'), jail: root, overwrite: 'true' }, {
      BOSUN_TEST_FAIL_TOOL: 'mv', BOSUN_TEST_FAIL_FROM: src, BOSUN_TEST_PARTIAL: 'true',
    });
    expect(r.status, r.stderr).not.toBe(0);
    expect(fs.readFileSync(src, 'utf8')).toBe('new\n');
    expect(fs.readFileSync(dest, 'utf8')).toBe('old\n');
    expect(fs.readFileSync(`${dest} (partial)`, 'utf8')).toBe('partial\n');
    expect(asideNames(path.join(root, 'b'))).toEqual([]);
    expect(r.stderr).toContain('f (partial)');
    expect(r.stderr).toContain('old item was restored');
  });

  it('keeps the only copy when a cross-device move removed part of the source', () => {
    const root = folder();
    const src = path.join(root, 'a', 'src');
    const dest = path.join(root, 'b', 'src');
    fs.mkdirSync(src, { recursive: true });
    fs.mkdirSync(dest, { recursive: true });
    fs.writeFileSync(path.join(src, 'one'), 'one\n');
    fs.writeFileSync(path.join(src, 'two'), 'two\n');
    fs.writeFileSync(path.join(dest, 'old.txt'), 'old\n');
    const r = run('move', { paths: src, to: path.join(root, 'b'), jail: root, overwrite: 'true' }, {
      BOSUN_TEST_FAIL_TOOL: 'mv', BOSUN_TEST_FAIL_FROM: src, BOSUN_TEST_REMOVE_SOURCE: 'true',
    });
    expect(r.status, r.stderr).not.toBe(0);
    expect(fs.readFileSync(path.join(dest, 'old.txt'), 'utf8')).toBe('old\n');
    expect(fs.readFileSync(path.join(root, 'b', 'src (partial)', 'one'), 'utf8')).toBe('one\n');
    expect(fs.readFileSync(path.join(root, 'b', 'src (partial)', 'two'), 'utf8')).toBe('two\n');
    expect(fs.existsSync(path.join(src, 'two'))).toBe(true);
    expect(fs.existsSync(path.join(src, 'one'))).toBe(false);
    expect(asideNames(path.join(root, 'b'))).toEqual([]);
    expect(r.stderr).toContain('src (partial)');
    expect(r.stderr).toContain('old item was restored');
  });

  it('reports the aside copy when restoring the old item fails', () => {
    const root = folder();
    const src = path.join(root, 'a', 'src');
    const dest = path.join(root, 'b', 'src');
    fs.mkdirSync(src, { recursive: true });
    fs.mkdirSync(dest, { recursive: true });
    fs.writeFileSync(path.join(src, 'one'), 'one\n');
    fs.writeFileSync(path.join(src, 'two'), 'two\n');
    fs.writeFileSync(path.join(dest, 'old.txt'), 'old\n');
    const r = run('move', { paths: src, to: path.join(root, 'b'), jail: root, overwrite: 'true' }, {
      BOSUN_TEST_FAIL_TOOL: 'mv', BOSUN_TEST_FAIL_FROM: src, BOSUN_TEST_REMOVE_SOURCE: 'true', BOSUN_TEST_RESTORE_FAIL: 'true',
    });
    expect(r.status, r.stderr).not.toBe(0);
    expect(fs.existsSync(dest)).toBe(false);
    expect(fs.readFileSync(path.join(root, 'b', 'src (partial)', 'one'), 'utf8')).toBe('one\n');
    const aside = asideNames(path.join(root, 'b'));
    expect(aside).toHaveLength(1);
    expect(fs.readFileSync(path.join(root, 'b', aside[0], 'old.txt'), 'utf8')).toBe('old\n');
    expect(r.stderr).toContain(aside[0]);
    expect(r.stderr).toContain('src (partial)');
  });

  it('restores the destination when the copy fails after a partial write', () => {
    const root = folder();
    fs.mkdirSync(path.join(root, 'a'));
    fs.mkdirSync(path.join(root, 'b'));
    const src = path.join(root, 'a', 'f');
    const dest = path.join(root, 'b', 'f');
    fs.writeFileSync(src, 'new\n');
    fs.writeFileSync(dest, 'old\n');
    const r = run('copy', { paths: src, to: path.join(root, 'b'), jail: root, overwrite: 'true' }, {
      BOSUN_TEST_FAIL_TOOL: 'cp', BOSUN_TEST_FAIL_FROM: src, BOSUN_TEST_PARTIAL: 'true',
    });
    expect(r.status, r.stderr).not.toBe(0);
    expect(fs.readFileSync(src, 'utf8')).toBe('new\n');
    expect(fs.readFileSync(dest, 'utf8')).toBe('old\n');
    expect(asideNames(path.join(root, 'b'))).toEqual([]);
  });

  it('restores on a signal when boot_prepare also installs a trap', () => {
    const root = folder();
    const boot = path.join(root, 'boot');
    const dest = path.join(root, 'dest');
    const aside = path.join(root, '.bosun-replace.1');
    fs.mkdirSync(boot);
    fs.writeFileSync(dest, 'partial\n');
    fs.writeFileSync(aside, 'old\n');
    const common = includePathsFor(scripts['move'], 'linux').map(p => fs.readFileSync(path.join(pkg, p), 'utf8')).join('\n');
    const body = [
      common,
      FAILING_PRIV,
      'REPLACE_MODE=move',
      'replace_trap',
      'BOOT_ROOT=$BOSUN_TEST_BOOT',
      "BOOT_BLOCKED='f:nothing'",
      'boot_prepare',
      'REPLACE_DEST=$BOSUN_TEST_DEST',
      'REPLACE_ASIDE=$BOSUN_TEST_ASIDE',
      'REPLACE_ACTIVE=1',
      'printf \'BOOTFILE %s\\n\' "$BOOT_BLOCKED_INODES"',
      'kill -TERM $$',
    ].join('\n');
    const r = runText(body, { BOSUN_TEST_BOOT: boot, BOSUN_TEST_DEST: dest, BOSUN_TEST_ASIDE: aside });
    expect(r.status, r.stderr).not.toBe(0);
    expect(fs.readFileSync(dest, 'utf8')).toBe('old\n');
    expect(fs.readFileSync(`${dest} (partial)`, 'utf8')).toBe('partial\n');
    const line = r.stdout.split('\n').find(l => l.startsWith('BOOTFILE '));
    expect(line, r.stdout).toBeTruthy();
    expect(fs.existsSync(line!.slice('BOOTFILE '.length))).toBe(false);
    expect(asideNames(root)).toEqual([]);
  });

  it('keeps both when the conflict choice asks for it', () => {
    const root = folder();
    fs.mkdirSync(path.join(root, 'a'));
    fs.mkdirSync(path.join(root, 'b'));
    fs.mkdirSync(path.join(root, 'c'));
    fs.writeFileSync(path.join(root, 'a', 'f'), 'new\n');
    fs.writeFileSync(path.join(root, 'b', 'f'), 'old\n');
    fs.writeFileSync(path.join(root, 'c', 'f'), 'old\n');
    let r = run('move', { paths: path.join(root, 'a', 'f'), to: path.join(root, 'b'), jail: root, overwrite: 'false', conflict: 'keepboth' });
    expect(r.status, r.stderr).toBe(0);
    expect(fs.readFileSync(path.join(root, 'b', 'f'), 'utf8')).toBe('old\n');
    expect(fs.readFileSync(path.join(root, 'b', 'f (1)'), 'utf8')).toBe('new\n');
    fs.writeFileSync(path.join(root, 'a', 'f'), 'new\n');
    r = run('copy', { paths: path.join(root, 'a', 'f'), to: path.join(root, 'c'), jail: root, overwrite: 'false', conflict: 'keepboth' });
    expect(r.status, r.stderr).toBe(0);
    expect(fs.readFileSync(path.join(root, 'c', 'f'), 'utf8')).toBe('old\n');
    expect(fs.readFileSync(path.join(root, 'c', 'f (1)'), 'utf8')).toBe('new\n');
  });

  it('still replaces the destination on a normal move and copy', () => {
    const root = folder();
    fs.mkdirSync(path.join(root, 'a'));
    fs.mkdirSync(path.join(root, 'b'));
    fs.mkdirSync(path.join(root, 'c'));
    fs.writeFileSync(path.join(root, 'a', 'f'), 'new\n');
    fs.writeFileSync(path.join(root, 'b', 'f'), 'old\n');
    fs.writeFileSync(path.join(root, 'c', 'f'), 'old\n');
    let r = run('copy', { paths: path.join(root, 'a', 'f'), to: path.join(root, 'b'), jail: root, overwrite: 'true' });
    expect(r.status, r.stderr).toBe(0);
    expect(fs.readFileSync(path.join(root, 'a', 'f'), 'utf8')).toBe('new\n');
    expect(fs.readFileSync(path.join(root, 'b', 'f'), 'utf8')).toBe('new\n');
    r = run('move', { paths: path.join(root, 'a', 'f'), to: path.join(root, 'c'), jail: root, overwrite: 'true' });
    expect(r.status, r.stderr).toBe(0);
    expect(fs.existsSync(path.join(root, 'a', 'f'))).toBe(false);
    expect(fs.readFileSync(path.join(root, 'c', 'f'), 'utf8')).toBe('new\n');
    expect(asideNames(path.join(root, 'b'))).toEqual([]);
    expect(asideNames(path.join(root, 'c'))).toEqual([]);
  });
});
