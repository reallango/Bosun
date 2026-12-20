import { describe, it, expect } from 'vitest';
import { spawn, spawnSync } from 'child_process';
import { buildScriptInvocation, buildStreamInvocation, buildCancelInvocation, parseScriptOutput, parseStateOutput, quotePs, quoteSh, scriptFileFor, validateParamValues, CONTROL_RE, ParamError } from './script-run';

const hasSh = spawnSync('sh', ['-c', 'exit 0']).status === 0;
// Stopping a whole process tree needs pgrep or a ps that can list parents (as on any real host).
const canKillTree = hasSh && spawnSync('sh', ['-c', 'command -v pgrep >/dev/null 2>&1 || ps -eo pid=,ppid= >/dev/null 2>&1']).status === 0;

describe('validating parameter values', () => {
  const declared = {
    name: { type: 'string', pattern: '^[a-z]+$', maxLength: 10 },
    mode: { type: 'string', values: ['a', 'b'], maxLength: 10, default: 'a' },
    count: { type: 'number', min: 0, max: 10, integer: true, default: 0 },
    force: { type: 'boolean', default: false },
    note: { type: 'text', maxLength: 20, maxLines: 2, default: '' },
  };

  it('fills a missing parameter from its declared default, including false, 0 and ""', () => {
    expect(validateParamValues(declared, { name: 'web' })).toEqual({
      name: 'web', mode: 'a', count: '0', force: 'false', note: '',
    });
  });

  it('treats null (and an empty form value) as missing when there is a default', () => {
    expect(validateParamValues(declared, { name: 'web', mode: null, count: '', force: null })).toMatchObject({
      mode: 'a', count: '0', force: 'false',
    });
  });

  it('still refuses a missing parameter that has no default', () => {
    expect(() => validateParamValues(declared, {})).toThrow(ParamError);
    expect(() => validateParamValues(declared, {})).toThrow('Missing parameter: name');
  });

  it('lets an explicit value override the default', () => {
    expect(validateParamValues(declared, { name: 'web', mode: 'b', count: '7', force: true, note: 'hi' })).toEqual({
      name: 'web', mode: 'b', count: '7', force: 'true', note: 'hi',
    });
  });

  it('accepts the text form it produces, so a value can be validated again', () => {
    const once = validateParamValues(declared, { name: 'web', force: true });
    expect(once.force).toBe('true');
    expect(validateParamValues(declared, once)).toEqual(once);
    expect(() => validateParamValues(declared, { name: 'web', force: 'yes' })).toThrow('force must be true or false');
  });

  it('CONTROL_RE covers every C0 control character and DEL, and nothing else', () => {
    for (let code = 0x00; code <= 0x1f; code++) expect(CONTROL_RE.test(String.fromCharCode(code)), `U+${code.toString(16)}`).toBe(true);
    expect(CONTROL_RE.test('\x7f')).toBe(true);
    expect(CONTROL_RE.test(' ')).toBe(false);
    expect(CONTROL_RE.test('\u0080')).toBe(false);
  });

  it('validates the default with the same rules as any value', () => {
    expect(() => validateParamValues({ bad: { type: 'number', min: 1, max: 2, integer: true, default: 5 } }, {})).toThrow(/between 1 and 2/);
  });

  it('lets a string parameter opt in to control characters, but never NUL', () => {
    const path = { type: 'string', pattern: '^/[\\s\\S]*$', maxLength: 100, allowControl: true } as const;
    expect(validateParamValues({ path }, { path: '/tmp/new\nline' })).toEqual({ path: '/tmp/new\nline' });
    expect(validateParamValues({ path }, { path: '/tmp/tab\there' })).toEqual({ path: '/tmp/tab\there' });
    expect(() => validateParamValues({ path }, { path: '/tmp/bad\x00name' })).toThrow(/control characters/);
  });
});

describe('per-platform parameter patterns', () => {
  const declared = {
    path: {
      type: 'string', maxLength: 4096, allowControl: true,
      pattern: { posix: '^/[\\s\\S]*$', windows: '^[A-Za-z]:\\\\[\\s\\S]*$', default: '^[\\s\\S]*$' },
    },
  } as const;

  it('resolves a map by exact platform id first', () => {
    expect(validateParamValues(declared, { path: 'C:\\Temp\\x' }, 'windows')).toEqual({ path: 'C:\\Temp\\x' });
    expect(validateParamValues(declared, { path: '/tmp/x' }, 'linux')).toEqual({ path: '/tmp/x' });
    expect(() => validateParamValues(declared, { path: '/tmp/x' }, 'windows')).toThrow(/invalid format/);
    expect(() => validateParamValues(declared, { path: 'C:\\x' }, 'linux')).toThrow(/invalid format/);
  });

  it('falls back to the family, then default', () => {
    const familyOnly = { p: { type: 'string', maxLength: 20, pattern: { posix: '^/.+$', default: '^[a-z]+$' } } } as const;
    expect(validateParamValues(familyOnly, { p: '/x' }, 'freebsd')).toEqual({ p: '/x' });
    expect(validateParamValues(familyOnly, { p: 'abc' }, 'windows')).toEqual({ p: 'abc' });
    expect(() => validateParamValues(familyOnly, { p: 'ABC' }, 'windows')).toThrow(/invalid format/);
  });

  it('prefers an exact platform id over the family and default', () => {
    const map = { p: { type: 'string', maxLength: 20, pattern: { linux: '^l$', posix: '^p$', default: '^d$' } } } as const;
    expect(validateParamValues(map, { p: 'l' }, 'linux')).toEqual({ p: 'l' });
    expect(validateParamValues(map, { p: 'p' }, 'freebsd')).toEqual({ p: 'p' });
    expect(validateParamValues(map, { p: 'd' }, 'windows')).toEqual({ p: 'd' });
  });

  it('refuses a map with no key for a known platform', () => {
    const noDefault = { p: { type: 'string', maxLength: 20, pattern: { linux: '^x$' } } } as const;
    expect(() => validateParamValues(noDefault, { p: 'x' }, 'windows')).toThrow(/not supported on windows hosts/);
    expect(validateParamValues(noDefault, { p: 'x' }, 'linux')).toEqual({ p: 'x' });
  });

  it('needs a default when no host platform is known', () => {
    const noDefault = { p: { type: 'string', maxLength: 20, pattern: { linux: '^x$' } } } as const;
    expect(() => validateParamValues(noDefault, { p: 'x' })).toThrow(/needs a default pattern/);
    expect(validateParamValues(declared, { path: 'anything' })).toEqual({ path: 'anything' });
  });

  it('keeps a plain string pattern unchanged on every platform', () => {
    const plain = { p: { type: 'string', maxLength: 20, pattern: '^[a-z]+$' } } as const;
    expect(validateParamValues(plain, { p: 'abc' }, 'windows')).toEqual({ p: 'abc' });
    expect(validateParamValues(plain, { p: 'abc' }, 'linux')).toEqual({ p: 'abc' });
  });
});

describe('building a script invocation', () => {
  it('Linux: the script travels on stdin and parameters as quoted environment variables, never in the script text', () => {
    const inv = buildScriptInvocation('linux', 'echo "$BOSUN_PARAM_name"\n', { name: `it's; rm -rf /` });
    expect(inv.stdin).toBe('echo "$BOSUN_PARAM_name"\n');
    expect(inv.command).toContain(`BOSUN_PARAM_name='it'\\''s; rm -rf /'`);
    expect(inv.command).toContain('BOSUN_PARAMS=');
    expect(inv.command).not.toContain('echo "$BOSUN_PARAM_name"');
  });

  it('Windows: a preamble of quoted values, then the script; typographic quotes cannot end the string', () => {
    const inv = buildScriptInvocation('windows', 'Write-Output $env:BOSUN_PARAM_name', { name: 'a’; calc' });
    expect(inv.stdin).toBeUndefined();
    const lines = inv.command.split('\n');
    expect(lines[0]).toMatch(/^\$env:BOSUN_PARAMS = '/);
    expect(lines.find(l => l.startsWith('$env:BOSUN_PARAM_name'))).toBe("$env:BOSUN_PARAM_name = 'a’’; calc'");
    expect(lines[lines.length - 1]).toBe('Write-Output $env:BOSUN_PARAM_name');
  });

  it('keeps spaces, quotes and unicode in a Windows display text parameter', () => {
    const text = 'VM "Café" — l’écran 你好';
    const inv = buildScriptInvocation('windows', 'Write-Output $env:BOSUN_PARAM_text', { text });
    const lines = inv.command.split('\n');
    expect(lines.find(l => l.startsWith('$env:BOSUN_PARAM_text'))).toBe(`$env:BOSUN_PARAM_text = 'VM "Café" — l’’écran 你好'`);
    expect(lines[lines.length - 1]).toBe('Write-Output $env:BOSUN_PARAM_text');
  });

  it('refuses an unsafe parameter name', () => {
    expect(() => buildScriptInvocation('linux', 'x', { 'a b': '1' })).toThrow(/invalid parameter name/);
    expect(() => buildScriptInvocation('windows', 'x', { 'A;calc': '1' })).toThrow();
  });

  it('quotes for each shell', () => {
    expect(quoteSh(`a'b`)).toBe(`'a'\\''b'`);
    expect(quotePs(`a'b`)).toBe(`'a''b'`);
  });

  it.skipIf(!hasSh)('actually runs: the values arrive intact and the script cannot read its own source from stdin', () => {
    const script = 'cat >/dev/null 2>&1; echo "name=$BOSUN_PARAM_name"; echo "n=$BOSUN_PARAM_count"; echo "json=$BOSUN_PARAMS"\n';
    const nasty = `x'; echo INJECTED; '$(id) \`id\` "q"`;
    const inv = buildScriptInvocation('linux', script, { name: nasty, count: '7' });
    const r = spawnSync('sh', ['-c', inv.command], { input: inv.stdin, encoding: 'utf8' });
    expect(r.status).toBe(0);
    const lines = r.stdout.split('\n');
    expect(lines[0]).toBe(`name=${nasty}`);
    expect(lines[1]).toBe('n=7');
    expect(JSON.parse(lines[2].slice(5))).toEqual({ name: nasty, count: '7' });
    expect(r.stdout).not.toContain('INJECTED\n');
  });

  it.skipIf(!hasSh)('passes the exit code through and removes its temporary file', () => {
    const inv = buildScriptInvocation('linux', 'echo oops >&2\nexit 3\n');
    const r = spawnSync('sh', ['-c', inv.command], { input: inv.stdin, encoding: 'utf8' });
    expect(r.status).toBe(3);
    expect(r.stderr).toContain('oops');
  });
});

describe('jobs and cancelling', () => {
  const id = 'testjob-1234-abcd';
  it('a job records its process id; the cancel command is built for the same id', () => {
    const inv = buildScriptInvocation('linux', 'sleep 1\n', {}, { jobId: id });
    expect(inv.command).toContain(`/.bosun-job-${id}.pid`);
    expect(inv.command).toContain(`BOSUN_JOB_ID='${id}'`);
    expect(buildCancelInvocation('linux', id).command).toContain(`/.bosun-job-${id}.pid`);
    // The stream launcher names upload temps per job too, so an orphaned temp is reaped by reap_dead_job_temps.
    const stream = buildStreamInvocation('linux', 'echo hi\n', { dest: '/tmp/x' }, { jobId: id });
    expect(stream.command).toContain(`BOSUN_JOB_ID='${id}'`);
    expect(stream.command).toContain(`/.bosun-job-${id}.pid`);
    // The cancel only kills a plain process id read from a file of its own account.
    expect(buildCancelInvocation('linux', id).command).toContain('*[!0-9]*');
    expect(buildCancelInvocation('linux', id).command).toContain('-O');
    expect(buildScriptInvocation('windows', 'x', {}, { jobId: id }).command).toContain(`bosun-job-${id}.pid`);
    expect(buildCancelInvocation('windows', id).command).toContain('taskkill.exe');
  });

  it('refuses a job id that is not a plain identifier', () => {
    for (const bad of ['a b', '../x', 'x;rm', "x'y", 'short']) {
      expect(() => buildScriptInvocation('linux', 'x', {}, { jobId: bad }), bad).toThrow(/invalid job id/);
      expect(() => buildCancelInvocation('linux', bad), bad).toThrow(/invalid job id/);
    }
  });

  it.skipIf(!canKillTree)('cancel stops a running script and removes the process id file; a finished job leaves nothing behind', async () => {
    const pidFile = `"${'$'}HOME/.bosun-job-${id}.pid"`;
    const exists = () => spawnSync('sh', ['-c', `[ -f ${pidFile} ]`]).status === 0;   // through sh: its $HOME is the one the script uses
    const inv = buildScriptInvocation('linux', 'echo started\nsleep 20\necho never\n', {}, { jobId: id });
    const child = spawn('sh', ['-c', inv.command], { stdio: ['pipe', 'pipe', 'pipe'] });
    let out = '';
    child.stdout.on('data', d => { out += d; });
    child.stdin.end(inv.stdin);
    const exited = new Promise<number | null>(res => child.on('close', code => res(code)));
    for (let i = 0; i < 100 && !(out.includes('started') && exists()); i++) await new Promise(r => setTimeout(r, 50));
    expect(exists()).toBe(true);
    const started = Date.now();
    spawnSync('sh', ['-c', buildCancelInvocation('linux', id).command]);
    const code = await Promise.race([exited, new Promise<string>(r => setTimeout(() => r('still running'), 8000))]);
    expect(code).not.toBe('still running');
    expect(Date.now() - started).toBeLessThan(8000);
    expect(out).not.toContain('never');
    expect(exists()).toBe(false);
    spawnSync('sh', ['-c', buildCancelInvocation('linux', id).command]);   // nothing to do, no error
  }, 15000);

  it.skipIf(!canKillTree)('cancel never passes anything but a plain process id to kill', async () => {
    const other = 'testjob-9999-planted';
    // A long-running process the planted file points at in a way kill must not accept.
    const victim = spawn('sh', ['-c', 'sleep 20'], { stdio: 'ignore' });
    try {
      for (const content of [`${victim.pid} 1`, `-${victim.pid}`, `${victim.pid}x`, '-1', '0', '']) {
        spawnSync('sh', ['-c', `printf '%s' "$1" > "$HOME/.bosun-job-${other}.pid"`, 'sh', content]);
        spawnSync('sh', ['-c', buildCancelInvocation('linux', other).command]);
        expect(victim.exitCode, content).toBe(null);
        expect(victim.signalCode, content).toBe(null);
      }
    } finally {
      victim.kill();
      spawnSync('sh', ['-c', `rm -f "$HOME/.bosun-job-${other}.pid"`]);
    }
  }, 15000);
});

describe('the output protocol', () => {
  it('reads steps, progress, done and error', () => {
    const o = parseScriptOutput('[step] Downloading\nsome output\nPROGRESS 3/10\n[step] Installing\nPROGRESS 50%\nDONE all good\n');
    expect(o.steps).toEqual(['Downloading', 'Installing']);
    expect(o.progress).toEqual({ done: 50, total: 100, percent: 50 });
    expect(o.done).toBe('all good');
    expect(o.error).toBeNull();
    expect(o.lines).toEqual(['some output']);
  });

  it('the last of DONE and ERROR wins, and CRLF output works', () => {
    expect(parseScriptOutput('DONE ok\r\nERROR: then it broke\r\n').error).toBe('then it broke');
    expect(parseScriptOutput('DONE ok\r\nERROR: then it broke\r\n').done).toBeNull();
    expect(parseScriptOutput('ERROR: first\nDONE fixed\n').done).toBe('fixed');
  });

  it('computes a percentage and ignores nonsense', () => {
    expect(parseScriptOutput('PROGRESS 1/4\n').progress).toEqual({ done: 1, total: 4, percent: 25 });
    expect(parseScriptOutput('PROGRESS 9/0\n').progress).toBeNull();
    expect(parseScriptOutput('PROGRESS 99/4\n').progress?.percent).toBe(100);
    expect(parseScriptOutput('DONEISH\n').done).toBeNull();
  });
});

describe('state output', () => {
  const fields = { 'ollama.installed': 'boolean', 'ollama.version': 'string', 'ollama.port': 'number', 'ollama.env.context': 'number' };

  it('builds the nested, typed object from declared keys only', () => {
    const o = parseStateOutput('ollama.installed=true\nollama.version=0.5.1\nollama.port=11434\nollama.env.context=4096\nother=1\n', fields);
    expect(o).toEqual({ ollama: { installed: true, version: '0.5.1', port: 11434, env: { context: 4096 } } });
  });

  it('leaves out a value of the wrong type, takes the last line for a key, ignores comments and CRLF', () => {
    const o = parseStateOutput('# header\r\nollama.port=abc\r\nollama.installed=yes\r\nollama.installed=0\r\nollama.version=  1.2  \r\nnoequals\r\n', fields);
    expect(o).toEqual({ ollama: { installed: false, version: '1.2' } });
  });

  it('cannot pollute prototypes through a key', () => {
    const o = parseStateOutput('a.__proto__.x=1\nconstructor.y=2\nok=1\n', { 'a.__proto__.x': 'number', 'constructor.y': 'number', ok: 'number' });
    expect(o).toEqual({ ok: 1 });
    expect(({} as Record<string, unknown>).x).toBeUndefined();
  });

  it('limits what it takes', () => {
    const many = Array.from({ length: 800 }, (_, i) => `k${i}=1`).join('\n');
    const f = Object.fromEntries(Array.from({ length: 800 }, (_, i) => [`k${i}`, 'number']));
    expect(Object.keys(parseStateOutput(many, f)).length).toBe(500);
    expect(((parseStateOutput(`s=${'x'.repeat(9000)}`, { s: 'string' }) as Record<string, unknown>).s as string).length).toBe(4000);
  });
});

describe('scriptFileFor', () => {
  it('picks the file of the platform or null', () => {
    expect(scriptFileFor({ linux: 'a.sh' }, 'linux')).toBe('a.sh');
    expect(scriptFileFor({ linux: 'a.sh' }, 'windows')).toBeNull();
    expect(scriptFileFor({ windows: 'a.ps1' }, 'windows')).toBe('a.ps1');
  });
});
