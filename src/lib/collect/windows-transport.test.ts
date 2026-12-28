import { describe, it, expect } from 'vitest';
import { spawnSync } from 'child_process';
import { readdirSync, readFileSync, statSync } from 'fs';
import { join } from 'path';
import { buildCommand, execScript, UTF8_OUTPUT, SCRIPT_ACK, SCRIPT_END_MARKER, SCRIPT as COLLECTOR_SCRIPT } from './windows';

const CMD_EXE_LIMIT = 8191;
/** What `execScript` adds around the script text: the UTF-8 switch in front, the launcher's end marker behind. */
const framed = (script: string) => `${UTF8_OUTPUT}${script}\n${SCRIPT_END_MARKER}\n`;

/** The launcher answers with SCRIPT_ACK before it runs anything; the transport strips that line (collect/ssh). */
const withoutAck = (text: string) => text.replace(new RegExp(`^${SCRIPT_ACK}\r?\n`), '');

/** The pwsh arguments of a transport command line: the same text, run by pwsh instead of powershell.exe. */
function pwshArgs(command: string): string[] {
  const m = /^@powershell\.exe (.+) -Command "([\s\S]*)"$/.exec(command);
  if (!m) throw new Error(`unexpected transport command line: ${command}`);
  return [...m[1].split(' '), '-Command', m[2]];
}

// pwsh is not on every machine (CI has no PowerShell); a pwsh that cannot even start (no libicu) counts as absent.
const pwsh = (() => {
  const probe = spawnSync('pwsh', ['-NoLogo', '-NoProfile', '-NonInteractive', '-Command', 'exit 0'], {
    encoding: 'utf8',
    // A Linux pwsh without libicu aborts unless it runs without globalization; harmless elsewhere.
    env: { ...process.env, DOTNET_SYSTEM_GLOBALIZATION_INVARIANT: '1' },
  });
  return probe.status === 0 ? 'pwsh' : null;
})();

describe('Windows script transport', () => {
  it('keeps the command line short and constant, with the script on stdin', () => {
    const small = execScript('Write-Output connected');
    const big = `Write-Output '${'x'.repeat(50 * 1024)}'`;
    const large = execScript(big);

    for (const inv of [small, large]) {
      expect(inv.command).toMatch(/^@powershell\.exe -NoLogo -NoProfile -NonInteractive -Command "/);
      // Short and constant: the same line for any script, well under cmd.exe's limit.
      expect(inv.command.length).toBeLessThan(1024);
      expect(inv.command.length).toBeLessThan(CMD_EXE_LIMIT);
      // nothing that looks like an encoded payload
      expect(inv.command).not.toMatch(/[A-Za-z0-9+/]{100,}/);
    }
    expect(small.stdin).toBe(framed('Write-Output connected'));
    expect(large.stdin).toBe(framed(big));
    expect(large.stdin).not.toContain('\u0000');
  });

  it('runs the script as one script block, so multi-line constructs survive', () => {
    const { command } = execScript('function f {\n  1\n}\nf');
    // `-Command -` alone would read stdin line by line and fail on a block spanning several lines.
    expect(command).not.toMatch(/-Command -"?$/);
    expect(command).toContain('[ScriptBlock]::Create(');
    // Dot-sourced, not called with &: a called block gets its own scope, and `$script:` writes from functions in it
    // land in the caller's scope, which lost every result of the VM scan live on Windows Server 2025.
    expect(command).toContain('; . ([ScriptBlock]::Create(');
    expect(command).not.toContain('& ([ScriptBlock]');
    // The child's output is decoded with Console.OutputEncoding, so it is switched to UTF-8 first (guarded).
    expect(command).toContain('try { [Console]::OutputEncoding=[Text.Encoding]::UTF8 } catch {}');
    // The only reader is PowerShell's own `$input` (cmd.exe, Windows OpenSSH's exec shell, leaves `$` alone); the rest
    // is the launcher's own line buffer, up to the end marker.
    expect(command.match(/\$input\b/g)).toEqual(['$input']);
    expect(command).toContain(`foreach ($bosunLine in $input)`);
    expect(command).toContain(`-ceq '${SCRIPT_END_MARKER}'`);
    expect(command).toContain('exit 97');
  });

  it('reads the script only through $input (5.1 hangs in a direct stdin read when the data arrives late)', () => {
    const { command } = execScript('Write-Output x');
    // `$input` is the host's own reader; a direct read hangs, and a second reader (findstr) loses data to the host.
    expect(command).toContain('($bosunIn.ToArray() -join [char]10)');
    expect(command).not.toContain('OpenStandardInput');
    expect(command).not.toContain('[Console]::In.');
    expect(command).not.toContain('findstr');
    // `$input` has decoded the bytes with the console code page: they are turned back into bytes and read as UTF-8.
    expect(command).toContain('[Text.Encoding]::UTF8.GetString([Console]::InputEncoding.GetBytes(($bosunIn.ToArray() -join [char]10)))');
  });

  it('never builds a compressed or encoded bootstrap', () => {
    for (const inv of [execScript('x'.repeat(20_000)), buildCommand(['stat', 'mem'])]) {
      const all = `${inv.command}\n${inv.stdin}`;
      expect(all).not.toContain('GZipStream');
      expect(all).not.toContain('FromBase64String');
      expect(inv.command).not.toMatch(/\b(iex|Invoke-Expression)\b/);
      expect(inv.command).not.toContain('-EncodedCommand');
    }
  });

  it('still carries the whole collector script', () => {
    const inv = buildCommand(['stat']);
    expect(inv.stdin).toContain(COLLECTOR_SCRIPT);
    expect(inv.stdin.startsWith(UTF8_OUTPUT + "$Probes = @('stat')")).toBe(true);
  });

  it('has no stager shape left anywhere in src (non-test files)', () => {
    const offenders: string[] = [];
    const walk = (dir: string) => {
      for (const name of readdirSync(dir)) {
        const path = join(dir, name);
        if (statSync(path).isDirectory()) { walk(path); continue; }
        if (!/\.(js|mjs|cjs|ts|tsx)$/.test(name) || /\.test\.(js|ts|tsx)$/.test(name)) continue;
        const text = readFileSync(path, 'utf8');
        const decodes = /FromBase64String|CompressionMode/.test(text);
        const evaluates = /\biex\b|Invoke-Expression/.test(text);
        if (/GZipStream/.test(text) || (decodes && evaluates)) offenders.push(path);
      }
    };
    walk(join(process.cwd(), 'src'));
    expect(Array.from(new Set(offenders))).toEqual([]);
  });

  it.skipIf(!pwsh)('round-trips a multi-line script, its stdout and its exit code through pwsh', () => {
    const script = [
      '$ErrorActionPreference = "Stop"',
      'function Get-Greeting($who) { "hello $who" }',
      '$text = @"',
      'line one',
      'line two',
      '"@',
      'try {',
      '  Write-Output $text',
      '  Write-Output (Get-Greeting \'windows\')',
      '  throw "not reached"',
      '} catch {',
      '  Write-Output ("caught: " + $_.Exception.Message)',
      '}',
      'exit 3',
    ].join('\n');
    const inv = execScript(script);
    const r = spawnSync(pwsh as string, pwshArgs(inv.command), {
      input: inv.stdin,
      encoding: 'utf8',
      env: { ...process.env, DOTNET_SYSTEM_GLOBALIZATION_INVARIANT: '1' },
    });
    expect(withoutAck(r.stdout)).toContain('line one\nline two');
    expect(withoutAck(r.stdout)).toContain('hello windows');
    expect(withoutAck(r.stdout)).toContain('caught: not reached');
    expect(r.status).toBe(3);
  });

  it.skipIf(!pwsh)('keeps non-ASCII script text intact through the stdin transport', () => {
    const script = 'Write-Output \'caf\u00e9 \u2713 done\'';
    const inv = execScript(script);
    const r = spawnSync(pwsh as string, pwshArgs(inv.command), {
      input: inv.stdin,
      encoding: 'utf8',
      env: { ...process.env, DOTNET_SYSTEM_GLOBALIZATION_INVARIANT: '1' },
    });
    expect(r.stdout.startsWith(SCRIPT_ACK)).toBe(true);
    expect(withoutAck(r.stdout).trim()).toBe('caf\u00e9 \u2713 done');
    expect(r.status).toBe(0);
  });
});
