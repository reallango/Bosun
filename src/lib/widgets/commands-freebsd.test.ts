/** The Custom Command package runs on FreeBSD: the same POSIX script, selected by an explicit platform id. */
import { describe, it, expect } from 'vitest';
import fs from 'fs';
import path from 'path';
import { execFileSync } from 'child_process';
import { validateManifest } from './package-manifest';
import { scriptFileFor } from './runtime/legacy-keys';

const dir = path.join(__dirname, '../../../widgets/commands');
const manifest = JSON.parse(fs.readFileSync(path.join(dir, 'manifest.json'), 'utf8'));

describe('Custom Command package on FreeBSD', () => {
  it('is valid and supports freebsd next to linux and windows', () => {
    const r = validateManifest(manifest);
    expect(r.ok).toBe(true);
    expect(manifest.widgets[0].supports).toEqual(['linux', 'freebsd', 'windows']);
  });

  it('uses the shell script on freebsd and linux and the PowerShell one on windows', () => {
    const r = validateManifest(manifest);
    if (!r.ok) throw new Error('invalid');
    const script = (r.value.widgets[0].spec as unknown as { scripts: Record<string, any> }).scripts.run;
    expect(scriptFileFor(script, 'freebsd')).toBe('scripts/run.sh');
    expect(scriptFileFor(script, 'linux')).toBe('scripts/run.sh');
    expect(scriptFileFor(script, 'windows')).toBe('scripts/run.ps1');
    expect(scriptFileFor(script, 'openbsd')).toBeNull();
  });

  it('the script reports output and a non-zero exit code', () => {
    const run = (command: string) => execFileSync('sh', [path.join(dir, 'scripts/run.sh')], { env: { ...process.env, BOSUN_PARAM_command: command } }).toString();
    expect(run('echo hi')).toBe('hi\n');
    expect(run('echo oops; exit 3')).toBe('oops\n(the command exited with code 3)\n');
  });
});
