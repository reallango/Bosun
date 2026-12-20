import { describe, expect, it } from 'vitest';
import path from 'path';
import fs from 'fs';
import os from 'os';
import { spawnSync } from 'child_process';

const script = path.join(process.cwd(), 'test/widgets/files/run.sh');

function run(command: string, args: string[], sh: string) {
  return spawnSync(command, args, {
    encoding: 'utf8',
    timeout: 180_000,
    env: { ...process.env, SH: sh },
  });
}

function report(label: string, r: ReturnType<typeof run>) {
  if (r.status === 0) return;
  console.error(`\n=== File Manager harness failed under ${label} (exit ${r.status}) ===`);
  if (r.stdout) console.error(`--- stdout\n${r.stdout}`);
  if (r.stderr) console.error(`--- stderr\n${r.stderr}`);
}

describe('the File Manager shell harness', () => {
  it('passes under sh', () => {
    const r = run('sh', [script], 'sh');
    report('sh', r);
    expect(r.status, `${r.stdout}\n${r.stderr}`).toBe(0);
  });

  it('passes under BusyBox sh when BusyBox is installed', () => {
    const has = spawnSync('busybox', ['sh', '-c', 'exit 0']);
    if (has.status !== 0) return;
    const r = run('busybox', ['sh', script], 'busybox sh');
    report('busybox sh', r);
    expect(r.status, `${r.stdout}\n${r.stderr}`).toBe(0);
  });

  it('lists a root-only extraction temp through the privileged account', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bosun-extract-'));
    try {
      const src = path.join(dir, 'src');
      const to = path.join(dir, 'out');
      fs.mkdirSync(src);
      fs.mkdirSync(to);
      const names = ['plain.txt', '.hidden', 'with space.txt', '-dash', 'line\nname'];
      for (const name of names) fs.writeFileSync(path.join(src, name), name);
      const archive = path.join(dir, 'bundle.tar');
      const made = spawnSync('tar', ['-cf', archive, '-C', src, '--', ...names], { encoding: 'utf8' });
      expect(made.status, made.stderr).toBe(0);

      const pkg = path.join(process.cwd(), 'widgets', 'files');
      const body = fs.readFileSync(path.join(pkg, 'scripts', 'archive_extract.sh'), 'utf8');
      const common = fs.readFileSync(path.join(pkg, 'scripts', 'lib', 'common.sh'), 'utf8');
      // Simulate a root-owned 0700 temp: the script's temp is always empty to the unprivileged shell, while its
      // privileged calls operate on a private staging tree. The old glob therefore saw nothing; priv find does not.
      const stageFile = path.join(dir, 'stage');
      const override = `
TEST_STAGE=
stage() { TEST_STAGE=$(cat "$BOSUN_TEST_STAGE_FILE" 2>/dev/null); }
priv() {
  case "\${1:-}" in
    mktemp)
      shift
      _tmp=$(mktemp -d "$@") || return 1
      mktemp -d > "$BOSUN_TEST_STAGE_FILE" || return 1
      printf '%s\\n' "$_tmp" ;;
    tar)
      shift
      stage
      _flag=$1
      _archive=$2
      tar "$_flag" "$_archive" -C "$TEST_STAGE" ;;
    cp)
      stage
      cp -R -- "$TEST_STAGE"/. "$5" ;;
    find)
      shift 2
      stage
      find "$TEST_STAGE" "$@" ;;
    rm)
      shift
      stage
      [ "\${1:-}" = "-rf" ] && shift
      [ "\${1:-}" = "--" ] && shift
      rm -rf "$TEST_STAGE" "$@" ;;
    true) return 0 ;;
    *) "$@" ;;
  esac
}
`;
      const lines = body.split('\n');
      const composed = [lines[0], common, override, ...lines.slice(1)].join('\n');
      const scriptPath = path.join(dir, 'archive_extract.sh');
      fs.writeFileSync(scriptPath, composed);
      const r = spawnSync('sh', [scriptPath], {
        encoding: 'utf8',
        timeout: 30_000,
        env: { ...process.env, BOSUN_AS: 'service', BOSUN_PARAM_path: archive, BOSUN_PARAM_to: to, BOSUN_PARAM_jail: dir, BOSUN_TEST_STAGE_FILE: stageFile },
      });
      expect(r.status, `${r.stdout}\n${r.stderr}`).toBe(0);
      const line = r.stdout.trim().split('\n').reverse().find(l => l.trim().startsWith('{'));
      expect(line, r.stdout).toBeTruthy();
      const result = JSON.parse(line!) as { touched: string[] };
      expect(result.touched.sort()).toEqual(names.map(name => path.join(to, name)).sort());
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('keeps a write result valid JSON when the stat helpers cannot read the new file', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bosun-write-stub-'));
    try {
      const fake = path.join(dir, 'fakebin');
      fs.mkdirSync(fake);
      for (const name of ['stat', 'sha256sum']) {
        fs.writeFileSync(path.join(fake, name), '#!/bin/sh\nexit 1\n', { mode: 0o755 });
      }
      const pkg = path.join(process.cwd(), 'widgets', 'files');
      const body = fs.readFileSync(path.join(pkg, 'scripts', 'write.sh'), 'utf8');
      const common = fs.readFileSync(path.join(pkg, 'scripts', 'lib', 'common.sh'), 'utf8');
      const lines = body.split('\n');
      const composed = [lines[0], common, ...lines.slice(1)].join('\n');
      const scriptPath = path.join(dir, 'write.sh');
      fs.writeFileSync(scriptPath, composed);
      const target = path.join(dir, 'stubbed.txt');
      const r = spawnSync('sh', [scriptPath], {
        encoding: 'utf8',
        timeout: 30_000,
        env: {
          ...process.env,
          PATH: `${fake}${path.delimiter}${process.env.PATH ?? ''}`,
          BOSUN_PARAM_path: target, BOSUN_PARAM_content: 'stub\n', BOSUN_PARAM_expected_sha256: '', BOSUN_PARAM_jail: dir,
        },
      });
      expect(r.status, `${r.stdout}\n${r.stderr}`).toBe(0);
      const result = JSON.parse(r.stdout.trim()) as Record<string, unknown>;
      expect(result.ok).toBe(true);
      expect(result.size).toBe(0);
      expect(result.modified).toBe(0);
      expect(result.sha256).toBe('');
      expect(result.warning).toMatch(/could not be read/);
      expect(result.message).toMatch(/could not be read/);
      expect(fs.readFileSync(target, 'utf8')).toBe('stub\n');
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('passes with BusyBox applets only, like Alpine', () => {
    const has = spawnSync('busybox', ['sh', '-c', 'exit 0']);
    if (has.status !== 0) return;
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bosun-bb-'));
    try {
      const installed = spawnSync('busybox', ['--install', '-s', dir]);
      if (installed.status !== 0) return;
      const bb = spawnSync('sh', ['-c', 'command -v busybox'], { encoding: 'utf8' }).stdout.trim();
      const r = spawnSync(bb, ['sh', script], {
        encoding: 'utf8',
        timeout: 180_000,
        env: { ...process.env, PATH: dir, NODE: process.execPath, SH: `${bb} sh` },
      });
      report('busybox applets only', r);
      expect(r.status, `${r.stdout}\n${r.stderr}`).toBe(0);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});
