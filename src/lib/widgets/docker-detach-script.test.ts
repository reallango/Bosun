import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { spawnSync } from 'child_process';
import { buildScriptInvocation, parseScriptOutput } from './runtime/script-run';
import { dockerScriptText } from '../../../test/docker-script-text';

// The detach_up branch of widgets/docker/scripts/stack_action.sh against a fake `curl` and a fake `docker` on the PATH:
// Portainer's DELETE must happen first, the stack must be started again after it, and the API key must never reach a
// command line (it travels in the script text on stdin and in a private curl config file that is removed).
const hasSh = (process.platform !== 'win32' || !!process.env.BOSUN_TEST_SH) && spawnSync('sh', ['-c', 'exit 0']).status === 0;
const script = dockerScriptText('stack_action.sh');
const KEY = 'ptr_kT3n+Zq0v8Yb/9XwL2mHcR5uJp1sGdE7aN4oQiBf6Vk=';

let bin = '';
let home = '';
let log = '';

const params = { name: 'bosun', op: 'detach_up', url: 'https://portainer.example:9443', id: '8', endpoint: '3', insecure: 'true' };

beforeEach(() => {
  bin = fs.mkdtempSync(path.join(os.tmpdir(), 'bosun-detach-bin-'));
  home = fs.mkdtempSync(path.join(os.tmpdir(), 'bosun-detach-home-'));
  log = path.join(bin, 'calls.log');
  fs.writeFileSync(log, '');
  fs.mkdirSync(path.join(home, 'bosun-stacks', 'bosun'), { recursive: true });
  fs.writeFileSync(path.join(home, 'bosun-stacks', 'bosun', 'compose.yaml'), 'services: {}\n');
  fs.writeFileSync(path.join(bin, 'docker'), `#!/bin/sh
[ "$1" = ps ] && [ $# -eq 1 ] && exit 0
{ echo "CALL docker"; for a in "$@"; do printf 'ARG %s\\n' "$a"; done; } >> "$LOG"
exit 0
`, { mode: 0o755 });
  fs.writeFileSync(path.join(bin, 'curl'), `#!/bin/sh
{ echo "CALL curl"; for a in "$@"; do printf 'ARG %s\\n' "$a"; done; } >> "$LOG"
out=''; cfg=''; prev=''
for a in "$@"; do
  case "$prev" in -o) out=$a ;; -K) cfg=$a ;; esac
  prev=$a
done
if [ -n "$cfg" ]; then
  if grep -Fq 'X-API-Key: ${KEY}' "$cfg" 2>/dev/null; then echo "KEYFILE ok $cfg" >> "$LOG"; fi
  echo "KEYFILE value $(sed -n 's/^header = "X-API-Key: \\(.*\\)"$/\\1/p' "$cfg" 2>/dev/null)" >> "$LOG"
  echo "KEYFILE mode $(stat -c '%a' "$cfg" 2>/dev/null)" >> "$LOG"
fi
[ -z "$out" ] || printf '%s' "$CURL_BODY" > "$out"
printf '%s' "$CURL_STATUS"
`, { mode: 0o755 });
});
afterEach(() => { fs.rmSync(bin, { recursive: true, force: true }); fs.rmSync(home, { recursive: true, force: true }); });

const run = (secrets: Record<string, string>, env: Record<string, string> = {}) => {
  const inv = buildScriptInvocation('linux', script, params, { secrets });
  return spawnSync('sh', ['-c', inv.command], {
    input: inv.stdin, encoding: 'utf8', cwd: bin,
    env: { ...process.env, PATH: `${bin}${path.delimiter}${process.env.PATH}`, HOME: home, LOG: log, ...env },
  });
};
const waitFor = async (file: string, ms = 5000) => {
  const until = Date.now() + ms;
  while (Date.now() < until) { if (fs.existsSync(file)) return; await new Promise(r => setTimeout(r, 50)); }
  throw new Error(`timed out waiting for ${file}`);
};
const outcome = async () => {
  const file = path.join(home, 'bosun-stacks', '.detach-bosun.result');
  await waitFor(file);
  return JSON.parse(fs.readFileSync(file, 'utf8')) as { ok: boolean; status: number; reason: string; up: boolean; upReason: string };
};
const calls = (): string[][] => {
  const out: string[][] = [];
  for (const line of fs.readFileSync(log, 'utf8').split('\n')) {
    if (line.startsWith('CALL ')) out.push([line.slice(5)]);
    else if (line.startsWith('ARG ') && out.length) out[out.length - 1].push(line.slice(4));
  }
  return out;
};

describe('detach_up: this node\'s own stack, handed over from Portainer', () => {
  it.skipIf(!hasSh)('sends Portainer\'s DELETE from the host, waits for it, then starts the stack again', async () => {
    const r = run({ portainer_api_key: KEY }, { CURL_STATUS: '204', CURL_BODY: '' });
    const o = parseScriptOutput(r.stdout);
    expect(o.error).toBeNull();
    expect(o.done).toBe('detach_up: bosun');
    expect(await outcome()).toEqual({ ok: true, status: 204, reason: '', up: true, upReason: '' });
    const seq = calls();
    const curlAt = seq.findIndex(c => c[0] === 'curl');
    const upAt = seq.findIndex(c => c[0] === 'docker' && c[1] === 'compose' && c.includes('up'));
    expect(curlAt).toBeGreaterThanOrEqual(0);
    expect(upAt).toBeGreaterThan(curlAt);
    expect(seq[curlAt]).toContain('https://portainer.example:9443/api/stacks/8?endpointId=3');
    expect(seq[curlAt]).toContain('-k'); // the connection accepts a self-signed certificate
    expect(seq[curlAt].join(' ')).not.toContain(KEY);
    expect(seq[curlAt].join(' ')).not.toContain('X-API-Key');
    const logText = fs.readFileSync(log, 'utf8');
    expect(logText).toContain('KEYFILE mode 600');
    const keyValue = logText.split('\n').find(l => l.startsWith('KEYFILE value '))!.slice('KEYFILE value '.length);
    expect(keyValue).toBe(KEY); // the full standard-base64 token, including + / =
    const keyFile = logText.split('\n').find(l => l.startsWith('KEYFILE ok '))!.slice('KEYFILE ok '.length);
    expect(fs.existsSync(keyFile)).toBe(false); // removed as soon as curl had read it
  });

  it.skipIf(!hasSh)('still starts the stack again when Portainer\'s DELETE fails, and records the reason', async () => {
    const r = run({ portainer_api_key: KEY }, { CURL_STATUS: '500', CURL_BODY: '{"message":"stack is in use"}\n' });
    expect(parseScriptOutput(r.stdout).error).toBeNull();
    const res = await outcome();
    expect(res.ok).toBe(false);
    expect(res.status).toBe(500);
    expect(res.reason).toContain('stack is in use');
    expect(res.up).toBe(true);
    const seq = calls();
    expect(seq.findIndex(c => c[0] === 'curl')).toBeLessThan(seq.findIndex(c => c[0] === 'docker' && c[1] === 'compose' && c.includes('up')));
  });

  it.skipIf(!hasSh)('does not pass -k when the connection is not saved as accepting a self-signed certificate', async () => {
    const inv = buildScriptInvocation('linux', script, { ...params, insecure: 'false' }, { secrets: { portainer_api_key: KEY } });
    spawnSync('sh', ['-c', inv.command], {
      input: inv.stdin, encoding: 'utf8', cwd: bin,
      env: { ...process.env, PATH: `${bin}${path.delimiter}${process.env.PATH}`, HOME: home, LOG: log, CURL_STATUS: '204', CURL_BODY: '' },
    });
    await outcome();
    const curl = calls().find(c => c[0] === 'curl')!;
    expect(curl).not.toContain('-k');
  });

  it.skipIf(!hasSh)('refuses a key with a quote, a backslash or a newline before writing any config', () => {
    for (const bad of [`${KEY}"`, `${KEY}\\`, `${KEY}\n`]) {
      const r = run({ portainer_api_key: bad });
      expect(parseScriptOutput(r.stdout).error).toMatch(/unexpected characters/);
      expect(calls().some(c => c[0] === 'curl')).toBe(false);
      expect(fs.readFileSync(log, 'utf8')).not.toContain('KEYFILE');
      expect(fs.existsSync(path.join(home, 'bosun-stacks', '.detach-bosun.result'))).toBe(false);
    }
  });

  it.skipIf(!hasSh)('refuses without the Portainer API key, and never calls curl', () => {
    const r = run({});
    expect(parseScriptOutput(r.stdout).error).toMatch(/Portainer API key did not reach this script/);
    expect(calls().some(c => c[0] === 'curl')).toBe(false);
  });

  it('keeps the key out of the command line and in the script text on stdin', () => {
    const inv = buildScriptInvocation('linux', script, params, { secrets: { portainer_api_key: KEY } });
    expect(inv.command).not.toContain(KEY);
    expect(inv.stdin).toContain('BOSUN_SECRET_portainer_api_key');
    expect(inv.stdin).toContain(KEY);
  });
});
