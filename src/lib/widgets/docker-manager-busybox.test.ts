import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { spawnSync, execFileSync } from 'child_process';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { dockerScriptText } from '../../../test/docker-script-text';

// The package runs on the host's /bin/sh: Alpine and most container images are busybox, whose awk, sed, date and grep are
// not GNU. These tests run the changed scripts under busybox sh with every applet (not the GNU tool of the same name) on
// PATH, and a fake docker/git that records what the script asked for.
// Alpine ships busybox as one binary without the installer applet, so `--install -s` is not an option there: the applets
// are symlinks to the real binary here instead, which busybox dispatches on argv[0] exactly the same way.
const busyboxList = spawnSync('busybox', ['--list'], { encoding: 'utf8' });
const applets = busyboxList.status === 0 ? (busyboxList.stdout ?? '').split('\n').map(l => l.trim()).filter(Boolean) : [];
const hasBusybox = applets.includes('awk') && applets.includes('sh');
const realBusybox = hasBusybox
  ? execFileSync('sh', ['-c', 'command -v busybox'], { encoding: 'utf8' }).trim()
  : '';

let root = '';
let bin = '';
let home = '';

const setup = () => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'bosun-busybox-'));
  bin = path.join(root, 'bin');
  home = path.join(root, 'home');
  fs.mkdirSync(bin);
  fs.mkdirSync(home);
  for (const applet of applets) {
    if (applet.includes('/')) continue;
    fs.symlinkSync(realBusybox, path.join(bin, applet));
  }
};

const stub = (name: string, body: string) => {
  fs.writeFileSync(path.join(bin, name), `#!/bin/sh\n${body}\n`, { mode: 0o755 });
};

/** Run one script the way the host does: busybox sh, busybox tools, the parameters as BOSUN_PARAM_*. */
const run = (script: string, params: Record<string, string> = {}, env: Record<string, string> = {}) => {
  const full: NodeJS.ProcessEnv = { PATH: bin, HOME: home, NODE_ENV: 'test', BOSUN_IDENTITY_NO_AUTO: '1' };
  for (const [k, v] of Object.entries(params)) full[`BOSUN_PARAM_${k}`] = v;
  for (const [k, v] of Object.entries(env)) full[k] = v;
  const file = path.join(bin, script);
  fs.writeFileSync(file, dockerScriptText(script));
  const r = spawnSync(path.join(bin, 'sh'), [file], { env: full, encoding: 'utf8' });
  return { stdout: r.stdout ?? '', stderr: r.stderr ?? '', status: r.status };
};

const line = (out: string, key: string): string | undefined => out.split('\n').find(l => l.startsWith(`${key}=`))?.slice(key.length + 1);

describe.skipIf(!hasBusybox)('the Docker scripts on a busybox host (Alpine)', () => {
  beforeEach(setup);
  afterEach(() => fs.rmSync(root, { recursive: true, force: true }));

  it('summary: a host with no containers reports every number the widget reads', () => {
    stub('docker', `case "$1" in
  ps) case "$*" in *'{{.Image}}'*) exit 0 ;; *-q*) exit 0 ;; *'{{.ID}}|'*) exit 0 ;; esac ;;
  *) exit 0 ;;
esac`);
    const r = run('summary.sh');
    expect(r.stdout).not.toContain('ERROR');
    expect(line(r.stdout, 'docker.available')).toBe('true');
    expect(line(r.stdout, 'docker.total')).toBe('0');
    expect(line(r.stdout, 'docker.running')).toBe('0');
    expect(line(r.stdout, 'docker.stopped')).toBe('0');
    expect(line(r.stdout, 'docker.stacks')).toBe('0');
    expect(line(r.stdout, 'docker.split')).toBe('0 running · 0 stopped');
    expect(line(r.stdout, 'docker.errors')).toBe('0');
    expect(line(r.stdout, 'docker.health_total')).toBe('0');
    expect(line(r.stdout, 'docker.healthy')).toBe('0');
    // The update numbers are filled by Bosun after it asks the registry itself; the host prints its local list.
    expect(r.stdout).toContain('BOSUN_REGISTRY_ROWS {"docker_images":0,"rows":[]}');
    expect(line(r.stdout, 'docker.updates')).toBeUndefined();
    // a percentage of nothing is not printed (the widget shows the count instead)
    expect(line(r.stdout, 'docker.running_pct')).toBeUndefined();
    expect(line(r.stdout, 'docker.healthy_pct')).toBeUndefined();
  });

  it('summary: counts running, stopped and unhealthy containers and their uptime', () => {
    stub('docker', `case "$1" in
  ps) case "$*" in
    *'{{.Image}}'*) exit 0 ;;
    *-q*) echo b1 ;;
    *'{{.ID}}|'*) printf 'b1|running|Up 2 hours (healthy)|demo\\nb2|exited|Exited (1) 2 days ago|\\nb3|restarting|Restarting (1) 5 seconds ago|demo\\n' ;;
    *) exit 0 ;;
  esac ;;
  inspect) echo '2020-01-01T00:00:00.123456789Z' ;;
  version) echo 27.3.1 ;;
  *) exit 0 ;;
esac`);
    const r = run('summary.sh');
    expect(line(r.stdout, 'docker.version')).toBe('27.3.1');
    expect(line(r.stdout, 'docker.total')).toBe('3');
    expect(line(r.stdout, 'docker.running')).toBe('1');
    expect(line(r.stdout, 'docker.stopped')).toBe('2');
    expect(line(r.stdout, 'docker.stacks')).toBe('1');
    expect(line(r.stdout, 'docker.errors')).toBe('2');
    expect(line(r.stdout, 'docker.health_total')).toBe('1');
    expect(line(r.stdout, 'docker.healthy')).toBe('1');
    expect(line(r.stdout, 'docker.healthy_pct')).toBe('100');
    expect(line(r.stdout, 'docker.running_pct')).toBe('33');
    expect(line(r.stdout, 'docker.avg_uptime')).toMatch(/^\d+$/);
  });

  it('stacks: an empty host is an empty array, and a stack carries its Git credential', () => {
    stub('docker', `case "$1" in
  ps) case "$*" in
    *'com.docker.compose.project'*) [ -f "${path.join(bin, 'ps.rows')}" ] && cat "${path.join(bin, 'ps.rows')}"; exit 0 ;;
    *) exit 0 ;;
  esac ;;
  *) exit 0 ;;
esac`);
    expect(run('stacks.sh').stdout.trim()).toBe('[]');

    fs.mkdirSync(path.join(home, 'bosun-stacks', 'demo'), { recursive: true });
    fs.writeFileSync(path.join(home, 'bosun-stacks', 'demo', 'bosun.meta'),
      'source=git\nrepo=https://github.com/owner/repo\nbranch=main\nfile=compose.yaml\nupdated=2026-11-01T00:00:00Z\ncredential=mig_git_github_com\n');
    fs.writeFileSync(path.join(bin, 'ps.rows'), 'demo\tweb\trunning\n');
    const rows = JSON.parse(run('stacks.sh').stdout);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ name: 'demo', status: 'running', source: 'git', credential: 'mig_git_github_com' });
  });

  it('container_create: a capability Docker grants by default is not elevated, SYS_ADMIN is refused', () => {
    stub('docker', `case "$1" in
  ps) exit 0 ;;
  image) echo 'sha256:${'1'.repeat(64)}' ;;
  create) echo a1b2c3d4e5f6 ;;
  inspect) echo /web ;;
  *) exit 0 ;;
esac`);
    const ok = run('container_create.sh', { settings: 'name=web\nimage=nginx:latest\ncap_add=NET_RAW', allow_risky: 'false' });
    expect(ok.stdout).not.toContain('ERROR');
    expect(ok.stdout).toContain('DONE created web');

    const refused = run('container_create.sh', { settings: 'name=web\nimage=nginx:latest\ncap_add=SYS_ADMIN', allow_risky: 'false' });
    expect(refused.stdout).toContain('ERROR: needs elevated container options (capability SYS_ADMIN)');
  });

  it('git: the credential of an entry is used when its host is spelled with capitals', () => {
    const header = path.join(bin, 'header.txt');
    stub('git', `printf '%s' "$GIT_CONFIG_VALUE_0" > "${header}"
printf 'ref: refs/heads/main\\tHEAD\\naaaa\\tHEAD\\naaaa\\trefs/heads/main\\nbbbb\\trefs/heads/dev\\n'`);
    const creds = { BOSUN_CRED_GIT_HOST: 'GitHub.com', BOSUN_CRED_GIT_TOKEN: 'tok' };
    const r = run('git_branches.sh', { repo: 'https://github.com/owner/repo' }, creds);
    expect(r.stdout).not.toContain('ERROR');
    expect(JSON.parse(r.stdout).items[0]).toEqual({ name: 'main', default: true });
    expect(fs.readFileSync(header, 'utf8')).toBe(`Authorization: Basic ${Buffer.from('x-access-token:tok').toString('base64')}`);

    const other = run('git_branches.sh', { repo: 'https://github.com/owner/repo' }, { BOSUN_CRED_GIT_HOST: 'gitlab.com', BOSUN_CRED_GIT_TOKEN: 'tok' });
    expect(other.stdout).not.toContain('ERROR');
    expect(fs.readFileSync(header, 'utf8')).toBe('');
  });

  it('container_create: the file identity is built with busybox tools and refuses root', () => {
    const args = path.join(root, 'create.args');
    stub('docker', `case "$*" in
  'create '*) printf '%s\\n' "$@" > "${args}"; echo ${'a'.repeat(64)} ;;
  'inspect --format {{.Name}} '*) echo /web ;;
  'image inspect --format {{.Id}} '*) echo sha256:img ;;
  'image inspect --format U|'*) printf 'U|\\n' ;;
esac`);
    const r = run('container_create.sh', { settings: 'name=web\nimage=nginx:1\nidentity_preset=unraid', allow_risky: 'false' });
    expect(r.stdout).not.toContain('ERROR');
    expect(r.stdout).toContain('DONE created web');
    const a = fs.readFileSync(args, 'utf8');
    expect(a).toContain('--env=PUID=99');
    expect(a).toContain('--env=UMASK=002');
    expect(a).toContain('--label=bosun.identity.preset=unraid');
    const bad = run('container_create.sh', { settings: 'name=web\nimage=nginx:1\nidentity_preset=custom\nidentity_uid=0', allow_risky: 'false' });
    expect(bad.stdout).toContain('ERROR: root cannot be a file identity');
  });

  it('identity_audit: the metadata check runs with busybox find, stat and awk', () => {
    const data = path.join(root, 'data');
    fs.mkdirSync(data);
    fs.chmodSync(data, 0o775);
    const file = path.join(data, 'wide.txt');
    fs.writeFileSync(file, 'x');
    fs.chmodSync(file, 0o666);
    const uid = (process as unknown as { getuid?: () => number }).getuid?.() ?? 0;
    const gid = (process as unknown as { getgid?: () => number }).getgid?.() ?? 0;
    stub('docker', `case "$1" in
  ps) exit 0 ;;
  inspect)
    case "$*" in
      *'UID {{json'*) printf 'UID "${uid}"\\nGID "${gid}"\\nUMASK "002"\\nGROUPS null\\nMODE "env"\\nPRESET "unraid"\\nMNT bind\\037\\037${data}\\037/data\\037true\\n' ;;
      *) exit 0 ;;
    esac ;;
esac`);
    const r = run('identity_audit.sh', { name: 'web', mode: 'full' });
    expect(r.stdout).not.toContain('ERROR');
    const j = JSON.parse(r.stdout);
    expect(j).toMatchObject({ complete: true, roots: [data], counts: { owner: 0, group: 0, mode: 1, total: 1 } });
    expect(j.examples[0]).toMatchObject({ path: file, mode: '0666', kinds: ['mode'], modeNote: 'wider' });
  });

  it('identity_check: the LinuxServer heuristic runs under busybox awk', () => {
    stub('docker', `case "$*" in
  *'--format {{.Id}}'*) echo sha256:img ;;
  *'--format U|'*) printf 'U|\\nE|PUID=99\\nL|org.opencontainers.image.vendor|linuxserver.io\\n' ;;
esac`);
    const r = run('identity_check.sh', { image: 'nginx:1' });
    expect(r.stdout).not.toContain('ERROR');
    const j = JSON.parse(r.stdout);
    expect(j).toMatchObject({ local: true, honorsPuid: 'yes', suggestedMode: 'env', vendor: 'linuxserver.io' });
  });

  it('backup_run: a destination inside the settings blob is refused, not silently ignored', () => {
    stub('docker', `case "$1" in
  ps) case "$*" in *-aq*) exit 0 ;; esac ;;
  inspect) exit 0 ;;
  *) exit 0 ;;
esac`);
    const r = run('backup_run.sh', {
      mode: 'run', kind: 'container', name: 'web', settings: 'destination=abc\nvolumes=true\binds=false\nimage=false',
    }, {
      BOSUN_CRED_BACKUP_DESTINATION_REPOSITORY: path.join(root, 'repo'),
      BOSUN_CRED_BACKUP_DESTINATION_PASSWORD: 'pw',
    });
    expect(r.stdout).toContain("ERROR: unknown backup setting 'destination'");
  });
});
