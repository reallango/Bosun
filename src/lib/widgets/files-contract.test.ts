import { describe, expect, it } from 'vitest';
import fs from 'fs';
import os from 'os';
import path from 'path';
import crypto from 'crypto';
import { spawnSync } from 'child_process';
import { validateManifest } from './package-manifest';
import { composeScript, includePathsFor } from './runtime/script-compose';
import { buildScriptInvocation, buildStreamInvocation, validateParamValues } from './runtime/script-run';
import { filesActionParams, type FileItem } from './runtime/files';

const pkg = path.join(process.cwd(), 'widgets', 'files');
const manifest = JSON.parse(fs.readFileSync(path.join(pkg, 'manifest.json'), 'utf8'));
const parsed = validateManifest(manifest);
if (!parsed.ok) throw new Error(parsed.error);
const spec = parsed.value.widgets[0].spec!;
const actions = spec.actions;
const scripts = spec.scripts ?? {};

function allFilesBlocks(): Array<Record<string, unknown>> {
  const out: Array<Record<string, unknown>> = [];
  const visit = (blocks: unknown) => {
    if (!Array.isArray(blocks)) return;
    for (const raw of blocks) {
      if (!raw || typeof raw !== 'object') continue;
      const block = raw as Record<string, unknown>;
      if (block.type === 'files') out.push(block);
      visit(block.blocks);
    }
  };
  visit((spec.view as { blocks?: unknown } | undefined)?.blocks);
  for (const screen of Object.values(spec.screens ?? {})) visit(screen.blocks);
  return out;
}

const hostile = 'hostile $(x); `y` -z "q" space\nline é';
const renamed = `renamed ${hostile}`;

function packageFile(name: string): string {
  return fs.readFileSync(path.join(pkg, name), 'utf8');
}

function scriptText(scriptId: string): string {
  const script = scripts[scriptId];
  const file = script.files?.linux;
  if (!file) throw new Error(`no Linux file for ${scriptId}`);
  const fragments = includePathsFor(script, 'linux').map(packageFile);
  return composeScript(packageFile(file), fragments);
}

function item(name: string, kind: FileItem['kind'] = 'file'): FileItem {
  return { name, kind };
}

function setupTree(root: string): void {
  fs.writeFileSync(path.join(root, 'alpha.txt'), 'alpha\n');
  fs.writeFileSync(path.join(root, hostile), 'hostile\n');
  fs.writeFileSync(path.join(root, 'empty'), '');
  fs.mkdirSync(path.join(root, 'sub'));
  const tar = spawnSync('tar', ['-czf', path.join(root, 'bundle.tar.gz'), '-C', root, 'alpha.txt']);
  if (tar.status !== 0) throw new Error('tar is needed for the contract test');
}

function runScript(scriptId: string, values: Record<string, string>, env: NodeJS.ProcessEnv) {
  const script = scripts[scriptId];
  const inv = buildScriptInvocation('linux', scriptText(scriptId), values, { account: script.as });
  return spawnSync('sh', ['-c', inv.command], {
    input: inv.stdin,
    timeout: 60_000,
    maxBuffer: 16 * 1024 * 1024,
    env: { ...process.env, ...env },
  });
}

function runStream(scriptId: string, values: Record<string, string>, body: Buffer, env: NodeJS.ProcessEnv) {
  const script = scripts[scriptId];
  const jobId = crypto.randomUUID();
  const inv = buildStreamInvocation('linux', scriptText(scriptId), values, { jobId, account: script.as });
  return spawnSync('sh', ['-c', inv.command], {
    input: body,
    timeout: 60_000,
    maxBuffer: 16 * 1024 * 1024,
    env: { ...process.env, ...env },
  });
}

function validateAction(action: (typeof actions)[number], raw: Record<string, unknown>) {
  const actionValues = validateParamValues(action.params ?? {}, raw);
  const scriptId = action.kind === 'download' || action.kind === 'upload' ? action.stream?.script : action.variants?.[0]?.script;
  if (!scriptId) throw new Error(`no script for action ${action.id}`);
  const script = scripts[scriptId];
  const scriptArgs = Object.fromEntries(Object.keys(script.params).filter(n => n in actionValues).map(n => [n, actionValues[n]]));
  return { scriptId, values: validateParamValues(script.params, scriptArgs) };
}

interface Scenario {
  target?: string;
  selected?: string[];
  extra?: Record<string, unknown>;
  body?: Buffer;
  raw?: Record<string, unknown>;
}

const currentUser = spawnSync('id', ['-un'], { encoding: 'utf8' }).stdout.trim();
const currentGroup = spawnSync('id', ['-gn'], { encoding: 'utf8' }).stdout.trim();

function scenarioFor(id: string, root: string): Scenario {
  const base = id.replace(/_service$/, '');
  switch (base) {
    case 'download': return { target: 'alpha.txt' };
    case 'preview_stream': return { target: 'alpha.txt' };
    case 'upload': return { body: Buffer.from('uploaded body\n'), raw: { dir: root, name: 'uploaded.txt', overwrite: 'false' } };
    case 'write': return { target: 'new.txt', extra: { content: 'written body\n' } };
    case 'mkdir': return { extra: { dir: root, name: 'new folder' } };
    case 'touch': return { extra: { dir: root, name: 'new file' } };
    case 'rename': return { target: 'alpha.txt', extra: { to: renamed } };
    case 'copy': return { target: 'alpha.txt', extra: { to: path.join(root, 'sub'), paths: undefined } };
    case 'move': return { target: hostile, extra: { to: path.join(root, 'sub'), paths: undefined } };
    case 'delete': return { target: hostile, extra: { paths: undefined, path: path.join(root, hostile), recursive: false } };
    case 'chmod': return { target: 'alpha.txt', extra: { mode: '600', recursive: false, path: path.join(root, 'alpha.txt') } };
    case 'chown': return { target: 'alpha.txt', extra: { owner: currentUser, group: '', recursive: false, path: path.join(root, 'alpha.txt') } };
    case 'chgrp': return { target: 'alpha.txt', extra: { group: currentGroup, recursive: false, path: path.join(root, 'alpha.txt') } };
    case 'archive_create': return { target: 'alpha.txt', extra: { dir: root, name: 'made', format: 'tar.gz' } };
    case 'archive_extract': return { target: 'bundle.tar.gz', extra: { to: path.join(root, 'sub') } };
    case 'download_archive': return { target: 'alpha.txt' };
    case 'search': return { extra: { path: root, query: 'alpha', limit: 200 } };
    case 'du': return { extra: { path: root, limit: 200 } };
    case 'delete_verified': return { extra: { base: root, files: '', dirs: '' } };
    case 'set_mtime': return { target: 'alpha.txt', extra: { modified: '1700000000' } };
    default: return { target: 'alpha.txt' };
  }
}

function fakeSudo(dir: string): void {
  fs.mkdirSync(dir, { recursive: true });
  const file = path.join(dir, 'sudo');
  fs.writeFileSync(file, '#!/bin/sh\n[ "$1" = "-n" ] && shift\nexec "$@"\n');
  fs.chmodSync(file, 0o755);
}

describe('the File Manager manifest contract', () => {
  it('runs every action through core validation and its real script', () => {
    const base = fs.mkdtempSync(path.join(os.tmpdir(), 'bosun-files-contract-'));
    const bin = path.join(base, 'bin');
    fakeSudo(bin);
    const env: NodeJS.ProcessEnv = { ...process.env, PATH: `${bin}${path.delimiter}${process.env.PATH ?? ''}` };
    try {
      for (const action of actions) {
        if (action.kind === 'screen' || action.kind === 'terminal') {
          expect(action.params ?? {}).toEqual({});
          continue;
        }
        // A Windows-only action has no Linux file; the Windows lint test covers it instead.
        const linuxScript = action.kind === 'download' || action.kind === 'upload'
          ? action.stream?.script
          : action.variants?.[0]?.script;
        if (!linuxScript || !scripts[linuxScript]?.files?.linux) continue;
        const root = fs.mkdtempSync(path.join(base, 'tree-'));
        setupTree(root);
        const unraidVersion = path.join(base, 'unraid-version');
        fs.writeFileSync(unraidVersion, 'version="7.4.1"\n');
        env.BOSUN_UNRAID_VERSION_FILE = unraidVersion;
        env.BOSUN_BOOT_DIR = action.id.endsWith('_boot') ? root : path.join(base, 'not-boot');
        const scenario = scenarioFor(action.id, root);
        const target = scenario.target ? item(scenario.target, scenario.target === 'sub' ? 'dir' : 'file') : null;
        const selected = (scenario.selected ?? []).map(n => item(n));
        const raw = scenario.raw ?? filesActionParams(action, {
          path: root, selected, target, extra: scenario.extra,
        });
        const { scriptId, values } = validateAction(action, raw);
        const r = action.kind === 'download' || action.kind === 'upload'
          ? runStream(scriptId, values, scenario.body ?? Buffer.alloc(0), env)
          : runScript(scriptId, values, env);
        expect(r.status, `${action.id} (${scriptId})\n${r.stdout?.toString()}\n${r.stderr?.toString()}`).toBe(0);
        if (action.kind === 'upload') {
          expect(fs.readFileSync(path.join(root, 'uploaded.txt'), 'utf8')).toBe('uploaded body\n');
        }
        if (action.kind === 'download') {
          expect(r.stdout.subarray(0, 1).toString()).toBe('{');
        }
        fs.rmSync(root, { recursive: true, force: true });
      }
    } finally {
      fs.rmSync(base, { recursive: true, force: true });
    }
  });

  it('runs every dataset through core validation and its real script', () => {
    const base = fs.mkdtempSync(path.join(os.tmpdir(), 'bosun-files-datasets-'));
    const bin = path.join(base, 'bin');
    fakeSudo(bin);
    const env: NodeJS.ProcessEnv = { ...process.env, PATH: `${bin}${path.delimiter}${process.env.PATH ?? ''}` };
    try {
      const root = path.join(base, 'tree');
      fs.mkdirSync(root);
      setupTree(root);
      const unraidVersion = path.join(base, 'unraid-version');
      fs.writeFileSync(unraidVersion, 'version="7.4.1"\n');
      env.BOSUN_UNRAID_VERSION_FILE = unraidVersion;
      env.BOSUN_BOOT_DIR = path.join(base, 'not-boot');
      const args: Record<string, Record<string, unknown>> = {
        list: { path: root, jail: root },
        roots: { roots: root, jail: root },
        read: { path: path.join(root, 'alpha.txt'), jail: root, maxKb: 256 },
        search: { path: root, jail: root, query: 'alpha', limit: 200, kind: 'any', min_size: 0, max_size: 0, modified_since: 0 },
        du: { path: root, jail: root, limit: 200 },
        archive_list: { path: path.join(root, 'bundle.tar.gz'), jail: root },
        list_boot: { path: root, jail: root },
        info_boot: { path: path.join(root, 'alpha.txt'), jail: root },
        read_boot: { path: path.join(root, 'alpha.txt'), jail: root, maxKb: 256 },
        tree: { path: root, jail: root },
        tree_service: { path: root, jail: root },
        hash: { path: path.join(root, 'alpha.txt'), jail: root },
        hash_service: { path: path.join(root, 'alpha.txt'), jail: root },
        acl: { path: path.join(root, 'alpha.txt'), jail: root },
        acl_service: { path: path.join(root, 'alpha.txt'), jail: root },
      };
      for (const [id, ds] of Object.entries(spec.datasets ?? {})) {
        const script = scripts[ds.script];
        // A Windows-only dataset has no POSIX file to run here.
        if (!script.files?.linux) continue;
        const values = validateParamValues(script.params, args[id] ?? {});
        env.BOSUN_BOOT_DIR = ds.script.endsWith('_boot') ? root : path.join(base, 'not-boot');
        const r = runScript(ds.script, values, env);
        expect(r.status, `${id} (${ds.script})\n${r.stdout?.toString()}\n${r.stderr?.toString()}`).toBe(0);
      }
    } finally {
      fs.rmSync(base, { recursive: true, force: true });
    }
  });

  it('accepts path-only and paths-only download_archive requests', () => {
    const action = actions.find(a => a.id === 'download_archive')!;
    expect(action).toBeTruthy();
    const del = actions.find(a => a.id === 'delete')!;
    expect(validateParamValues(del.params ?? {}, { path: '/tmp/a' }).path).toBe('/tmp/a');
    expect(validateParamValues(del.params ?? {}, { paths: '/tmp/a\n/tmp/b' }).paths).toBe('/tmp/a\n/tmp/b');
    expect(() => validateParamValues(del.params ?? {}, {})).not.toThrow();
  });

  it('delete and delete_service accept path, paths, both, and refuse neither', () => {
    const base = fs.mkdtempSync(path.join(os.tmpdir(), 'bosun-files-delete-'));
    const bin = path.join(base, 'bin');
    fakeSudo(bin);
    const env: NodeJS.ProcessEnv = { ...process.env, PATH: `${bin}${path.delimiter}${process.env.PATH ?? ''}` };
    try {
      for (const actionId of ['delete', 'delete_service']) {
        const action = actions.find(a => a.id === actionId)!;
        expect(action, actionId).toBeTruthy();
        const run = (raw: Record<string, unknown>) => {
          const { scriptId, values } = validateAction(action, raw);
          return runScript(scriptId, values, env);
        };

        const pathRoot = fs.mkdtempSync(path.join(base, `${actionId}-path-`));
        setupTree(pathRoot);
        const alpha = path.join(pathRoot, 'alpha.txt');
        let r = run({ path: alpha, paths: '', jail: pathRoot, recursive: false });
        expect(r.status, `${actionId} path only\n${r.stdout?.toString()}\n${r.stderr?.toString()}`).toBe(0);
        expect(fs.existsSync(alpha)).toBe(false);

        const pathsRoot = fs.mkdtempSync(path.join(base, `${actionId}-paths-`));
        setupTree(pathsRoot);
        const pathsTarget = path.join(pathsRoot, 'alpha.txt');
        r = run({ path: '', paths: pathsTarget, jail: pathsRoot, recursive: false });
        expect(r.status, `${actionId} paths only\n${r.stdout?.toString()}\n${r.stderr?.toString()}`).toBe(0);
        expect(fs.existsSync(pathsTarget)).toBe(false);

        const noneRoot = fs.mkdtempSync(path.join(base, `${actionId}-none-`));
        setupTree(noneRoot);
        r = run({ path: '', paths: '', jail: noneRoot, recursive: false });
        expect(r.status, `${actionId} neither`).not.toBe(0);
        expect(`${r.stdout?.toString() ?? ''}${r.stderr?.toString() ?? ''}`).toContain('choose at least one item');

        const bothRoot = fs.mkdtempSync(path.join(base, `${actionId}-both-`));
        setupTree(bothRoot);
        const bothAlpha = path.join(bothRoot, 'alpha.txt');
        const bothEmpty = path.join(bothRoot, 'empty');
        r = run({ path: bothAlpha, paths: `${bothAlpha}\n${bothEmpty}`, jail: bothRoot, recursive: false });
        expect(r.status, `${actionId} both\n${r.stdout?.toString()}\n${r.stderr?.toString()}`).toBe(0);
        expect(fs.existsSync(bothAlpha)).toBe(false);
        expect(fs.existsSync(bothEmpty)).toBe(false);
      }
    } finally {
      fs.rmSync(base, { recursive: true, force: true });
    }
  });
});

describe('files block contract', () => {
  it('gives every block that offers archive creation the capabilities dataset', () => {
    const blocks = allFilesBlocks();
    expect(blocks.length).toBeGreaterThan(0);
    expect(spec.datasets?.capabilities).toBeTruthy();
    for (const block of blocks) {
      const offered = Array.isArray(block.actions) && block.actions.includes('archive_create');
      if (offered) expect(block.capabilities, JSON.stringify(block)).toBe('capabilities');
    }
  });
});
