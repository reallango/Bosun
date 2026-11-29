import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { spawnSync } from 'child_process';
import { buildScriptInvocation } from './runtime/script-run';

// The reachability check script against a fake `docker`, `curl` and `wget`. Every call is logged with its exact
// arguments, so what reaches Docker and curl can be compared argument by argument.
const hasSh = (process.platform !== 'win32' || !!process.env.BOSUN_TEST_SH) && spawnSync('sh', ['-c', 'exit 0']).status === 0;
const file = fs.readFileSync(path.join(process.cwd(), 'widgets', 'docker', 'scripts', 'reachability_check.sh'), 'utf8');

let bin = '';
let log = '';
beforeEach(() => {
  bin = fs.mkdtempSync(path.join(os.tmpdir(), 'bosun-reach-'));
  log = path.join(bin, 'calls.log');
  fs.writeFileSync(log, '');
});
afterEach(() => { fs.rmSync(bin, { recursive: true, force: true }); });

const fake = (name: string, body: string) => fs.writeFileSync(path.join(bin, name), `#!/bin/sh
${body}
`, { mode: 0o755 });

const docker = () => fake('docker', `case "$1" in
  ps) exit 0 ;;
  inspect)
    case "$5" in
      *State.Status*) echo "\${STATE:-running}" ;;
      *Aliases*) echo "\${ALIASES:-}" ;;
      *NetworkSettings.Networks*) printf '%s\\n' "\${NETS:-}" ;;
    esac ;;
  network)
    case "$5" in
      *IPv4Address*) case "$5" in *"eq \\$c.Name \\"\${RESOLVE_NAME:-}\\""*) echo "\${RESOLVE_IP:-}" ;; esac ;;
      *) printf '%s\\n' "\${NAMES:-}" ;;
    esac ;;
esac`);
const curl = () => fake('curl', `{ echo "CALL curl"; for a in "$@"; do printf 'ARG %s\\n' "$a"; done; } >> "$LOG"
case "\${CURL_FAIL:-}" in 1) echo 'curl: (28) timed out' >&2; exit 28 ;; esac
printf '%s' "\${CURL_STATUS:-200}"`);
const wget = () => fake('wget', `{ echo "CALL wget"; for a in "$@"; do printf 'ARG %s\\n' "$a"; done; } >> "$LOG"
echo '  HTTP/1.1 200 OK' >&2
exit 0`);
const python3 = () => fake('python3', `{ echo "CALL python3"; for a in "$@"; do printf 'ARG %s\\n' "$a"; done; } >> "$LOG"
echo 'OK 200'
exit 0`);
/** Keep only the shell tools the script needs, plus whatever fakes the test installed. */
const minimalPath = () => {
  for (const tool of ['sh', 'cat', 'rm', 'sed', 'tr', 'date', 'tail', 'mktemp', 'awk']) {
    const target = path.join(bin, tool);
    if (fs.existsSync(target)) continue;
    const found = spawnSync('sh', ['-c', `command -v ${tool}`], { encoding: 'utf8' }).stdout.trim();
    if (found) fs.symlinkSync(found, target);
  }
};

const calls = (): string[][] => {
  const out: string[][] = [];
  for (const line of fs.readFileSync(log, 'utf8').split('\n')) {
    if (line.startsWith('CALL ')) out.push([line.slice(5)]);
    else if (line.startsWith('ARG ') && out.length) out[out.length - 1].push(line.slice(4));
  }
  return out;
};
const curlCalls = () => calls().filter(c => c[0] === 'curl').map(c => c.slice(1));
const wgetCalls = () => calls().filter(c => c[0] === 'wget').map(c => c.slice(1));
const pythonCalls = () => calls().filter(c => c[0] === 'python3').map(c => c.slice(1));

const run = (params: Record<string, string> = {}, extraEnv: Record<string, string> = {}) => {
  const values = { container: 'cloudflared', url: 'http://bosun:3042/api/health', network: '', timeout_s: '5', accept: '200-399', ...params };
  const inv = buildScriptInvocation('linux', file, values, { stdinParams: [] });
  return spawnSync('sh', ['-c', inv.command], {
    input: inv.stdin, encoding: 'utf8', cwd: bin,
    env: { ...process.env, PATH: `${bin}${path.delimiter}${process.env.PATH}`, LOG: log, ...extraEnv },
  });
};
const row = (params: Record<string, string> = {}, extraEnv: Record<string, string> = {}): Record<string, unknown> => JSON.parse(run(params, extraEnv).stdout.trim());

describe('the reachability check script', () => {
  beforeEach(() => { docker(); curl(); });

  it.skipIf(!hasSh)('resolves a container alias on the chosen network and keeps the Host header and port', () => {
    const r = run(
      { container: 'cloudflared', url: 'http://db:5432/health', network: 'cnet', accept: '200-299' },
      { NAMES: 'postgres', ALIASES: 'db pg', RESOLVE_NAME: 'postgres', RESOLVE_IP: '172.18.0.5/16', CURL_STATUS: '204' },
    );
    const parsed = JSON.parse(r.stdout.trim());
    expect(r.status).toBe(0);
    expect(parsed).toMatchObject({ container_state: 'running', ok: true, status: 204, resolved_via: '172.18.0.5 (cnet)' });
    expect(curlCalls()[0]).toEqual(expect.arrayContaining(['--resolve', 'db:5432:172.18.0.5', 'http://db:5432/health']));
  });

  it.skipIf(!hasSh)('uses the URL as it is when its host names no container', () => {
    const parsed = row({ url: 'http://example.com:8080/ping' }, { RESOLVE_NAME: '__none__', CURL_STATUS: '200' });
    expect(parsed).toMatchObject({ ok: true, status: 200, resolved_via: 'example.com (not resolved)' });
    expect(curlCalls()[0]).toContain('http://example.com:8080/ping');
    expect(curlCalls()[0]).not.toContain('--resolve');
  });

  it.skipIf(!hasSh)('wget requests the exact path, including no path and a query string', () => {
    fs.rmSync(path.join(bin, 'curl'), { force: true });
    wget();
    minimalPath();
    const cases: [string, string][] = [
      ['http://bosun:3042/api/health', 'http://172.18.0.9:3042/api/health'],
      ['http://bosun:3042', 'http://172.18.0.9:3042/'],
      ['http://bosun:3042/api/health?x=1', 'http://172.18.0.9:3042/api/health?x=1'],
    ];
    for (const [url, expected] of cases) {
      fs.writeFileSync(log, '');
      expect(row({ url, network: 'cnet' }, { RESOLVE_NAME: 'bosun', RESOLVE_IP: '172.18.0.9/16', PATH: bin })).toMatchObject({ ok: true, status: 200 });
      expect(wgetCalls()[0].at(-1), url).toBe(expected);
    }
  });

  it.skipIf(!hasSh)('python3 requests the exact path, including no path and a query string', () => {
    fs.rmSync(path.join(bin, 'curl'), { force: true });
    fs.rmSync(path.join(bin, 'wget'), { force: true });
    python3();
    minimalPath();
    const cases: [string, string][] = [
      ['http://bosun:3042/api/health', 'http://172.18.0.9:3042/api/health'],
      ['http://bosun:3042', 'http://172.18.0.9:3042/'],
      ['http://bosun:3042/api/health?x=1', 'http://172.18.0.9:3042/api/health?x=1'],
    ];
    for (const [url, expected] of cases) {
      fs.writeFileSync(log, '');
      expect(row({ url, network: 'cnet' }, { RESOLVE_NAME: 'bosun', RESOLVE_IP: '172.18.0.9/16', PATH: bin })).toMatchObject({ ok: true, status: 200 });
      expect(pythonCalls()[0][1], url).toBe(expected);
    }
  });

  it.skipIf(!hasSh)('accepts only the status ranges it was given', () => {
    expect(row({}, { RESOLVE_IP: '172.18.0.9/16', CURL_STATUS: '404' })).toMatchObject({ ok: false, status: 404, error: 'the URL answered with status 404' });
    expect(row({ accept: '400-499' }, { RESOLVE_IP: '172.18.0.9/16', CURL_STATUS: '404' })).toMatchObject({ ok: true, status: 404 });
    expect(row({ accept: '200,204,301-302' }, { RESOLVE_IP: '172.18.0.9/16', CURL_STATUS: '204' })).toMatchObject({ ok: true });
  });

  it.skipIf(!hasSh)('records a timeout as a failure without a status', () => {
    const parsed = row({}, { CURL_FAIL: '1' });
    expect(parsed).toMatchObject({ ok: false, status: null, container_state: 'running' });
    expect(String(parsed.error)).toContain('timed out');
  });

  it.skipIf(!hasSh)('records a missing container and does not check the URL', () => {
    const parsed = row({}, { STATE: 'missing' });
    expect(parsed).toMatchObject({ container_state: 'missing', ok: false, status: null });
    expect(curlCalls()).toHaveLength(0);
  });

  it.skipIf(!hasSh)('reports an error when the host has no curl, wget or python3', () => {
    // Keep only the tools the script itself needs on PATH; curl, wget and python3 are then nowhere to be found.
    fs.rmSync(path.join(bin, 'curl'), { force: true });
    fs.rmSync(path.join(bin, 'wget'), { force: true });
    for (const tool of ['sh', 'cat', 'rm', 'sed', 'tr', 'date', 'tail', 'mktemp', 'awk']) {
      const found = spawnSync('sh', ['-c', `command -v ${tool}`], { encoding: 'utf8' }).stdout.trim();
      if (found) fs.symlinkSync(found, path.join(bin, tool));
    }
    const inv = buildScriptInvocation('linux', file, { container: 'cloudflared', url: 'http://example.com/', network: '', timeout_s: '5', accept: '200-399' }, { stdinParams: [] });
    const r = spawnSync('sh', ['-c', inv.command], {
      input: inv.stdin, encoding: 'utf8', cwd: bin, env: { ...process.env, PATH: bin, LOG: log },
    });
    expect(r.status).toBe(4);
    expect(r.stdout).toBe('');
    expect(r.stderr).toContain('no curl, wget or python3');
  });
});
