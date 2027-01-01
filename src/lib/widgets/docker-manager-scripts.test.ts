import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { dockerScriptText } from '../../../test/docker-script-text';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { spawnSync } from 'child_process';
import { buildScriptInvocation, parseScriptOutput } from './runtime/script-run';
import { joinRows } from './runtime/join';
import { load, Type, DEFAULT_SCHEMA } from 'js-yaml';

// The Docker manager's host scripts (widgets/docker/scripts) against a fake `docker` (and `git`) placed first on the PATH. Every
// call of the fake is logged with its exact arguments, so what reaches Docker can be compared argument by argument. A real POSIX
// shell is needed (Linux, as in the Docker build; set BOSUN_TEST_SH=1 to run them in Git Bash on Windows). The scripts are also
// checked against a real Docker daemon by hand (see the integration notes of the change), not here.
const hasSh = (process.platform !== 'win32' || !!process.env.BOSUN_TEST_SH) && spawnSync('sh', ['-c', 'exit 0']).status === 0;
const script = dockerScriptText;

let bin = '';
let log = '';
let home = '';
let capture = '';
beforeEach(() => {
  bin = fs.mkdtempSync(path.join(os.tmpdir(), 'bosun-fakedm-'));
  home = fs.mkdtempSync(path.join(os.tmpdir(), 'bosun-fakehome-'));
  capture = path.join(bin, 'capture');
  fs.mkdirSync(capture);
  log = path.join(bin, 'calls.log');
  fs.writeFileSync(log, '');
});
afterEach(() => { fs.rmSync(bin, { recursive: true, force: true }); fs.rmSync(home, { recursive: true, force: true }); });

/** A fake command: the availability probe (`docker ps` alone) answers silently, every other call is logged, then `body` answers. */
const fakeCmd = (cmd: string, body: string) => fs.writeFileSync(path.join(bin, cmd), `#!/bin/sh
${cmd === 'docker' ? '[ "$1" = ps ] && [ $# -eq 1 ] && exit 0' : ''}
${cmd === 'docker' ? '[ -z "$DOCKER_CONFIG" ] || { printf "%s" "$DOCKER_CONFIG" > "$CAPTURE/docker-config-path"; [ ! -f "$DOCKER_CONFIG/config.json" ] || cp "$DOCKER_CONFIG/config.json" "$CAPTURE/registry-config.json"; }' : ''}
line="CALL ${cmd}"
for a in "$@"; do line="$line
ARG $a"; done
printf '%s\\n' "$line" >> "$LOG"
${body}
`, { mode: 0o755 });
const fake = (body: string) => fakeCmd('docker', body);
/** Docker is not installed / not reachable: even the availability probe fails. */
const noDocker = () => fs.writeFileSync(path.join(bin, 'docker'), '#!/bin/sh\nexit 1\n', { mode: 0o755 });
/** A path as the shell sees it (on Windows, Git Bash maps C:\\Users\\...\\Temp to /tmp); identity on Linux. */
const sp = (p: string) => (process.platform === 'win32' ? spawnSync('cygpath', ['-u', p], { encoding: 'utf8' }).stdout.trim() : p);
const calls = (): string[][] => {
  const out: string[][] = [];
  for (const line of fs.readFileSync(log, 'utf8').split('\n')) {
    if (line.startsWith('CALL ')) out.push([line.slice(5)]);
    else if (line.startsWith('ARG ') && out.length) out[out.length - 1].push(line.slice(4));
  }
  return out;
};
const dockerCalls = () => calls().filter((c) => c[0] === 'docker').map((c) => c.slice(1));
const verbs = () => dockerCalls().map((c) => c.slice(0, 2).join(' '));

const run = (file: string, params: Record<string, string> = {}, extraEnv: Record<string, string> = {}) => {
  // like the runtime: the text parameters travel on stdin with the script, the rest on the command line
  const inv = buildScriptInvocation('linux', script(file), params, { stdinParams: ['settings', 'input', 'yaml', 'env', 'override', 'identity'] });
  const env: NodeJS.ProcessEnv = { ...process.env, PATH: `${bin}${path.delimiter}${process.env.PATH}`, LOG: log, HOME: home, CAPTURE: capture, BOSUN_RECREATE_WAIT: '0', BOSUN_IDENTITY_NO_AUTO: '1', ...extraEnv };
  // The host scripts now read the resolved credential, not the legacy package secrets: turn the old keys into the
  // BOSUN_CRED_* environment the runtime would export, for the repository the call passes.
  const repo = params.repo ?? '';
  const host = (/^https:\/\/([^/]+)/i.exec(repo)?.[1] ?? '').toLowerCase();
  const pickHost = (raw: string): string | null => {
    for (const item of raw.split(/[\s,;]+/)) {
      const eq = item.indexOf('=');
      if (eq > 0 && item.slice(0, eq).toLowerCase() === host) return item.slice(eq + 1);
    }
    return null;
  };
  const gitCreds = env.BOSUN_SECRET_git_credentials;
  let gitValue = gitCreds ? pickHost(gitCreds) : null;
  if (gitValue === null && env.BOSUN_SECRET_git_token && host === 'github.com') gitValue = env.BOSUN_SECRET_git_token;
  if (gitValue !== null && gitValue !== undefined) {
    const colon = gitValue.indexOf(':');
    env.BOSUN_CRED_GIT_HOST = host;
    if (colon > 0) { env.BOSUN_CRED_GIT_USERNAME = gitValue.slice(0, colon); env.BOSUN_CRED_GIT_TOKEN = gitValue.slice(colon + 1); }
    else env.BOSUN_CRED_GIT_TOKEN = gitValue;
  }
  if (env.BOSUN_SECRET_backup_repository !== undefined) env.BOSUN_CRED_BACKUP_DESTINATION_REPOSITORY = env.BOSUN_SECRET_backup_repository;
  if (env.BOSUN_SECRET_backup_password !== undefined) env.BOSUN_CRED_BACKUP_DESTINATION_PASSWORD = env.BOSUN_SECRET_backup_password;
  if (env.BOSUN_SECRET_backup_credentials !== undefined) env.BOSUN_CRED_BACKUP_DESTINATION_CREDENTIALS = env.BOSUN_SECRET_backup_credentials;
  for (const k of ['BOSUN_SECRET_git_token', 'BOSUN_SECRET_git_credentials', 'BOSUN_SECRET_backup_repository', 'BOSUN_SECRET_backup_password', 'BOSUN_SECRET_backup_credentials']) delete env[k];
  return spawnSync('sh', ['-c', inv.command], {
    input: inv.stdin, encoding: 'utf8', cwd: bin, env,
  });
};
const out = (file: string, params: Record<string, string> = {}, extraEnv: Record<string, string> = {}) => parseScriptOutput(run(file, params, extraEnv).stdout);
const ID = 'a'.repeat(64);
const NEW = 'b'.repeat(64);

describe('settings parser (container_create)', () => {
  const create = (settings: string, allow = 'false') => out('container_create.sh', { settings, allow_risky: allow });
  const ok = `name=web\nimage=nginx:alpine\n`;
  beforeEach(() => fake(`case "$1" in create) echo ${ID} ;; inspect) echo /web ;; esac`));

  it.skipIf(!hasSh)('is the very same text in create and recreate', () => {
    const block = (f: string) => /# >>> settings parser[\s\S]*# <<< settings parser/.exec(script(f))![0];
    expect(block('container_create.sh')).toBe(block('container_recreate.sh'));
    expect(block('container_create.sh').length).toBeGreaterThan(3000);
  });

  it.skipIf(!hasSh)('turns every key into exactly one docker argument, in order, and never into shell text', () => {
    const evil = '$(touch pwned); a `touch pwned2` "q" \'s\' \\ ;|&';
    const r = create([
      '# a comment', '', '   ', 'name=web', 'image=nginx:alpine',
      `env=A=${evil}`, 'env=B=', 'env=C=x=y',
      'port=127.0.0.1::80', 'port=8080:80/tcp', 'port=53:53/udp', 'port=[::1]:9000:90', 'port=3000-3002:3000-3002', 'port=81',
      'volume=data:/data', 'volume=/srv/app:/app:ro', 'tmpfs=/run', 'tmpfs=/tmp:size=10m',
      `label=a.b/c=${evil}`, 'network=mynet', 'network_alias=web1', 'network_alias=web2',
      'restart=on-failure:3', 'hostname=h1', 'user=1000:1000', 'workdir=/srv', 'memory=512', 'cpus=1.5', 'shm_size=2g',
      'dns=1.1.1.1', 'dns=9.9.9.9', 'add_host=db:10.0.0.2', 'log_driver=json-file', 'log_opt=max-size=1m', 'log_opt=max-file=3',
      'stop_signal=SIGINT', 'stop_timeout=20', 'tty=true', 'interactive=true', 'init=true', 'read_only=true',
      'health_cmd=curl -f http://localhost/ || exit 1', 'health_interval=30s', 'health_timeout=5s', 'health_retries=3',
      'cap_drop=NET_RAW', 'gpus=all',
      'entrypoint=/bin/sh', 'entrypoint=-c', `cmd=echo ${evil}`, 'cmd=--flag',
    ].join('\n'));
    expect(r.error).toBeNull();
    expect(r.done).toBe('created web');
    const [call] = dockerCalls().filter((c) => c[0] === 'create');
    expect(call).toEqual([
      'create',
      `--env=A=${evil}`, '--env=B=', '--env=C=x=y',
      '--publish=127.0.0.1::80', '--publish=8080:80/tcp', '--publish=53:53/udp', '--publish=[::1]:9000:90', '--publish=3000-3002:3000-3002', '--publish=81',
      '--volume=data:/data', '--volume=/srv/app:/app:ro', '--tmpfs=/run', '--tmpfs=/tmp:size=10m',
      `--label=a.b/c=${evil}`, '--network=mynet', '--network-alias=web1', '--network-alias=web2',
      '--hostname=h1', '--user=1000:1000', '--workdir=/srv', '--memory=512m', '--cpus=1.5', '--shm-size=2g',
      '--dns=1.1.1.1', '--dns=9.9.9.9', '--add-host=db:10.0.0.2', '--log-driver=json-file', '--log-opt=max-size=1m', '--log-opt=max-file=3',
      '--stop-signal=SIGINT', '--stop-timeout=20', '--tty', '--interactive', '--init', '--read-only',
      '--health-cmd=curl -f http://localhost/ || exit 1', '--health-interval=30s', '--health-timeout=5s', '--health-retries=3',
      '--cap-drop=NET_RAW', '--gpus=all', '--entrypoint=/bin/sh', '--name=web', '--restart=on-failure:3',
      'nginx:alpine', '-c', `echo ${evil}`, '--flag',
    ]);
    expect(fs.existsSync(path.join(bin, 'pwned'))).toBe(false);
    expect(fs.existsSync(path.join(bin, 'pwned2'))).toBe(false);
    expect(verbs()).toContain('start ' + ID);
  });

  it.skipIf(!hasSh)('treats unset checkboxes (explicit false), empty values, CRLF lines and comments as "not set"', () => {
    const r = create(['name=w', 'image=nginx', 'tty=false', 'interactive=false', 'init=false', 'read_only=false', 'privileged=false', 'pid=', 'ipc=', 'memory=', 'cpus=', 'shm_size=', 'user=', 'network=', 'restart=', 'cmd=', 'env=', '# x'].join('\r\n'));
    expect(r.error).toBeNull();
    expect(dockerCalls().find((c) => c[0] === 'create')).toEqual(['create', '--name=w', 'nginx']);
  });

  it.skipIf(!hasSh)('memory units and the clear-entrypoint form', () => {
    create(`${ok}memory=2g\nentrypoint=`);
    expect(dockerCalls().find((c) => c[0] === 'create')).toEqual(['create', '--memory=2g', '--entrypoint=', '--name=web', 'nginx:alpine']);
  });

  it.skipIf(!hasSh)('refuses what is not valid, naming the line or key, and never reaches docker', () => {
    const cases: [string, RegExp][] = [
      ['image=nginx\nbogus=1', /unknown setting 'bogus'/],
      ['image=nginx\nname=a\nname=b', /name is given twice/],
      ['image=nginx\nno equals sign', /line 2 has no '='/],
      ['image=nginx\nname=-bad', /^name:/],
      ['image=nginx\nname=a b', /^name:/],
      ['image=nginx\nname=a/b', /^name:/],
      ['image=nginx\nname=' + 'a'.repeat(129), /^name:/],
      ['image=-nginx', /^image:/],
      ['image=ng inx', /^image:/],
      ['image=nginx;rm', /^image:/],
      ['image=nginx$(x)', /^image:/],
      ['name=x', /image is required/],
      ['image=n\nenv=NOEQUALS', /^env:/],
      ['image=n\nenv=1A=b', /^env: invalid variable name/],
      ['image=n\nenv=A B=c', /^env: invalid variable name/],
      ['image=n\nport=abc', /^port:/], ['image=n\nport=80:80:80:80', /^port:/], ['image=n\nport=1.2.3.4.5:80:80', /^port:/],
      ['image=n\nport=80/xyz', /^port:/], ['image=n\nport=a:80', /^port:/], ['image=n\nport=[zz]:1:2', /^port:/],
      ['image=n\nvolume=nocolon', /^volume:/], ['image=n\nvolume=a:b', /^volume: the target/], ['image=n\nvolume=a:/b:zz', /^volume: the mode/],
      ['image=n\nvolume=rel/path:/b', /^volume: the source/], ['image=n\nvolume=-x:/b', /^volume: the source/],
      ['image=n\ntmpfs=rel', /^tmpfs:/], ['image=n\ntmpfs=/a:b c', /^tmpfs:/],
      ['image=n\nlabel=novalue', /^label:/], ['image=n\nlabel=bad key=v', /^label: invalid key/],
      ['image=n\nnetwork=bad name', /^network:/], ['image=n\nnetwork=a/b', /^network:/],
      ['image=n\nrestart=sometimes', /^restart:/], ['image=n\nrestart=on-failure:x', /^restart:/],
      ['image=n\nmemory=12x', /^memory:/], ['image=n\nmemory=g', /^memory:/], ['image=n\ncpus=1.2.3', /^cpus:/], ['image=n\ncpus=abc', /^cpus:/],
      ['image=n\nshm_size=12x', /^shm_size:/], ['image=n\nshm_size=g', /^shm_size:/], ['image=n\nshm_size=-1', /^shm_size:/], ['image=n\nshm_size=' + '9'.repeat(19), /^shm_size:/],
      ['image=n\ndns=$(x)', /^dns:/], ['image=n\nadd_host=nocolon', /^add_host:/], ['image=n\nadd_host=a b:1.1.1.1', /^add_host:/],
      ['image=n\nstop_timeout=-1', /^stop_timeout:/], ['image=n\nhealth_interval=30', /^health_interval:/], ['image=n\nhealth_retries=x', /^health_retries:/],
      ['image=n\ntty=yes', /^tty: use true or false/], ['image=n\nprivileged=1', /^privileged: use true or false/],
      ['image=n\npid=container:x', /^pid: only host/], ['image=n\nipc=private', /^ipc: only host/],
      ['image=n\ncap_add=sys admin', /^cap_add:/], ['image=n\ncap_drop=A;B', /^cap_drop:/],
      ['image=n\ndevice=/etc/passwd', /^device: must start with \/dev\//], ['image=n\ndevice=/dev/../etc', /^device:/],
      ['image=n\nsecurity_opt=a b', /^security_opt:/], ['image=n\nsysctl=a b=1', /^sysctl:/], ['image=n\ngpus=some', /^gpus:/],
      ['image=n\nentrypoint=\nentrypoint=x', /^entrypoint:/],
      [`image=n\nenv=A=${'x'.repeat(1001)}`, /longer than 1000/],
    ];
    for (const [blob, why] of cases) {
      const r = create(blob, 'true');
      expect(r.error ?? 'NO ERROR', JSON.stringify(blob).slice(0, 90)).toMatch(why);
      expect(r.done).toBeNull();
    }
    expect(dockerCalls()).toEqual([]);
  });
});

describe('risky settings', () => {
  const create = (settings: string, allow = 'false') => out('container_create.sh', { settings, allow_risky: allow });
  beforeEach(() => fake(`case "$1" in create) echo ${ID} ;; inspect) echo /web ;; esac`));
  const base = 'name=web\nimage=nginx\n';

  it.skipIf(!hasSh)('refuses each risky key without allow_risky, lists the reasons, and passes them with it', () => {
    const cases: [string, RegExp, string][] = [
      ['privileged=true', /privileged\)$/, '--privileged'],
      ['pid=host', /host PID namespace/, '--pid=host'],
      ['ipc=host', /host IPC namespace/, '--ipc=host'],
      ['cap_add=SYS_ADMIN', /capability SYS_ADMIN/, '--cap-add=SYS_ADMIN'],
      ['device=/dev/ttyUSB0:/dev/ttyUSB0:rwm', /device \/dev\/ttyUSB0/, '--device=/dev/ttyUSB0:/dev/ttyUSB0:rwm'],
      ['security_opt=seccomp=unconfined', /security option seccomp=unconfined/, '--security-opt=seccomp=unconfined'],
      ['sysctl=net.ipv4.ip_forward=1', /sysctl net.ipv4.ip_forward/, '--sysctl=net.ipv4.ip_forward=1'],
      ['network=host', /host network/, '--network=host'],
    ];
    for (const [line, why, arg] of cases) {
      const refused = create(base + line);
      expect(refused.error, line).toMatch(/^needs elevated container options \(/);
      expect(refused.error, line).toMatch(why);
      expect(dockerCalls(), line).toEqual([]);
      for (const mode of ['true']) { // only the exact string true opens the gate
        const allowed = create(base + line, mode);
        expect(allowed.error, line).toBeNull();
        expect(dockerCalls().find((c) => c[0] === 'create'), line).toContain(arg);
        fs.writeFileSync(log, '');
      }
    }
    for (const gate of ['', 'false', 'TRUE', '1', 'yes']) expect(create(base + 'privileged=true', gate).error, gate).toMatch(/needs elevated container options \(/);
    expect(create(base + 'privileged=true\ncap_add=NET_ADMIN\nnetwork=host\nvolume=/etc:/x').error)
      .toBe('needs elevated container options (privileged, capability NET_ADMIN, host network, host path /etc)');
  });

  it.skipIf(!hasSh)('cap_drop, ordinary host paths, named volumes and bridge networks are not risky', () => {
    expect(create(base + 'cap_drop=ALL\ncap_drop=NET_RAW\nvolume=/srv/data:/d\nvolume=/etcetera:/e\nvolume=/usrlocal:/u\nvolume=/home/me/data:/h\nvolume=/home/me/sshx:/h2\nvolume=/var/lib/dockerx:/v\nvolume=named:/n\nnetwork=bridge').error).toBeNull();
  });

  it.skipIf(!hasSh)('detects sensitive host paths, also through ".." and trailing parts', () => {
    const risky = ['/', '/etc', '/etc/', '/etc/ssh', '/root', '/root/.ssh', '/proc', '/proc/1', '/sys', '/boot', '/usr', '/usr/bin', '/var/lib/docker', '/var/lib/docker/volumes',
      '/var/run/docker.sock', '/run/docker.sock', '/opt/run/containerd.sock', '/srv/../etc', '/srv/data/../../etc/passwd', '/./etc', '//etc', '/etc/../', '/home/alice/.ssh', '/home/alice/.ssh/keys', '/srv/..', '/a/b/../../../etc',
      // a folder that contains a sensitive one, runtime sockets, devices, whole home folders and hidden files in them
      '/var', '/var/lib', '/run', '/run/user/1000', '/dev', '/dev/sda', '/lib', '/bin', '/home', '/home/alice', '/home/alice/.bashrc', '/home/alice/.config/x', '/opt/podman.sock'];
    for (const p of risky) {
      const r = create(`${base}volume=${p}:/x`);
      expect(r.error, p).toMatch(/needs elevated container options \(host path /);
      expect(create(`${base}volume=${p}:/x`, 'true').error, p).toBeNull();
    }
    for (const p of ['/srv', '/srv/etc', '/etcfoo', '/usrlocal', '/home/alice/docs', '/home/alice/docs/.git', '/var/lib/other', '/var/log', '/mnt/data', '/opt/proc', '/tmp/..foo']) {
      expect(create(`${base}volume=${p}:/x`).error, p).toBeNull();
    }
  });

  it.skipIf(!hasSh)('follows a symbolic link to a sensitive place', () => {
    const link = path.join(bin, 'sneaky');
    try { fs.symlinkSync('/etc', link); } catch { return; }
    expect(create(`${base}volume=${link}:/x`).error).toMatch(/host path .*sneaky \(is \/etc\)/);
  });

  // The capability set Docker already gives a container, and the security options that keep its isolation.
  const capabilityCases: [string, boolean][] = [
    ['cap_drop=ALL\ncap_add=CHOWN\ncap_add=SETUID\ncap_add=SETGID\ncap_add=DAC_OVERRIDE\ncap_add=FOWNER\ncap_add=KILL\nsecurity_opt=no-new-privileges:true', false],
    ['cap_add=SYS_ADMIN', true],
    ['cap_add=CAP_SYS_ADMIN', true],
    ['cap_add=ALL', true],
    ['cap_add=cap_net_bind_service', false],
    ['cap_add=cap_chown', false],
    ['security_opt=seccomp=unconfined', true],
    ['security_opt=seccomp:unconfined', true],
    ['security_opt=apparmor:unconfined', true],
    ['security_opt=no-new-privileges:false', true],
    ['security_opt=no-new-privileges:true', false],
    ['security_opt=no-new-privileges', false],
    ['security_opt=label:disable', true],
    ['security_opt=label=type:container_t', false],
    ['security_opt=foo=bar', true],
  ];
  const refuses = (file: string, line: string) => {
    const params: Record<string, string> = file === 'container_create.sh'
      ? { settings: `${base}${line}`, allow_risky: 'false' }
      : { name: 'web', settings: `${base}${line}`, allow_risky: 'false' };
    return out(file, params).error ?? '';
  };

  it.skipIf(!hasSh)('container_create and container_recreate only treat a capability outside the default set as elevated', () => {
    for (const file of ['container_create.sh', 'container_recreate.sh']) {
      for (const [line, risky] of capabilityCases) {
        const error = refuses(file, line);
        if (risky) expect(error, `${file}: ${line}`).toMatch(/^needs elevated container options \(/);
        else expect(error, `${file}: ${line}`).not.toMatch(/^needs elevated container options \(/);
      }
      expect(refuses(file, 'security_opt=foo=bar'), file).toContain('security option foo=bar');
    }
  });

  it('the risk classification is the same text in every script that scans for risk', () => {
    const block = (f: string) => {
      const s = script(f).replace(/\r\n/g, '\n');
      const i = s.indexOf('# >>> risk classification');
      expect(i, f).toBeGreaterThan(-1);
      return s.slice(i, s.indexOf('# <<< risk classification', i));
    };
    const files = ['container_create.sh', 'container_recreate.sh', 'inspect.sh', 'stack_action.sh', 'stack_deploy.sh'];
    const first = block(files[0]);
    expect(first.length).toBeGreaterThan(400);
    for (const f of files.slice(1)) expect(block(f), f).toBe(first);
  });
});

describe('container_create flow', () => {
  const settings = 'name=web\nimage=nginx:1';
  const p = { settings, allow_risky: 'false' };

  it.skipIf(!hasSh)('pulls a missing image first, then creates and starts', () => {
    fake(`case "$1 $2" in "image inspect") exit 1 ;; "create "*) echo ${ID} ;; "inspect "*) echo /web ;; esac`);
    const r = parseScriptOutput(run('container_create.sh', p).stdout);
    expect(r.done).toBe('created web');
    expect(verbs()).toEqual(['image inspect', 'pull nginx:1', 'image inspect', 'create --name=web', 'start ' + ID, 'inspect --format']);
    expect(r.progress).toMatchObject({ done: 4, total: 4 });
  });

  it.skipIf(!hasSh)('reports a failed pull, create or start with docker\'s own words, and removes a container that cannot start', () => {
    fake(`case "$1 $2" in "image inspect") exit 1 ;; pull*) echo 'denied: no such repo' >&2; exit 1 ;; esac`);
    expect(out('container_create.sh', p).error).toMatch(/pulling nginx:1 failed: denied: no such repo/);
    fake(`case "$1" in create) echo 'Conflict. The container name "/web" is already in use' >&2; exit 1 ;; esac`);
    expect(out('container_create.sh', p).error).toMatch(/creating the container failed: Conflict/);
    fake(`case "$1" in create) echo ${ID} ;; start) echo 'port is already allocated' >&2; exit 1 ;; esac`);
    expect(out('container_create.sh', p).error).toMatch(/could not be started: port is already allocated/);
    expect(verbs()).toContain('rm -f');
  });

  it.skipIf(!hasSh)('says when Docker is not available (and keeps exit status 0)', () => {
    noDocker();
    const r = run('container_create.sh', p);
    expect(r.status).toBe(0);
    expect(parseScriptOutput(r.stdout).error).toMatch(/Docker is not available/);
  });
});

describe('container_recreate', () => {
  /** The old container as `docker inspect` prints the facts (every line starts with the token found in the template). */
  const oldFacts = (extra = '', running = 'true', shm = '134217728') => `
tok=$(printf '%s' "$5" | sed -n 's/.*{{$T := "\\([^"]*\\)"}}.*/\\1/p')
printf '%s ID ${ID}\\n%s RUN ${running}\\n%s IMG nginx:old\\n%s LBL com.docker.compose.project=shop\\n%s LBL other=label\\n%s SHM ${shm}\\n%s ULI nofile=100:200\\n%s GRP 5\\n%s OOM -100\\n%s RT runc\\n%s RPN on-failure 4\\n${extra}' $tok $tok $tok $tok $tok $tok $tok $tok $tok $tok $tok`;
  const dockerBody = (opts: { createFails?: boolean; startFails?: boolean; stopFails?: boolean; running?: string; stays?: string; leftover?: boolean; shm?: string } = {}) => `
case "$*" in
  *'$T :='*) ${oldFacts('', opts.running ?? 'true', opts.shm)} ;;
  *'State.Running'*) echo '${opts.stays ?? 'true false'}' ;;
  'inspect --type container --format {{.Id}} web-bosun-old') ${opts.leftover ? 'echo x' : 'exit 1'} ;;
esac
case "$1" in
  create) ${opts.createFails ? "echo 'bad config' >&2; exit 1" : `echo ${NEW}`} ;;
  stop) ${opts.stopFails ? "echo 'cannot stop' >&2; exit 1" : ':'} ;;
  start) if [ "$2" = ${NEW} ]; then ${opts.startFails ? "echo 'port in use' >&2; exit 1" : ':'}; fi ;;
esac
exit 0`;
  const p = (settings: string, allow = 'false') => ({ name: 'web', settings, allow_risky: allow });

  it.skipIf(!hasSh)('renames, creates with the copied settings, stops the old one, starts the new one and removes the old one last', () => {
    fake(dockerBody());
    const r = parseScriptOutput(run('container_recreate.sh', p('name=web\nimage=nginx:new\nenv=A=1\nrestart=on-failure\nnetwork=shop_default\n')).stdout);
    expect(r.error).toBeNull();
    expect(r.done).toBe('recreated web');
    expect(r.steps).toEqual(['Reading the container web', 'Renaming web to web-bosun-old', 'Creating the new container web', 'Stopping the old container and starting the new one', 'Checking that the new container stays running', 'Removing the old container']);
    // The background file identity probe may land in the log at any time; it is not part of the action's calls.
    const c = dockerCalls().filter((x) => !x.join(' ').includes('bosun.identity.uid'));
    expect(c.map((x) => x.slice(0, 2).join(' '))).toEqual([
      'inspect --type', 'image inspect', 'image inspect', 'inspect --type', 'rename web', 'create --env=A=1', 'stop web-bosun-old', 'start ' + NEW, 'inspect --type', 'rm -f',
    ]);
    expect(c[4]).toEqual(['rename', 'web', 'web-bosun-old']);
    expect(c[5]).toEqual(expect.arrayContaining([
      '--env=A=1', '--network=shop_default', '--label=com.docker.compose.project=shop', '--ulimit=nofile=100:200', '--shm-size=134217728', '--group-add=5', '--oom-score-adj=-100',
      '--restart=on-failure:4', '--name=web', 'nginx:new',
    ]));
    expect(c[5]).not.toContain('--label=other=label');   // only the compose labels are copied; the others are the settings' business
    expect(c[9]).toEqual(['rm', '-f', 'web-bosun-old']);
  });

  it.skipIf(!hasSh)('keeps a shared memory size of 2097152000 bytes (ten digits) when the settings do not name one', () => {
    fake(dockerBody({ shm: '2097152000' }));
    expect(out('container_recreate.sh', p('env=A=1')).done).toBe('recreated web');
    const call = dockerCalls().find((x) => x[0] === 'create')!;
    expect(call).toContain('--shm-size=2097152000');
  });

  it.skipIf(!hasSh)('an explicit shm_size wins over the old value and is written once; an empty one asks for Docker\'s default', () => {
    fake(dockerBody());
    expect(out('container_recreate.sh', p('shm_size=2g')).done).toBe('recreated web');
    expect(dockerCalls().find((x) => x[0] === 'create')!.filter((a) => a.startsWith('--shm-size'))).toEqual(['--shm-size=2g']);
    fs.writeFileSync(log, '');
    expect(out('container_recreate.sh', p('shm_size=')).done).toBe('recreated web');
    expect(dockerCalls().find((x) => x[0] === 'create')!.some((a) => a.startsWith('--shm-size'))).toBe(false);
  });

  it.skipIf(!hasSh)('keeps the current image and name when the settings do not give them; renaming is possible', () => {
    fake(dockerBody());
    expect(out('container_recreate.sh', p('env=A=1')).done).toBe('recreated web');
    expect(dockerCalls().find((x) => x[0] === 'create')!.slice(-2)).toEqual(['--name=web', 'nginx:old']);
    fs.writeFileSync(log, '');
    expect(out('container_recreate.sh', p('name=web2')).done).toBe('recreated web2');
    expect(dockerCalls().find((x) => x[0] === 'create')).toContain('--name=web2');
  });

  it.skipIf(!hasSh)('a failing create puts the old container back (renamed back, started when it ran) and never removes it', () => {
    fake(dockerBody({ createFails: true }));
    const r = out('container_recreate.sh', p('image=nginx:new'));
    expect(r.error).toMatch(/creating the new container failed: bad config \(the old container web was restored\)/);
    expect(verbs().map((v) => (v.startsWith('create ') ? 'create' : v))).toEqual(['inspect --type', 'image inspect', 'image inspect', 'inspect --type', 'rename web', 'create', 'rename web-bosun-old', 'start web']);
    expect(dockerCalls().some((x) => x[0] === 'rm' && x.includes('web-bosun-old'))).toBe(false);
    expect(dockerCalls().at(-1)).toEqual(['start', 'web']);
  });

  it.skipIf(!hasSh)('a failing start removes the new container and restores the old one', () => {
    fake(dockerBody({ startFails: true }));
    const r = out('container_recreate.sh', p('image=nginx:new'));
    expect(r.error).toMatch(/new container could not be started: port in use \(the old container web was restored\)/);
    const c = dockerCalls();
    const after = c.slice(c.findIndex((x) => x[0] === 'start' && x[1] === NEW) + 1);
    expect(after).toEqual([['rm', '-f', NEW], ['rename', 'web-bosun-old', 'web'], ['start', 'web']]);
  });

  it.skipIf(!hasSh)('a new container that does not stay running is rolled back; a stopped old container stays stopped', () => {
    fake(dockerBody({ stays: 'false false' }));
    expect(out('container_recreate.sh', p('env=A=1')).error).toMatch(/did not stay running/);
    fake(dockerBody({ stays: 'false false', running: 'false' }));
    fs.writeFileSync(log, '');
    out('container_recreate.sh', p('env=A=1'));
    expect(dockerCalls().some((x) => x[0] === 'stop')).toBe(false);
    expect(dockerCalls().at(-1)).toEqual(['rename', 'web-bosun-old', 'web']);    // no start: it was not running
  });

  it.skipIf(!hasSh)('a stop that fails restores too; a missing image is pulled before anything is touched; a leftover backup blocks', () => {
    fake(dockerBody({ stopFails: true }));
    expect(out('container_recreate.sh', p('env=A=1')).error).toMatch(/old container could not be stopped: cannot stop/);
    fake(`case "$1 $2" in "image inspect") exit 1 ;; pull*) echo 'not found' >&2; exit 1 ;; esac\n${dockerBody()}`);
    fs.writeFileSync(log, '');
    const r = out('container_recreate.sh', p('image=nope:1'));
    expect(r.error).toMatch(/pulling nope:1 failed \(the old container was not changed\): not found/);
    expect(dockerCalls().some((x) => x[0] === 'rename')).toBe(false);
    fake(dockerBody({ leftover: true }));
    expect(out('container_recreate.sh', p('env=A=1')).error).toMatch(/web-bosun-old exists/);
  });

  it.skipIf(!hasSh)('refuses risky settings without the permission before touching docker, and validates the name', () => {
    fake(dockerBody());
    expect(out('container_recreate.sh', p('privileged=true')).error).toMatch(/needs elevated container options \(/);
    expect(out('container_recreate.sh', { ...p('env=A=1'), name: 'bad name' }).error).toMatch(/invalid container name/);
    expect(dockerCalls()).toEqual([]);
    expect(out('container_recreate.sh', p('privileged=true', 'true')).error).toBeNull();
  });
});

describe('container_update', () => {
  const facts = (image: string) => [
    `ID "sha256:${ID}"`,
    'NAME "/web"',
    `IMAGE "${image}"`,
    `IMGID sha256:${ID}`,
    'ENV "A=1"',
    'CMDJ ["nginx"]',
    'EPJ null',
    'CMD "nginx"',
    'LABEL "mine=1"',
    'PORT "" "8080" "80/tcp"',
    'MNT "volume" "data" "data" "/data" true',
    'NETMODE "bridge"',
    'RP "always"',
    `HOSTNAME "${'c'.repeat(12)}"`,
    'MEM 0',
    'NANO 0',
    'LOGT "json-file"',
    'STOPTO 0',
    'TTY false',
    'OPEN false',
    'INIT false',
    'RO false',
    'HEALTHJ null',
    'PRIV false',
    'IPCM "private"',
    'RT "runc"',
    'CPUSHARES 0',
    'MEMRES 0',
  ].join('\n');
  const IFACTS = ['ENV "PATH=/usr/bin"', 'CMDJ null', 'EPJ null', 'USER null', 'WORKDIR "/"', 'STOPSIG null', 'HEALTHJ null'].join('\n');
  const updateFake = (opts: { image?: string; newId?: string; health?: string; backup?: boolean; createFails?: boolean; imageLabels?: string } = {}) => {
    const image = opts.image ?? 'nginx:1';
    const newId = opts.newId ?? NEW;
    fs.writeFileSync(path.join(bin, 'facts.txt'), facts(image));
    fs.writeFileSync(path.join(bin, 'ifacts.txt'), IFACTS);
    fake(`
case "$*" in
  *'ID {{json .Id}}'*) cat "${sp(path.join(bin, 'facts.txt'))}"; exit 0 ;;
  *'{{.Config.Image}}'*) printf '%s\\n' '${image}'; exit 0 ;;
  *'{{.Image}}'*) printf 'sha256:%s\\n' '${ID}'; exit 0 ;;
  *'State.Health'*) printf '%s\\n' '${opts.health ?? 'true healthy'}'; exit 0 ;;
  *'{{.State.Running}}'*) printf 'true\\n'; exit 0 ;;
  *'{{.Id}}'*) case "$*" in *web-bosun-old*) ${opts.backup ? 'echo x; exit 0' : 'exit 1'} ;; *) printf 'sha256:%s\\n' '${newId}'; exit 0 ;; esac ;;
esac
case "$1 $2" in
  "image inspect") case "$*" in *'Config.Labels'*) printf '%s\\n' '${opts.imageLabels ?? ''}' ;; *'{{.Id}}'*) printf 'sha256:%s\\n' '${newId}' ;; *) cat "${sp(path.join(bin, 'ifacts.txt'))}" ;; esac; exit 0 ;;
  "volume ls") exit 0 ;;
  "network ls") echo bridge; exit 0 ;;
esac
case "$1" in
  create) ${opts.createFails ? "echo 'bad config' >&2; exit 1" : `printf 'sha256:%s\\n' '${newId}'`} ;;
esac
exit 0`);
  };
  const P = { name: 'web', health_timeout: '5' };
  const E = { BOSUN_UPDATE_POLL: '0' };

  it.skipIf(!hasSh)('does nothing when the pulled image is the one the container already runs', () => {
    updateFake({ newId: ID });
    const r = out('container_update.sh', P, E);
    expect(r.error).toBeNull();
    expect(r.done).toBe('already up to date: web');
    expect(verbs()).toContain('pull nginx:1');
    expect(dockerCalls().some((c) => ['rename', 'create', 'rm', 'start'].includes(c[0]))).toBe(false);
  });

  it.skipIf(!hasSh)('recreates the container on the new image with its settings, waits for health and removes the old one', () => {
    updateFake();
    const r = out('container_update.sh', P, E);
    expect(r.error).toBeNull();
    expect(r.done).toBe('updated web');
    const c = dockerCalls();
    expect(c.find((x) => x[0] === 'rename')).toEqual(['rename', 'web', 'web-bosun-old']);
    const create = c.find((x) => x[0] === 'create')!;
    expect(create).toEqual(expect.arrayContaining(['--name', 'web', '--restart', 'always', '--hostname', 'cccccccccccc', '-p', '8080:80', '-v', 'data:/data', '-e', 'A=1', '--label', 'mine=1', 'nginx:1']));
    expect(c.find((x) => x[0] === 'stop')).toEqual(['stop', 'web-bosun-old']);
    expect(c.find((x) => x[0] === 'start')).toEqual(['start', `sha256:${NEW}`]);
    expect(c.find((x) => x[0] === 'rm')).toEqual(['rm', '-f', 'web-bosun-old']);
    expect(c.some((x) => x[0] === 'tag' || x[0] === 'rmi')).toBe(false);
  });

  it.skipIf(!hasSh)('recreates from the configured reference when docker ps shows a bare image id', () => {
    updateFake({ image: 'busybox:latest', newId: NEW });
    const r = out('container_update.sh', P, E);
    expect(r.error).toBeNull();
    expect(r.done).toBe('updated web');
    expect(verbs()).toContain('pull busybox:latest');
    expect(dockerCalls().find((x) => x[0] === 'create')).toEqual(expect.arrayContaining(['--name', 'web', 'busybox:latest']));
  });

  it.skipIf(!hasSh)('rolls back when the new container is unhealthy and starts the old one again', () => {
    updateFake({ health: 'true unhealthy' });
    const r = out('container_update.sh', P, E);
    expect(r.error).toMatch(/rolled back: the new container is unhealthy/);
    const c = dockerCalls();
    expect(c.find((x) => x[0] === 'rm' && x.includes(`sha256:${NEW}`))).toBeTruthy();
    expect(c.find((x) => x[0] === 'rename' && x[1] === 'web-bosun-old')).toEqual(['rename', 'web-bosun-old', 'web']);
    expect(c.at(-1)).toEqual(['start', 'web']);
    expect(c.some((x) => x[0] === 'tag' || x[0] === 'rmi')).toBe(false);
  });

  it.skipIf(!hasSh)('a container without a healthcheck only has to keep running', () => {
    updateFake({ health: 'true none' });
    const r = out('container_update.sh', P, E);
    expect(r.error).toBeNull();
    expect(r.done).toBe('updated web');
  });

  it.skipIf(!hasSh)('a create that fails restores the old container and never removes it', () => {
    updateFake({ createFails: true });
    const r = out('container_update.sh', P, E);
    expect(r.error).toMatch(/rolled back: creating the new container failed: bad config/);
    const c = dockerCalls();
    expect(c.find((x) => x[0] === 'rename' && x[1] === 'web-bosun-old')).toEqual(['rename', 'web-bosun-old', 'web']);
    expect(c.at(-1)).toEqual(['start', 'web']);
    expect(c.some((x) => x[0] === 'rm' && x.includes('web-bosun-old'))).toBe(false);
  });

  it.skipIf(!hasSh)('refuses an image that carries bosun.own.* labels for every principal', () => {
    updateFake({ imageLabels: 'bosun.own.id' });
    const r = out('container_update.sh', P, E);
    expect(r.error).toMatch(/carries bosun\.own\.\* labels, which are reserved for Bosun/);
    expect(dockerCalls().some((x) => ['rename', 'create', 'start'].includes(x[0]))).toBe(false);
  });

  it.skipIf(!hasSh)('refuses Bosun itself, a leftover backup and a bad timeout before pulling', () => {
    updateFake({ image: 'ghcr.io/o/bosun:1' });
    expect(out('container_update.sh', P, E).error).toMatch(/Bosun's own container; update it from Settings → Updates/);
    expect(dockerCalls().some((x) => x[0] === 'pull')).toBe(false);
    fake('exit 0');
    fs.writeFileSync(log, '');
    expect(out('container_update.sh', { name: 'bosun', health_timeout: '5' }, E).error).toMatch(/Bosun's own container/);
    expect(out('container_update.sh', { name: 'web', health_timeout: 'x' }, E).error).toMatch(/health_timeout must be a number/);
    expect(out('container_update.sh', { name: 'web', health_timeout: '4000' }, E).error).toMatch(/at most 600/);
    expect(dockerCalls()).toEqual([]);
    updateFake({ backup: true });
    expect(out('container_update.sh', P, E).error).toMatch(/web-bosun-old exists/);
  });
});

describe('inspect (dataset)', () => {
  // What the real templates print: one line per fact, strings as JSON. (The templates themselves are checked against real Docker by hand.)
  const containerFacts = [
    `ID "${ID}"`, 'NAME "web"', 'IMAGE "nginx:1"', 'IMGID sha256:1234', 'STATE "running"',
    'ENV "PATH=/usr/bin"', 'ENV "A=say \\"hi\\" \\\\ ok"', 'ENV "B=2"',
    'CMDJ ["nginx","-g","daemon off;"]', 'EPJ ["/docker-entrypoint.sh"]', 'CMD "nginx"', 'CMD "-g"', 'CMD "daemon off;"', 'EP "/docker-entrypoint.sh"',
    'LABEL "maintainer=NGINX"', 'LABEL "com.docker.compose.project=shop"', 'LABEL "mine=1"',
    'PORT "127.0.0.1" "" "80/tcp"', 'PORT "" "8443" "443/tcp"', 'PORT "::" "9000" "90/udp"',
    'MOUNT "data:/data"', 'MOUNT "/srv/app:/app:ro"', 'BIND "/srv/app"', 'MOUNT "/etc:/hostetc"', 'BIND "/etc"', 'TMPFS "/run:size=10m"', 'TMPFS "/tmp"',
    'NETMODE "shop_default"', 'NETN "shop_default"', `ALIAS "shop_default" "${ID.slice(0, 12)}"`, 'ALIAS "shop_default" "web"', 'ALIAS "shop_default" "mine"',
    'RP "on-failure"', 'RPN 5', `HOSTNAME "${ID.slice(0, 12)}"`, 'USER ""', 'WORKDIR "/"', 'MEM 536870912', 'NANO 1500000000',
    'DNS "1.1.1.1"', 'EXTRAHOST "db:10.0.0.2"', 'LOGT "json-file"', 'LOGO "max-size=1m"', 'STOPSIG "SIGQUIT"', 'STOPTO 30',
    'TTY true', 'OPEN false', 'INIT true', 'RO false', 'HEALTHJ null',
    'PRIV false', 'PIDM ""', 'IPCM "private"', 'CAPADD "NET_ADMIN"', 'CAPDROP "NET_RAW"', 'DEVICE "/dev/null:/dev/n:rwm"', 'SECOPT "seccomp=unconfined"', 'SYSCTL "net.ipv4.ip_forward=1"', 'GPU -1',
    'PRES "--ulimit=nofile=100:200"', 'SHM 134217728', 'OOM -5', 'CGP ""', 'RT "runc"', 'UNM "links"', 'CPUSHARES 512', 'PIDSLIM 100', 'MEMRES 0', 'UTS ""', 'USERNS ""',
  ].join('\n');
  const imageFacts = ['ENV "PATH=/usr/bin"', 'CMDJ ["nginx","-g","daemon off;"]', 'EPJ ["/docker-entrypoint.sh"]', 'LABEL "maintainer=NGINX"', 'USER ""', 'WORKDIR "/"', 'STOPSIG "SIGQUIT"', 'HEALTHJ null'].join('\n');
  const fakeInspect = (c = containerFacts, i = imageFacts) => {
    fs.writeFileSync(path.join(bin, 'c.txt'), c + '\n'); fs.writeFileSync(path.join(bin, 'i.txt'), i + '\n');
    fake(`case "$1" in inspect) cat "${path.join(bin, 'c.txt')}" ;; image) cat "${path.join(bin, 'i.txt')}" ;; esac`);
  };

  it.skipIf(!hasSh)('prints the documented JSON shape, leaving out what the image already provides', () => {
    fakeInspect();
    const r = run('inspect.sh', { name: 'web' });
    expect(r.status).toBe(0);
    const j = JSON.parse(r.stdout);
    expect(Object.keys(j)).toEqual(['name', 'image', 'state', 'settings', 'risky', 'risky_text', 'preserved', 'preserved_text', 'readonly_note']);
    expect(j).toMatchObject({ name: 'web', image: 'nginx:1', state: 'running' });
    expect(Object.keys(j.settings)).toEqual(['name', 'image', 'cmd', 'entrypoint', 'env', 'port', 'volume', 'tmpfs', 'label', 'network', 'network_alias', 'restart', 'hostname', 'user', 'workdir', 'memory', 'cpus', 'shm_size', 'dns', 'add_host', 'log_driver', 'log_opt', 'stop_signal', 'stop_timeout', 'tty', 'interactive', 'init', 'read_only', 'health_cmd', 'health_interval', 'health_timeout', 'health_retries', 'privileged', 'pid', 'ipc', 'cap_add', 'cap_drop', 'device', 'security_opt', 'sysctl', 'gpus', 'group_add']);
    expect(j.settings).toMatchObject({
      name: 'web', image: 'nginx:1', cmd: [], entrypoint: [],                       // same as the image: not copied
      env: ['A=say "hi" \\ ok', 'B=2'], label: ['mine=1'],                           // PATH and the maintainer label are the image's
      port: ['127.0.0.1::80/tcp', '8443:443/tcp', '[::]:9000:90/udp'],
      volume: ['data:/data', '/srv/app:/app:ro', '/etc:/hostetc'], tmpfs: ['/run:size=10m', '/tmp'],
      network: 'shop_default', network_alias: ['mine'], restart: 'on-failure', hostname: '', user: '', workdir: '', memory: '512m', cpus: '1.5', shm_size: '128m',
      dns: ['1.1.1.1'], add_host: ['db:10.0.0.2'], log_driver: 'json-file', log_opt: ['max-size=1m'], stop_signal: '', stop_timeout: '30',
      tty: 'true', interactive: 'false', init: 'true', read_only: 'false', health_cmd: '', health_interval: '', health_timeout: '', health_retries: '',
      privileged: 'false', pid: '', ipc: '', cap_add: ['NET_ADMIN'], cap_drop: ['NET_RAW'], device: ['/dev/null:/dev/n:rwm'], security_opt: ['seccomp=unconfined'], sysctl: ['net.ipv4.ip_forward=1'], gpus: 'all',
    });
    expect(j.risky).toEqual(['host path /etc', 'capability NET_ADMIN', 'device /dev/null:/dev/n:rwm', 'security option seccomp=unconfined', 'sysctl net.ipv4.ip_forward']);
    expect(j.risky_text).toBe(j.risky.join(', '));
    expect(j.preserved).toEqual(['label com.docker.compose.project=shop', '--ulimit=nofile=100:200', 'restart on-failure max retries 5', '--oom-score-adj=-5']);
    expect(j.preserved_text).toBe(j.preserved.join(', '));
    expect(j.readonly_note).toBe('Not shown here and not kept when the container is edited: links, cpu-shares, pids-limit.');
  });

  it.skipIf(!hasSh)('returns the shared memory size as a normal setting (a 2 GB one included) and not as a preserved flag', () => {
    const facts = (shm: string) => [`ID "${ID}"`, 'NAME "web"', 'IMAGE "nginx:1"', 'IMGID sha256:1', 'STATE "running"', 'NETMODE "bridge"', 'NETN "bridge"', `SHM ${shm}`].join('\n');
    fakeInspect(facts('2097152000'), 'CMDJ null');
    const j = JSON.parse(run('inspect.sh', { name: 'web' }).stdout);
    expect(j.settings.shm_size).toBe('2000m');           // the edit form is prefilled with it
    expect(j.preserved).toEqual([]);
    fakeInspect(facts('67108864'), 'CMDJ null');          // Docker's default is left out, so the field stays empty
    expect(JSON.parse(run('inspect.sh', { name: 'web' }).stdout).settings.shm_size).toBe('');
  });

  it.skipIf(!hasSh)('shows what differs from the image (command, entrypoint, user, health check) and a cleared entrypoint', () => {
    fakeInspect([
      'ID "x"'.replace('x', ID), 'NAME "db"', 'IMAGE "pg"', 'IMGID sha256:1', 'STATE "exited"', 'CMDJ ["serve","--x"]', 'EPJ null', 'CMD "serve"', 'CMD "--x"',
      'NETMODE "bridge"', 'NETN "bridge"', 'USER "70"', 'WORKDIR "/srv"', 'STOPSIG "SIGINT"', 'RP ""', 'RPN 0', 'HOSTNAME "custom"',
      'HEALTHJ {"Test":["CMD-SHELL","pg_isready"]}', 'HKIND "CMD-SHELL"', 'HARG "pg_isready"', 'HINT 30000000000', 'HTO 500000000', 'HRET 3', 'HSTART 0', 'LOGT "json-file"',
    ].join('\n'), ['CMDJ ["postgres"]', 'EPJ ["docker-entrypoint.sh"]', 'USER ""', 'WORKDIR ""', 'STOPSIG "SIGTERM"', 'HEALTHJ null'].join('\n'));
    const j = JSON.parse(run('inspect.sh', { name: 'db' }).stdout);
    expect(j.state).toBe('exited');
    expect(j.settings).toMatchObject({ cmd: ['serve', '--x'], entrypoint: [''], user: '70', workdir: '/srv', stop_signal: 'SIGINT', hostname: 'custom', restart: 'no', network: 'bridge', network_alias: [],
      health_cmd: 'pg_isready', health_interval: '30s', health_timeout: '500ms', health_retries: '3', log_driver: '', memory: '', cpus: '' });
    expect(j.risky).toEqual([]);
    expect(j.risky_text).toBe('');
  });

  it.skipIf(!hasSh)('host network and privileged containers are risky, and an unknown or damaged name is refused', () => {
    fakeInspect(['ID "x"', 'NAME "h"', 'IMAGE "i"', 'IMGID sha256:1', 'STATE "running"', 'NETMODE "host"', 'PRIV true', 'PIDM "host"', 'IPCM "host"', 'HOSTNAME "myhost"'].join('\n'), 'CMDJ null');
    const j = JSON.parse(run('inspect.sh', { name: 'h' }).stdout);
    expect(j.risky).toEqual(['host network', 'privileged', 'host PID namespace', 'host IPC namespace']);
    expect(j.settings).toMatchObject({ network: 'host', privileged: 'true', pid: 'host', ipc: 'host', hostname: '' });   // a host name makes no sense with the host network
    noDocker();
    const gone = run('inspect.sh', { name: 'h' });
    expect(gone.status).toBe(3);
    fake('case "$1" in inspect) exit 1 ;; esac');
    expect(run('inspect.sh', { name: 'zzz' }).status).toBe(1);
    expect(run('inspect.sh', { name: '../x' }).status).toBe(1);
  });

  it.skipIf(!hasSh)('never echoes the bosun.own.* labels into the edit form', () => {
    fakeInspect(containerFacts + '\n' + [
      `LABEL "bosun.own.id=${'1'.repeat(32)}"`, 'LABEL "bosun.own.owner=user:1"', 'LABEL "bosun.own.instance=inst1"',
    ].join('\n'));
    const r = run('inspect.sh', { name: 'web' });
    expect(r.status).toBe(0);
    expect(r.stdout).not.toContain('bosun.own.');
    const j = JSON.parse(r.stdout);
    expect(j.settings.label).toEqual(['mine=1']);
  });

  it.skipIf(!hasSh)('what inspect shows is accepted by container_recreate as it is (the round trip), risky parts need the permission', () => {
    fakeInspect();
    const j = JSON.parse(run('inspect.sh', { name: 'web' }).stdout);
    const blob = Object.entries(j.settings as Record<string, string | string[]>).flatMap(([k, v]) => (Array.isArray(v) ? v.map((x) => `${k}=${x}`) : v === '' ? [] : [`${k}=${v}`])).join('\n');
    expect(out('container_recreate.sh', { name: 'web', settings: blob, allow_risky: 'false' }).error).toMatch(/needs elevated container options \(/);
    const safe = blob.split('\n').filter((l) => !/^(cap_add|device|security_opt|sysctl)=|^volume=\/etc/.test(l)).join('\n');
    const r = out('container_recreate.sh', { name: 'web', settings: safe, allow_risky: 'false' });
    expect(r.error, safe).not.toMatch(/unknown setting|invalid|use /);
  });
});

describe('datasets: images, volumes, networks, system', () => {
  const T = '\t';
  it.skipIf(!hasSh)('images: valid JSON with container counts, dangling images and ISO times', () => {
    fake(`case "$1" in
  ps) echo c1; echo c2 ;;
  inspect) echo sha256:aaa; echo sha256:aaa ;;
  image) printf '%s\\n' '"sha256:aaa"${T}"nginx"${T}"1.25"${T}"187MB"${T}2025-01-02 03:04:05 +0200 CEST' '"sha256:bbb"${T}"<none>"${T}"<none>"${T}"1GB"${T}2025-01-02 03:04:05 +0000 UTC' '"sha256:ccc"${T}"x/y"${T}"<none>"${T}"2MB"${T}garbage' ;;
esac`);
    const r = run('images.sh');
    expect(r.status).toBe(0);
    expect(JSON.parse(r.stdout)).toEqual([
      { id: 'sha256:aaa', short_id: 'aaa', repo: 'nginx', tag: '1.25', ref: 'nginx:1.25', size: '187MB', size_bytes: 187000000, created: '2025-01-02T03:04:05+02:00', created_text: '2025-01-02 03:04', containers: 2, dangling: false },
      { id: 'sha256:bbb', short_id: 'bbb', repo: '', tag: '', ref: 'sha256:bbb', size: '1GB', size_bytes: 1000000000, created: '2025-01-02T03:04:05+00:00', created_text: '2025-01-02 03:04', containers: 0, dangling: true },
      { id: 'sha256:ccc', short_id: 'ccc', repo: 'x/y', tag: '', ref: 'x/y', size: '2MB', size_bytes: 2000000, created: 'garbage', created_text: 'garbage', containers: 0, dangling: false },
    ]);
    fake('case "$1" in image) exit 0 ;; esac');
    expect(JSON.parse(run('images.sh').stdout)).toEqual([]);
  });

  it.skipIf(!hasSh)('volumes: sizes from df, containers from the mounts of all containers, created in local time like images', () => {
    fake(`case "$1" in
  volume) if [ "$2" = ls ]; then echo v1; echo v2; else printf '%s\\n' '"v1"${T}"local"${T}"/var/lib/docker/volumes/v1/_data"${T}"2025-01-01T00:00:00Z"' '"v2"${T}"local"${T}"/m/v2"${T}"2025-01-02T23:45:00Z"'; fi ;;
  system) printf 'v1${T}1.5MB\\n' ;;
  ps) echo 'v1,/host/path'; echo 'v1'; echo '' ;;
esac`);
    const r = run('volumes.sh', {}, { TZ: 'UTC' });
    expect(JSON.parse(r.stdout)).toEqual([
      { name: 'v1', driver: 'local', mountpoint: '/var/lib/docker/volumes/v1/_data', size: '1.5MB', containers: 2, created: '2025-01-01 00:00', created_iso: '2025-01-01T00:00:00Z' },
      { name: 'v2', driver: 'local', mountpoint: '/m/v2', size: '', containers: 0, created: '2025-01-02 23:45', created_iso: '2025-01-02T23:45:00Z' },
    ]);
    fake('case "$1 $2" in "volume ls") exit 0 ;; esac');
    expect(JSON.parse(run('volumes.sh').stdout)).toEqual([]);
  });

  it.skipIf(!hasSh)('networks: one JSON object per network from the inspect template, joined into an array', () => {
    fake(`case "$1 $2" in
  "network ls") echo n1; echo n2 ;;
  "network inspect") echo '{"id":"n1","name":"bridge","driver":"bridge","scope":"local","subnet":"172.17.0.0/16","gateway":"172.17.0.1","containers":2,"internal":false}'; echo '{"id":"n2","name":"x\\"y","driver":"overlay","scope":"swarm","subnet":"","gateway":"","containers":0,"internal":true}' ;;
esac`);
    const j = JSON.parse(run('networks.sh').stdout);
    expect(j).toHaveLength(2);
    expect(j[1]).toMatchObject({ name: 'x"y', internal: true, scope: 'swarm' });
    expect(dockerCalls().find((c) => c[1] === 'inspect')).toContain('n2');
  });

  it.skipIf(!hasSh)('system: versions, counts, disk sizes and the compose flag', () => {
    fake(`case "$1" in
  version) echo '"29.9.2"' ;;
  info) case "$*" in *Plugins*) printf 'V local\nV bsbt-driver\nV bad name\nN bridge\nN host\nN overlay\nN null\nX other\n' ;; *) echo '8 7 0 1 36' ;; esac ;;
  system) printf 'Images|55.11GB\\nContainers|182.1MB\\nLocal Volumes|400.5MB\\nBuild Cache|122.8GB\\n' ;;
  compose) exit 0 ;;
esac`);
    expect(JSON.parse(run('system.sh').stdout)).toEqual({ version: '29.9.2', containers: { total: 8, running: 7, paused: 0, stopped: 1 }, images: 36, disk: { images: '55.11GB', containers: '182.1MB', volumes: '400.5MB', cache: '122.8GB' }, compose: true, drivers: { volume: ['local', 'bsbt-driver'], network: ['bridge', 'host', 'overlay', 'null'] } });
    fake(`case "$1" in compose) exit 1 ;; info) echo garbage ;; esac`);
    expect(JSON.parse(run('system.sh').stdout)).toMatchObject({ version: '', compose: false, images: 0, containers: { total: 0 }, drivers: { volume: ['local'], network: ['bridge', 'host', 'none'] } });
  });

  it.skipIf(!hasSh)('every dataset says when Docker is not available (exit 3, nothing on stdout)', () => {
    noDocker();
    for (const f of ['images.sh', 'volumes.sh', 'networks.sh', 'system.sh', 'stacks.sh']) {
      const r = run(f);
      expect(r.status, f).toBe(3);
      expect(r.stdout, f).toBe('');
      expect(r.stderr, f).toMatch(/Docker is not available/);
    }
  });
});

describe('simple actions', () => {
  const ok = () => fake('case "$1 $2" in "image prune") echo "Total reclaimed space: 1.5GB" ;; esac');
  it.skipIf(!hasSh)('run exactly the docker command, pass the flags only for the string true, and report DONE', () => {
    ok();
    expect(out('image_remove.sh', { ref: 'nginx:1', force: 'true' }).done).toBe('removed nginx:1');
    expect(out('image_remove.sh', { ref: 'nginx:1', force: 'false' }).done).toBe('removed nginx:1');
    expect(out('image_prune.sh', { all: 'true' }).done).toBe('removed 0 images, reclaimed 1.5GB');
    out('image_prune.sh', { all: 'false' });
    expect(out('volume_create.sh', { name: 'v1', driver: 'local' }).done).toBe('created volume v1');
    out('volume_create.sh', { name: 'v2', driver: '-' });
    out('volume_remove.sh', { name: 'v1' });
    out('volume_prune.sh');
    out('network_create.sh', { name: 'n1', driver: 'bridge', subnet: '10.1.0.0/24', gateway: '10.1.0.1' });
    out('network_create.sh', { name: 'n2', driver: '-', subnet: '-', gateway: '-' });
    out('network_remove.sh', { name: 'n1' });
    out('network_prune.sh');
    out('container_remove.sh', { name: 'web', volumes: 'true' });
    out('container_remove.sh', { name: 'web', volumes: 'false' });
    expect(dockerCalls()).toEqual([
      ['rmi', '-f', 'nginx:1'], ['rmi', 'nginx:1'],
      ['image', 'ls', '-a', '-q', '--no-trunc'], ['image', 'prune', '-f', '-a'], ['image', 'ls', '-a', '-q', '--no-trunc'],
      ['image', 'ls', '-a', '-q', '--no-trunc'], ['image', 'prune', '-f'], ['image', 'ls', '-a', '-q', '--no-trunc'],
      ['volume', 'create', '--driver', 'local', 'v1'], ['volume', 'create', 'v2'], ['volume', 'rm', 'v1'], ['volume', 'prune', '-f'],
      ['network', 'create', '--driver', 'bridge', '--subnet', '10.1.0.0/24', '--gateway', '10.1.0.1', 'n1'], ['network', 'create', 'n2'], ['network', 'rm', 'n1'], ['network', 'prune', '-f'],
      ['rm', '-f', '-v', 'web'], ['rm', '-f', 'web'],
    ]);
  });

  it.skipIf(!hasSh)('refuse names and references that are not plain, before docker is called', () => {
    ok();
    const bad: [string, Record<string, string>, RegExp][] = [
      ['container_remove.sh', { name: '$(x)', volumes: 'false' }, /invalid container name/], ['container_remove.sh', { name: '-rf', volumes: 'false' }, /invalid container name/],
      ['image_pull.sh', { ref: 'a b' }, /invalid image reference/], ['image_pull.sh', { ref: '-x' }, /invalid image reference/], ['image_remove.sh', { ref: 'x;y', force: 'false' }, /invalid image reference/],
      ['volume_create.sh', { name: 'a/b', driver: '-' }, /invalid volume name/], ['volume_create.sh', { name: 'ok', driver: '-x' }, /invalid volume driver/], ['volume_remove.sh', { name: '..' }, /invalid volume name/],
      ['network_create.sh', { name: 'a b', driver: '-', subnet: '-', gateway: '-' }, /invalid network name/],
      ['network_create.sh', { name: 'n', driver: '-', subnet: '10.0.0.0', gateway: '-' }, /subnet/], ['network_create.sh', { name: 'n', driver: '-', subnet: '10.0.0.0/8;x', gateway: '-' }, /invalid subnet/],
      ['network_create.sh', { name: 'n', driver: '-', subnet: '-', gateway: '10.0.0.1' }, /needs a subnet/], ['network_create.sh', { name: 'n', driver: 'a b', subnet: '-', gateway: '-' }, /driver/],
      ['network_remove.sh', { name: 'a;b' }, /invalid network name/],
    ];
    for (const [f, params, why] of bad) expect(out(f, params).error, f + JSON.stringify(params)).toMatch(why);
    expect(dockerCalls()).toEqual([]);
  });

  it.skipIf(!hasSh)('report docker\'s own message on failure, and a missing Docker', () => {
    fake('echo "Error response from daemon: network n1 has active endpoints" >&2; exit 1');
    const r = run('network_remove.sh', { name: 'n1' });
    expect(r.status).toBe(0);
    expect(parseScriptOutput(r.stdout).error).toMatch(/has active endpoints/);
    noDocker();
    for (const [f, p] of [['volume_prune.sh', {}], ['network_prune.sh', {}], ['image_prune.sh', { all: 'false' }], ['image_pull.sh', { ref: 'a' }]] as const) {
      expect(parseScriptOutput(run(f, p).stdout).error, f).toMatch(/Docker is not available/);
    }
  });

  it.skipIf(!hasSh)('image_pull reports progress per layer and the failure message', () => {
    fake(`case "$1" in pull) echo 'a: Pulling fs layer'; echo 'b: Pulling fs layer'; echo 'a: Pull complete'; echo 'b: Pull complete'; echo 'Status: Downloaded' ;; esac`);
    const r = parseScriptOutput(run('image_pull.sh', { ref: 'nginx:1' }).stdout);
    expect(r.done).toBe('pulled nginx:1');
    expect(r.progress).toMatchObject({ done: 1, total: 1 });
    expect(dockerCalls()).toEqual([['pull', 'nginx:1']]);
    fake(`case "$1" in pull) echo 'Error response from daemon: manifest unknown' >&2; exit 1 ;; esac`);
    expect(parseScriptOutput(run('image_pull.sh', { ref: 'nginx:nope' }).stdout).error).toMatch(/manifest unknown/);
  });
});

describe('stacks', () => {
  const stackDir = (n: string) => path.join(home, 'bosun-stacks', n);
  const shDir = (n: string) => sp(stackDir(n));
  const seed = (n: string, files: Record<string, string>) => {
    fs.mkdirSync(stackDir(n), { recursive: true });
    for (const [f, c] of Object.entries(files)) { fs.mkdirSync(path.dirname(path.join(stackDir(n), f)), { recursive: true }); fs.writeFileSync(path.join(stackDir(n), f), c); }
  };
  const yaml = 'services:\n  web:\n    image: nginx:alpine\n    environment:\n      A: "q\\\\\\"x"\n\ttab: 1\n';

  it.skipIf(!hasSh)('stacks: compose projects by label merged with Bosun\'s records, valid JSON whatever the files hold', () => {
    seed('mine', { 'bosun.meta': 'source=git\nrepo=https://github.com/o/r\nbranch=main\nfile=deploy/compose.yaml\nupdated=2025-01-02T03:04:05Z\n' });
    seed('idle', { 'bosun.meta': 'source=editor\nrepo=\nbranch=\nfile=\nupdated=2025-02-02T00:00:00Z\n' });
    seed('weird', { 'bosun.meta': 'source=git\nrepo=a"b\\c\nbranch=x\tY\nfile=\nupdated=now\n' });
    seed('Bad Name', { 'bosun.meta': 'source=git\n' });
    const t = '\t';
    fake(`case "$1" in ps) printf 'mine${t}web${t}running\\nmine${t}db${t}exited\\nmine${t}web${t}running\\next${t}app${t}running\\next${t}app2${t}running\\n' ;; esac`);
    const j = JSON.parse(run('stacks.sh').stdout);
    expect(j.map((s: { name: string }) => s.name)).toEqual(['ext', 'idle', 'mine', 'weird']);
    expect(j.find((s: { name: string }) => s.name === 'mine')).toEqual({ name: 'mine', kind: 'stack', status: 'partial', services: 2, source: 'git', repo: 'https://github.com/o/r', branch: 'main', file: 'deploy/compose.yaml', updated: '2025-01-02T03:04:05Z', credential: '' });
    expect(j.find((s: { name: string }) => s.name === 'ext')).toEqual({ name: 'ext', kind: 'stack', status: 'running', services: 2, source: 'external', repo: '', branch: '', file: '', updated: '', credential: '' });
    expect(j.find((s: { name: string }) => s.name === 'idle')).toMatchObject({ status: 'stopped', services: 0, source: 'editor' });
    expect(j.find((s: { name: string }) => s.name === 'weird')).toMatchObject({ repo: 'a"b\\c', branch: 'xY' });
    fs.rmSync(path.join(home, 'bosun-stacks'), { recursive: true });
    fake('exit 0');
    expect(JSON.parse(run('stacks.sh').stdout)).toEqual([]);
  });

  it.skipIf(!hasSh)('stack_get: the stored yaml and .env as JSON strings; git files only from inside the checkout; external from its config file', () => {
    seed('web', { 'compose.yaml': yaml, '.env': 'A=1\nB="x y"\n', 'bosun.meta': 'source=editor\nrepo=\nbranch=\nfile=\nupdated=x\n' });
    fake('exit 0');
    const j = JSON.parse(run('stack_get.sh', { name: 'web' }).stdout);
    expect(j).toEqual({ name: 'web', source: 'editor', repo: '', branch: '', file: '', yaml, env: 'A=1\nB="x y"\n', override: '', identity: '', overrides: '' });
    seed('g', { 'repo/deploy/compose.yaml': 'services: {}\n', 'bosun.meta': 'source=git\nrepo=https://github.com/o/r\nbranch=main\nfile=deploy/compose.yaml\nupdated=x\n' });
    expect(JSON.parse(run('stack_get.sh', { name: 'g' }).stdout)).toMatchObject({ source: 'git', repo: 'https://github.com/o/r', yaml: 'services: {}\n', env: '' });
    // a compose file that is a link out of the checkout is not read
    fs.rmSync(path.join(stackDir('g'), 'repo', 'deploy', 'compose.yaml'));
    try { fs.symlinkSync('/etc/hostname', path.join(stackDir('g'), 'repo', 'deploy', 'compose.yaml')); expect(JSON.parse(run('stack_get.sh', { name: 'g' }).stdout).yaml).toBe(''); } catch { /* no symlinks here */ }
    // external
    const ext = path.join(bin, 'ext.yaml'); fs.writeFileSync(ext, 'services: {x: {}}\n');
    fake(`case "$1" in compose) echo '[{"Name":"other","Status":"running(1)","ConfigFiles":"/nope"},{"Name":"ext","Status":"running(1)","ConfigFiles":"${sp(ext)},/more.yaml"}]' ;; ps) exit 0 ;; esac`);
    expect(JSON.parse(run('stack_get.sh', { name: 'ext' }).stdout)).toEqual({ name: 'ext', source: 'external', repo: '', branch: '', file: '', yaml: 'services: {x: {}}\n', env: '', override: '', identity: '', overrides: '' });
    fake('case "$1" in compose) echo "[]" ;; esac');
    const none = run('stack_get.sh', { name: 'ghost' });
    expect(none.status).toBe(1);
    expect(none.stdout).toBe('');
    expect(run('stack_get.sh', { name: '../x' }).status).toBe(1);
  });

  // `docker compose config --format json` as compose prints it (one key per line, two spaces per level)
  const config = (service: string, top = '') => `{
  "name": "demo",
  "services": {
    "web": {
      "image": "nginx",
${service}
      "environment": {
        "privileged": "true",
        "X": "\\"privileged\\": true"
      }
    }
  }${top}
}`;
  const composeFake = (cfg: string, extra = '') => {
    fs.writeFileSync(path.join(bin, 'cfg.json'), cfg);
    fake(`case "$1 $2" in "compose version") echo v2 ;; esac
case "$*" in *' config --format json'*) cat "${path.join(bin, 'cfg.json')}" ;; esac
${extra}
exit 0`);
  };
  const deploy = (o: Record<string, string> = {}, env: Record<string, string> = {}) => run('stack_deploy.sh', {
    name: 'demo', source: 'editor', yaml: 'services:\n  web:\n    image: nginx\n', env: 'FOO=bar', repo: '-', branch: '-', file: '-', pull: 'false', allow_risky: 'false', ...o,
  }, env);

  it.skipIf(!hasSh)('stack_deploy (editor): checks with compose config, stores the files and record, then up -d --remove-orphans', () => {
    composeFake(config('      "ports": []'));
    const r = parseScriptOutput(deploy().stdout);
    expect(r.error).toBeNull();
    expect(r.done).toBe('deployed demo');
    const d = stackDir('demo');
    const sd = shDir('demo');
    expect(fs.readFileSync(path.join(d, 'compose.yaml'), 'utf8')).toBe('services:\n  web:\n    image: nginx\n');
    expect(fs.readFileSync(path.join(d, '.env'), 'utf8')).toBe('FOO=bar\n');
    expect(fs.existsSync(path.join(d, 'compose.yaml.new'))).toBe(false);
    expect(fs.readFileSync(path.join(d, 'bosun.meta'), 'utf8')).toMatch(/^source=editor\nrepo=\nbranch=\nfile=\ncredential=auto\nupdated=\d{4}-\d\d-\d\dT[\d:]+Z\nowner=\nowner_id=\ninstance=\n$/);
    const c = dockerCalls().filter((x) => x[0] === 'compose' && x[1] !== 'version');
    expect(c[0]).toEqual(['compose', '-p', 'demo', '--project-directory', sd, '-f', sd + '/compose.yaml.new', '--env-file', sd + '/.env.new', 'config', '--format', 'json']);
    expect(c[1]).toEqual(['compose', '-p', 'demo', '--project-directory', sd, '-f', sd + '/compose.yaml', '--env-file', sd + '/.env', 'up', '-d', '--remove-orphans']);
    expect(c).toHaveLength(2);
    // pull=true pulls first; no env text means no .env at all (and a stale one is removed)
    fs.writeFileSync(log, '');
    deploy({ pull: 'true', env: '' });
    expect(fs.existsSync(path.join(d, '.env'))).toBe(false);
    expect(dockerCalls().filter((x) => x[1] === '-p').map((x) => x.slice(-1)[0] === 'json' ? 'config' : x[x.length - 1] === '--remove-orphans' ? 'up' : x.slice(-1)[0])).toEqual(['config', 'pull', 'up']);
  });

  it.skipIf(!hasSh)('stamps every service with the ownership labels in a separate compose file', () => {
    composeFake(config('      "ports": []'), `case "$*" in *' config --services'*) printf 'web\\n' ;; esac`);
    const r = parseScriptOutput(deploy({}, { BOSUN_PRINCIPAL_ID: 'user:1', BOSUN_PRINCIPAL_NAME: 'Alice', BOSUN_OWN_INSTANCE: 'inst1' }).stdout);
    expect(r.error).toBeNull();
    const d = stackDir('demo');
    const own = fs.readFileSync(path.join(d, 'bosun.own.yaml'), 'utf8');
    expect(own).toMatch(/^services:\n  "web":\n    labels:\n      bosun\.own\.id: "[0-9a-f]{32}"\n      bosun\.own\.owner: "user:1"\n      bosun\.own\.instance: "inst1"\n$/);
    expect(fs.existsSync(path.join(d, 'bosun.own.yaml.new'))).toBe(false);
    expect(fs.readFileSync(path.join(d, 'bosun.meta'), 'utf8')).toContain('owner=Alice\nowner_id=user:1\ninstance=inst1');
    const c = dockerCalls().filter((x) => x[0] === 'compose' && x[1] !== 'version');
    expect(c.find((x) => x.includes('up'))).toEqual(expect.arrayContaining(['-f', d + '/bosun.own.yaml']));
  });

  describe('docker.own stacks', () => {
    const ownEnv = { BOSUN_PRINCIPAL_ID: 'user:1', BOSUN_OWN_PRINCIPAL: 'user:1', BOSUN_OWN_INSTANCE: 'inst1' };
    const ownCfg = (svc = '', top = '') => `{
  "name": "demo",
  "services": {
    "web": {
      "image": "nginx"${svc}
    }
  }${top}
}`;
    const topNet = `,
  "networks": {
    "default": {
      "name": "demo_default",
      "labels": {
        "com.docker.compose.project": "demo"
      }
    }
  },
  "volumes": {
    "data": {
      "name": "demo_data",
      "labels": {
        "com.docker.compose.project": "demo"
      }
    }
  }`;
    const S = (body: string) => `,\n${body}`;
    const T = (body: string) => `,\n  ${body}`;
    const labelFake = (owner = 'user:1', opts: { containers?: string; networks?: string; volumes?: string; existing?: string; imageLabels?: string; stack?: string; extraKey?: string } = {}) => `case "$1 $2" in "compose version") echo v2 ;; esac
case "$*" in
  *' config --format json'*) cat "${path.join(bin, 'owncfg.json')}" ;;
  *' config --services'*) printf 'web\\n' ;;
  *' config --images'*) printf 'nginx\\n' ;;
  *' config --networks'*) printf 'default\\n' ;;
  *' config --volumes'*) printf 'data\\n' ;;
  'ps -aq --filter label=com.docker.compose.project=demo') echo ${opts.containers ?? ''} ;;
  'network ls -q --filter label=com.docker.compose.project=demo') echo ${opts.networks ?? ''} ;;
  'volume ls -q --filter label=com.docker.compose.project=demo') echo ${opts.volumes ?? ''} ;;
  'image inspect --format {{.Id}}'*) echo sha256:img ;;
  image\\ inspect*Labels*) ${opts.imageLabels ? `echo ${opts.imageLabels}` : ':'} ;;
  *'taken'*) : ;;
  *' ext'*|*'existing'*) : ;;
  *'inspect --type container --format {{.Image}}'*) echo image1 ;;
  *'inspect --type container --format {{range $k'*) printf 'bosun.own.id\\nbosun.own.owner\\nbosun.own.instance\\n%s\\n' "${opts.stack ? 'bosun.own.stack' : ''}${opts.extraKey ? opts.extraKey : ''}" ;;
  *'inspect --type network --format {{range $k'*|*'inspect --type volume --format {{range $k'*) printf 'bosun.own.id\\nbosun.own.owner\\nbosun.own.instance\\n%s\\n' "${opts.stack ? 'bosun.own.stack' : ''}${opts.extraKey ? opts.extraKey : ''}" ;;
  *'Config.Labels "bosun.own.stack"'*|*'Labels "bosun.own.stack"'*) printf '%s' "${opts.stack ?? ''}" ;;
  *'inspect --type container --format {{index .Config.Labels'*) case "$*" in *c2*) printf '11111111111111111111111111111111\\037user:2\\037inst1' ;; *) printf '11111111111111111111111111111111\\037${owner}\\037inst1' ;; esac ;;
  *'inspect --type network --format {{index .Labels'*|*'inspect --type volume --format {{index .Labels'*) printf '11111111111111111111111111111111\\037${owner}\\037inst1' ;;
  *HostConfig.Privileged*) echo 'false|bridge||||0|0|0|0||' ;;
  'network inspect existing'|'volume inspect existing') exit 0 ;;
  'network inspect ext'|'volume inspect ext') exit 0 ;;
  'inspect --type container taken') exit 0 ;;
  *) exit 0 ;;
esac`;
    const ownDeploy = (cfg: string, extra = '', opts: Parameters<typeof labelFake>[1] = {}) => {
      fs.writeFileSync(path.join(bin, 'owncfg.json'), cfg);
      fake(labelFake('user:1', opts) + extra);
      return parseScriptOutput(deploy({ env: '' }, ownEnv).stdout);
    };

    it.skipIf(!hasSh)('deploys an allowed stack and stamps every service, network and volume', () => {
      const r = ownDeploy(ownCfg('', topNet));
      expect(r.error).toBeNull();
      expect(r.done).toBe('deployed demo');
      const own = fs.readFileSync(path.join(stackDir('demo'), 'bosun.own.yaml'), 'utf8');
      expect(own).toContain('services:');
      expect(own).toContain('"web":');
      expect(own).toContain('bosun.own.stack: "demo"');
      expect(own).toContain('networks:');
      expect(own).toContain('"default":');
      expect(own).toContain('volumes:');
      expect(own).toContain('"data":');
    });

    const rejects: Array<[string, string, RegExp]> = [
      ['privileged', ownCfg(S('      "privileged": true')), /privileged|not allowed under docker\.own/],
      ['host network', ownCfg(S('      "network_mode": "host"')), /needs elevated container options|not allowed under docker\.own/],
      ['host pid', ownCfg(S('      "pid": "host"')), /needs elevated container options|not allowed under docker\.own/],
      ['cap_add', ownCfg(S('      "cap_add": [\n        "SYS_ADMIN"\n      ]')), /needs elevated container options|not allowed under docker\.own/],
      ['devices', ownCfg(S('      "devices": [\n        "/dev/sda"\n      ]')), /needs elevated container options|not allowed under docker\.own/],
      ['security_opt', ownCfg(S('      "security_opt": [\n        "apparmor=unconfined"\n      ]')), /needs elevated container options|not allowed under docker\.own/],
      ['bind mount', ownCfg(S('      "volumes": [\n        {\n          "type": "bind",\n          "source": "/etc",\n          "target": "/x"\n        }\n      ]')), /bind mount|host path/],
      ['docker socket', ownCfg(S('      "volumes": [\n        {\n          "type": "bind",\n          "source": "/var/run/docker.sock",\n          "target": "/s"\n        }\n      ]')), /Docker socket|host path/],
      ['relative bind', ownCfg(S('      "volumes": [\n        "./data:/x"\n      ]')), /host path/],
      ['build', ownCfg(S('      "build": {\n        "context": "."\n      }')), /build|not allowed under docker\.own/],
      ['env_file', ownCfg(S('      "env_file": [\n        "x.env"\n      ]')), /env_file|not allowed under docker\.own/],
      ['profiles', ownCfg(S('      "profiles": [\n        "dev"\n      ]')), /profiles|not allowed under docker\.own/],
      ['tmpfs', ownCfg(S('      "tmpfs": [\n        "/run"\n      ]')), /tmpfs|not allowed under docker\.own/],
      ['unsafe sysctl', ownCfg(S('      "sysctls": {\n        "kernel.hostname": "x"\n      }')), /sysctl kernel\.hostname/],
      ['deploy placement', ownCfg(S('      "deploy": {\n        "placement": {\n          "constraints": []\n        }\n      }')), /deploy\.placement/],
      ['reserved label', ownCfg(S('      "labels": {\n        "bosun.own.owner": "x"\n      }')), /reserved for Bosun/],
      ['unknown service key', ownCfg(S('      "foo": 1')), /key foo is not allowed/],
      ['container_name collision', ownCfg(S('      "container_name": "taken"')), /does not exist, or it is not yours/],
      ['unknown top-level key', ownCfg('', T('"foo": {}')), /unknown top-level key foo/],
      ['configs', ownCfg('', T('"configs": {}')), /unknown top-level key configs/],
      ['secrets', ownCfg('', T('"secrets": {}')), /unknown top-level key secrets/],
      ['include', ownCfg('', T('"include": []')), /unknown top-level key include/],
      ['external volume unowned', ownCfg(S('      "volumes": [\n        "ext:/x"\n      ]'), T('"volumes": {\n    "ext": {\n      "external": true\n    }\n  }')), /does not exist, or it is not yours/],
      ['resolved volume unowned', ownCfg('', T('"volumes": {\n    "data": {\n      "name": "existing"\n    }\n  }')), /does not exist, or it is not yours/],
    ];
    for (const [name, cfg, want] of rejects) {
      it.skipIf(!hasSh)(`refuses ${name}`, () => {
        const r = ownDeploy(cfg);
        expect(r.error).toMatch(want);
        expect(fs.existsSync(path.join(stackDir('demo'), 'compose.yaml'))).toBe(false);
      });
    }

    it.skipIf(!hasSh)('refuses an image that carries bosun.own.* labels', () => {
      const r = ownDeploy(ownCfg('', topNet), '', { imageLabels: 'bosun.own.id' });
      expect(r.error).toMatch(/carries bosun\.own\.\* labels, which are reserved for Bosun/);
    });

    it.skipIf(!hasSh)('refuses a .env file supplied under docker.own', () => {
      fake(labelFake('user:1'));
      const r = parseScriptOutput(deploy({ env: 'FOO=bar' }, ownEnv).stdout);
      expect(r.error).toContain('A .env file is not available under docker.own');
    });

    const stackFake = (owner = 'user:1', containers = 'c1', networks = 'n1', volumes = 'v1', opts: Parameters<typeof labelFake>[1] = {}) => {
      fs.writeFileSync(path.join(bin, 'owncfg.json'), ownCfg('', topNet));
      fake(labelFake(owner, { containers, networks, volumes, ...opts }));
    };
    const seeded = () => seed('demo', { 'compose.yaml': 'services:\n  web:\n    image: nginx\n', 'bosun.meta': 'source=editor\nrepo=\nbranch=\nfile=\nupdated=x\n' });

    it.skipIf(!hasSh)('starts, stops and restarts a stack whose objects are all the caller\'s', () => {
      for (const op of ['start', 'stop', 'restart']) {
        stackFake(); seeded(); fs.writeFileSync(log, '');
        const r = out('stack_action.sh', { name: 'demo', op }, ownEnv);
        expect(r.error, op).toBeNull();
        expect(r.done, op).toBe(`${op}: demo`);
      }
    });

    it.skipIf(!hasSh)('treats bosun.own.stack as a known optional label for every object', () => {
      for (const op of ['start', 'stop', 'restart']) {
        stackFake('user:1', 'c1', 'n1', 'v1', { stack: 'demo' }); seeded(); fs.writeFileSync(log, '');
        const r = out('stack_action.sh', { name: 'demo', op }, ownEnv);
        expect(r.error, op).toBeNull();
        expect(r.done, op).toBe(`${op}: demo`);
      }
      stackFake('user:1', 'c1', 'n1', 'v1', { stack: 'demo' }); seeded(); fs.writeFileSync(log, '');
      expect(out('stack_remove.sh', { name: 'demo', volumes: 'false' }, ownEnv).done).toBe('removed stack demo');
    });

    it.skipIf(!hasSh)('still refuses an unknown bosun.own.* key or an invalid stack value', () => {
      for (const opts of [{ extraKey: 'bosun.own.evil' }, { stack: 'Bad.Name' }]) {
        stackFake('user:1', 'c1', 'n1', 'v1', opts); seeded(); fs.writeFileSync(log, '');
        const r = out('stack_action.sh', { name: 'demo', op: 'start' }, ownEnv);
        expect(r.error, JSON.stringify(opts)).toBe('That object does not exist, or it is not yours to change');
      }
    });

    it.skipIf(!hasSh)('refuses a foreign or mixed project with the standard message and touches nothing', () => {
      for (const [containers, owner] of [['c1', 'user:2'], ['c1 c2', 'user:1']]) {
        stackFake(owner, containers); seeded(); fs.writeFileSync(log, '');
        const r = out('stack_action.sh', { name: 'demo', op: 'start' }, ownEnv);
        expect(r.error).toBe('That object does not exist, or it is not yours to change');
        expect(dockerCalls().some((x) => x.includes('start'))).toBe(false);
      }
    });

    it.skipIf(!hasSh)('removes only an owned project, and --volumes only when asked', () => {
      stackFake(); seeded(); fs.writeFileSync(log, '');
      expect(out('stack_remove.sh', { name: 'demo', volumes: 'false' }, ownEnv).done).toBe('removed stack demo');
      let down = dockerCalls().find((x) => x.includes('down'))!;
      expect(down).not.toContain('--volumes');
      stackFake(); seeded(); fs.writeFileSync(log, '');
      expect(out('stack_remove.sh', { name: 'demo', volumes: 'true' }, ownEnv).done).toBe('removed stack demo');
      down = dockerCalls().find((x) => x.includes('down'))!;
      expect(down).toContain('--volumes');
    });

    it.skipIf(!hasSh)('refuses to remove a foreign project', () => {
      stackFake('user:2'); seeded(); fs.writeFileSync(log, '');
      const r = out('stack_remove.sh', { name: 'demo', volumes: 'true' }, ownEnv);
      expect(r.error).toBe('That object does not exist, or it is not yours to change');
      expect(dockerCalls().some((x) => x.includes('down'))).toBe(false);
    });
  });

  it.skipIf(!hasSh)('stack_deploy gives a no-argument registry_env every server login, so compose pull can use them', () => {
    composeFake(config('      "ports": []'));
    const token = 'tok-stack-secret';
    const r = deploy({ pull: 'true' }, { BOSUN_CRED_REGISTRY_LIST: `docker.io\tme\t${token}\nghcr.io\tme\ttok-ghcr` });
    expect(parseScriptOutput(r.stdout).error).toBeNull();
    expect(r.stdout).not.toContain(token);
    expect(dockerCalls().flat().join(' ')).not.toContain(token);
    const cfg = JSON.parse(fs.readFileSync(path.join(capture, 'registry-config.json'), 'utf8'));
    expect(Object.keys(cfg.auths).sort()).toEqual(['ghcr.io', 'https://index.docker.io/v1/']);
    expect(Buffer.from(cfg.auths['https://index.docker.io/v1/'].auth, 'base64').toString()).toBe(`me:${token}`);
  });

  it.skipIf(!hasSh)('stack_deploy start=later stores the stack, answers at once, and starts it from a background job', async () => {
    composeFake(config('      "ports": []'));
    const r = parseScriptOutput(deploy({ start: 'later' }).stdout);
    expect(r.error).toBeNull();
    expect(r.done).toBe('deployed demo (starting in the background)');
    const sd = shDir('demo');
    expect(fs.readFileSync(path.join(stackDir('demo'), 'compose.yaml'), 'utf8')).toBe('services:\n  web:\n    image: nginx\n');
    const up = ['compose', '-p', 'demo', '--project-directory', sd, '-f', sd + '/compose.yaml', '--env-file', sd + '/.env', 'up', '-d', '--remove-orphans'].join(' ');
    // not yet when the script answers; a few seconds later, from the job it left behind
    expect(dockerCalls().some(c => c.join(' ') === up)).toBe(false);
    let seen = false;
    for (let i = 0; i < 40 && !seen; i++) {
      await new Promise(res => setTimeout(res, 250));
      seen = dockerCalls().some(c => c.join(' ') === up);
    }
    expect(seen).toBe(true);
  }, 20000);

  it.skipIf(!hasSh)('stack_deploy refuses an invalid file or risky options (nothing stored, nothing started), and lets them through with allow_risky', () => {
    const risky: [string, RegExp][] = [
      ['      "privileged": true', /privileged/],
      ['      "network_mode": "host"', /host network/],
      ['      "pid": "host"', /host PID namespace/],
      ['      "ipc": "host"', /host IPC namespace/],
      ['      "cap_add": [\n        "SYS_ADMIN"\n      ]', /capability SYS_ADMIN/],
      ['      "devices": [\n        {\n          "source": "/dev/ttyUSB0",\n          "target": "/dev/x"\n        }\n      ]', /device \/dev\/ttyUSB0/],
      ['      "security_opt": [\n        "seccomp=unconfined"\n      ]', /security option seccomp=unconfined/],
      ['      "sysctls": {\n        "net.ipv4.ip_forward": "1"\n      }', /sysctl net.ipv4.ip_forward/],
      ['      "volumes": [\n        {\n          "type": "bind",\n          "source": "/var/run/docker.sock",\n          "target": "/s"\n        }\n      ]', /host path \/var\/run\/docker.sock/],
      ['      "volumes": [\n        {\n          "type": "bind",\n          "source": "/srv/../etc",\n          "target": "/s"\n        }\n      ]', /host path \/srv\/..\/etc/],
      ['      "volumes": [\n        "/etc/ssh:/s:ro"\n      ]', /host path \/etc\/ssh/],
    ];
    for (const [svc, why] of risky) {
      fs.writeFileSync(log, '');
      composeFake(config(svc));
      const r = parseScriptOutput(deploy().stdout);
      expect(r.error, svc).toMatch(/^needs elevated container options \(/);
      expect(r.error, svc).toMatch(why);
      expect(fs.existsSync(stackDir('demo')), svc).toBe(false);
      expect(dockerCalls().some((x) => x.includes('up')), svc).toBe(false);
      expect(parseScriptOutput(deploy({ allow_risky: 'true' }).stdout).done, svc).toBe('deployed demo');
      fs.rmSync(stackDir('demo'), { recursive: true, force: true });
    }
    // the same words as values, or an ordinary bind mount, are not risky
    composeFake(config('      "volumes": [\n        {\n          "type": "bind",\n          "source": "/srv/data",\n          "target": "/etc"\n        },\n        {\n          "type": "volume",\n          "source": "/etc",\n          "target": "/x"\n        }\n      ]', ',\n  "volumes": {\n    "ok": {\n      "name": "demo_ok"\n    }\n  }'));
    expect(parseScriptOutput(deploy().stdout).error).toBeNull();
    // a named volume that is really a bind of a sensitive host path
    fs.rmSync(stackDir('demo'), { recursive: true, force: true });
    composeFake(config('', ',\n  "volumes": {\n    "sneaky": {\n      "name": "demo_sneaky",\n      "driver_opts": {\n        "device": "/etc",\n        "o": "bind"\n      }\n    }\n  }'));
    expect(parseScriptOutput(deploy().stdout).error).toMatch(/host path \/etc/);
    // an invalid compose file
    fake('case "$1 $2" in "compose version") exit 0 ;; esac\ncase "$*" in *config*) echo "services.web.image must be a string" >&2; exit 1 ;; esac');
    expect(parseScriptOutput(deploy().stdout).error).toMatch(/the compose file is not valid: services.web.image must be a string/);
    expect(fs.existsSync(stackDir('demo'))).toBe(false);
  });

  it.skipIf(!hasSh)('only capabilities outside the default set and isolation-weakening security options are risky (issue #61)', () => {
    // The compose from #61: cap_drop ALL, the default capabilities added back, and no-new-privileges:true.
    composeFake(config(`      "cap_drop": [
        "ALL"
      ],
      "cap_add": [
        "CHOWN",
        "SETUID",
        "SETGID",
        "DAC_OVERRIDE",
        "FOWNER",
        "KILL"
      ],
      "security_opt": [
        "no-new-privileges:true"
      ]`));
    const ok = parseScriptOutput(deploy().stdout);
    expect(ok.error).toBeNull();
    expect(ok.done).toBe('deployed demo');
    fs.rmSync(stackDir('demo'), { recursive: true, force: true });
    const cases: [string, boolean, RegExp | null][] = [
      ['"cap_add": [\n        "SYS_ADMIN"\n      ]', true, /capability SYS_ADMIN/],
      ['"cap_add": [\n        "CAP_SYS_ADMIN"\n      ]', true, /capability CAP_SYS_ADMIN/],
      ['"cap_add": [\n        "ALL"\n      ]', true, /capability ALL/],
      ['"cap_add": [\n        "cap_net_bind_service"\n      ]', false, null],
      ['"security_opt": [\n        "seccomp=unconfined"\n      ]', true, /security option seccomp=unconfined/],
      ['"security_opt": [\n        "seccomp:unconfined"\n      ]', true, /security option seccomp:unconfined/],
      ['"security_opt": [\n        "apparmor:unconfined"\n      ]', true, /security option apparmor:unconfined/],
      ['"security_opt": [\n        "no-new-privileges:false"\n      ]', true, /security option no-new-privileges:false/],
      ['"security_opt": [\n        "no-new-privileges:true"\n      ]', false, null],
      ['"security_opt": [\n        "label:disable"\n      ]', true, /security option label:disable/],
      ['"security_opt": [\n        "label=type:container_t"\n      ]', false, null],
      ['"security_opt": [\n        "foo=bar"\n      ]', true, /security option foo=bar/],
    ];
    for (const [line, risky, why] of cases) {
      fs.rmSync(stackDir('demo'), { recursive: true, force: true });
      composeFake(config('      ' + line));
      const r = parseScriptOutput(deploy().stdout);
      if (risky) {
        expect(r.error, line).toMatch(/^needs elevated container options \(/);
        if (why) expect(r.error, line).toMatch(why);
      } else {
        expect(r.error, line).toBeNull();
      }
    }
  });

  it.skipIf(!hasSh)('stack_deploy keeps the previous files when a later deployment is refused', () => {
    composeFake(config('      "ports": []'));
    deploy();
    composeFake(config('      "privileged": true'));
    expect(parseScriptOutput(deploy({ yaml: 'services: {changed: {}}\n' }).stdout).error).toMatch(/needs elevated container options \(/);
    expect(fs.readFileSync(path.join(stackDir('demo'), 'compose.yaml'), 'utf8')).toBe('services:\n  web:\n    image: nginx\n');
    expect(fs.existsSync(path.join(stackDir('demo'), 'compose.yaml.new'))).toBe(false);
  });

  it.skipIf(!hasSh)('stack_deploy validates names and parameters, and says when compose is missing', () => {
    composeFake(config(''));
    const bad: [Record<string, string>, RegExp][] = [
      [{ name: 'Demo' }, /invalid stack name/], [{ name: '-x' }, /invalid stack name/], [{ name: 'a/b' }, /invalid stack name/], [{ name: '..' }, /invalid stack name/], [{ name: 'a'.repeat(64) }, /at most 63/],
      [{ source: 'ftp' }, /editor or git/], [{ yaml: '  \n' }, /compose file is empty/],
      [{ source: 'git', repo: 'http://github.com/o/r', branch: 'main', file: 'c.yaml' }, /https/], [{ source: 'git', repo: 'https://github.com/o/r', branch: '-', file: 'c.yaml' }, /branch/],
      [{ source: 'git', repo: 'https://github.com/o/r', branch: 'main', file: '-' }, /file:/], [{ source: 'git', repo: '-', branch: 'main', file: 'c.yaml' }, /repo:/],
      [{ source: 'git', repo: 'https://github.com/o/r', branch: 'a..b', file: 'c.yaml' }, /branch/], [{ source: 'git', repo: 'https://github.com/o/r', branch: '-x', file: 'c.yaml' }, /branch/],
      [{ source: 'git', repo: 'https://github.com/o/r', branch: 'main', file: '/etc/x' }, /file:/], [{ source: 'git', repo: 'https://github.com/o/r', branch: 'main', file: '../x.yaml' }, /file:/],
      [{ source: 'git', repo: 'https://github.com/o/../x', branch: 'main', file: 'c.yaml' }, /repo: invalid path/], [{ source: 'git', repo: 'https://-evil.com/o/r', branch: 'main', file: 'c.yaml' }, /invalid host/],
      [{ source: 'git', repo: 'https://github.com/o/r;touch x', branch: 'main', file: 'c.yaml' }, /repo: invalid path/], [{ source: 'git', repo: 'https://user:pw@github.com/o/r', branch: 'main', file: 'c.yaml' }, /invalid host/],
      [{ source: 'git', repo: 'https://github.com/o/r', branch: 'ma in', file: 'c.yaml' }, /branch/], [{ source: 'git', repo: 'https://github.com/o/r', branch: 'main', file: 'a b.yaml' }, /file:/],
    ];
    for (const [o, why] of bad) expect(parseScriptOutput(deploy(o).stdout).error, JSON.stringify(o)).toMatch(why);
    expect(fs.existsSync(path.join(home, 'bosun-stacks', 'demo'))).toBe(false);
    fake('case "$1 $2" in "compose version") exit 1 ;; esac');
    expect(parseScriptOutput(deploy().stdout).error).toMatch(/Docker Compose .* is not installed/);
  });

  describe('git source', () => {
    const TOKEN = 'ghp_SECRET0123456789abcdef';
    const fakeGit = () => fakeCmd('git', `
{ echo "ENV GIT_CONFIG_COUNT=$GIT_CONFIG_COUNT"; echo "ENV GIT_CONFIG_KEY_0=$GIT_CONFIG_KEY_0"; echo "ENV GIT_CONFIG_VALUE_0=$GIT_CONFIG_VALUE_0"; echo "ENV GIT_CONFIG_KEY_1=$GIT_CONFIG_KEY_1"; echo "ENV GIT_CONFIG_VALUE_1=$GIT_CONFIG_VALUE_1"; echo "ENV GIT_ALLOW_PROTOCOL=$GIT_ALLOW_PROTOCOL"; echo "ENV SECRET=$BOSUN_SECRET_git_token"; } >> "$LOG"
case "$1" in
  clone) for last; do :; done; mkdir -p "$last/.git" "$last/deploy"; printf 'services:\\n  web:\\n    image: nginx\\n' > "$last/deploy/compose.yaml"; echo "Cloning into '$last'..." >&2 ;;
  *) case "$*" in *'config --get remote.origin.url'*) echo https://github.com/o/r ;; *'rev-parse'*) echo deadbeef ;; esac ;;
esac
exit 0`);
    const g = { source: 'git', yaml: '', env: '', repo: 'https://github.com/o/r', branch: 'main', file: 'deploy/compose.yaml' };
    const gitCalls = () => calls().filter((c) => c[0] === 'git').map((c) => c.slice(1).filter((a) => !a.startsWith('ENV ')));
    const envLines = () => fs.readFileSync(log, 'utf8').split('\n').filter((l) => l.startsWith('ENV '));
    beforeEach(() => composeFake(config('      "ports": []')));

    it.skipIf(!hasSh)('clones shallow over https, deploys the file inside the checkout, records the source; later deployments fetch and reset', () => {
      fakeGit();
      const r = parseScriptOutput(deploy(g).stdout);
      expect(r.error).toBeNull();
      expect(gitCalls()).toEqual([['clone', '--depth', '1', '--single-branch', '--branch', 'main', '--', 'https://github.com/o/r', shDir('demo') + '/repo']]);
      expect(fs.readFileSync(path.join(stackDir('demo'), 'bosun.meta'), 'utf8')).toMatch(/^source=git\nrepo=https:\/\/github.com\/o\/r\nbranch=main\nfile=deploy\/compose.yaml\ncredential=auto\nupdated=/);
      const up = dockerCalls().filter((x) => x[0] === 'compose' && x.includes('up'))[0];
      expect(up).toEqual(['compose', '-p', 'demo', '--project-directory', shDir('demo') + '/repo/deploy', '-f', shDir('demo') + '/repo/deploy/compose.yaml', 'up', '-d', '--remove-orphans']);
      expect(envLines()).toContain('ENV GIT_ALLOW_PROTOCOL=https');
      fs.writeFileSync(log, '');
      fakeGit();
      expect(parseScriptOutput(deploy(g).stdout).done).toBe('deployed demo');
      const repoDir = shDir('demo') + '/repo';
      expect(gitCalls().map((c) => c.join(' '))).toEqual([
        `-C ${repoDir} config --get remote.origin.url`, `-C ${repoDir} rev-parse HEAD`, `-C ${repoDir} fetch --depth 1 origin main`, `-C ${repoDir} reset --hard FETCH_HEAD`,
      ]);
    });

    it.skipIf(!hasSh)('the token travels only in the environment of git: never in an argument, in the output, in a file, or in docker\'s environment', () => {
      fakeGit();
      const res = deploy(g, { BOSUN_SECRET_git_token: TOKEN });
      expect(parseScriptOutput(res.stdout).done).toBe('deployed demo');
      const b64 = Buffer.from(`x-access-token:${TOKEN}`).toString('base64');
      const logText = fs.readFileSync(log, 'utf8');
      const argLines = logText.split('\n').filter((l) => l.startsWith('ARG '));
      expect(argLines.some((l) => l.includes(TOKEN) || l.includes(b64))).toBe(false);
      expect(res.stdout + res.stderr).not.toContain(TOKEN);
      expect(res.stdout + res.stderr).not.toContain(b64);
      expect(envLines()).toEqual(expect.arrayContaining([
        'ENV GIT_CONFIG_COUNT=2', 'ENV GIT_CONFIG_KEY_0=http.extraHeader', `ENV GIT_CONFIG_VALUE_0=Authorization: Basic ${b64}`,
        'ENV GIT_CONFIG_KEY_1=http.followRedirects', 'ENV GIT_CONFIG_VALUE_1=false', 'ENV SECRET=',
      ]));
      const files: string[] = [];
      const walk = (d: string) => { for (const e of fs.readdirSync(d, { withFileTypes: true })) { const p = path.join(d, e.name); if (e.isDirectory()) walk(p); else files.push(fs.readFileSync(p, 'utf8')); } };
      walk(home);
      expect(files.some((f) => f.includes(TOKEN) || f.includes(b64))).toBe(false);
      // the docker/compose calls do not inherit it either: the fake docker would have logged nothing, so check with an env dump
      fakeCmd('docker', 'env >> "$LOG.env"; case "$*" in *config*) cat "' + path.join(bin, 'cfg.json') + '" ;; esac; exit 0');
      deploy({ ...g }, { BOSUN_SECRET_git_token: TOKEN });
      expect(fs.readFileSync(path.join(bin, 'calls.log.env'), 'utf8')).not.toContain(TOKEN);
    });

    it.skipIf(!hasSh)('sends the GitHub token only to github.com, other hosts their own credential, and refuses an odd one before anything changes', () => {
      fakeGit();
      deploy({ ...g, repo: 'https://git.example.com/o/r' }, { BOSUN_SECRET_git_token: TOKEN });
      expect(envLines()).toContain('ENV GIT_CONFIG_COUNT=');
      expect(envLines().some((l) => l.includes('Authorization'))).toBe(false);
      fs.rmSync(stackDir('demo'), { recursive: true, force: true });
      fs.writeFileSync(log, '');
      fakeGit();
      const res = deploy({ ...g, repo: 'https://git.lan:3000/o/r' }, { BOSUN_SECRET_git_token: TOKEN, BOSUN_SECRET_git_credentials: 'git.lan:3000=bosun:s3cret' });
      expect(parseScriptOutput(res.stdout).done).toBe('deployed demo');
      expect(envLines()).toContain(`ENV GIT_CONFIG_VALUE_0=Authorization: Basic ${Buffer.from('bosun:s3cret').toString('base64')}`);
      expect(res.stdout + res.stderr).not.toContain('s3cret');
      fs.rmSync(stackDir('demo'), { recursive: true, force: true });
      expect(parseScriptOutput(deploy(g, { BOSUN_SECRET_git_token: 'a b;c' }).stdout).error).toMatch(/a Git credential has unexpected characters/);
      expect(fs.existsSync(stackDir('demo'))).toBe(false);
    });

    it.skipIf(!hasSh)('stack update fetches a private repository with its stored credential', () => {
      seed('p', { 'repo/.git/HEAD': 'x', 'repo/d/compose.yaml': 'x', 'bosun.meta': 'source=git\nrepo=https://gitlab.com/o/r\nbranch=main\nfile=d/compose.yaml\n' });
      composeFake(config('      "ports": []'));
      fakeGit();
      fs.writeFileSync(log, '');
      const r = out('stack_action.sh', { name: 'p', op: 'update' }, { BOSUN_CRED_GIT_HOST: 'gitlab.com', BOSUN_CRED_GIT_USERNAME: 'oauth2', BOSUN_CRED_GIT_TOKEN: 'glpat-XYZ' });
      expect(r.done).toBe('update: p');
      expect(envLines()).toContain(`ENV GIT_CONFIG_VALUE_0=Authorization: Basic ${Buffer.from('oauth2:glpat-XYZ').toString('base64')}`);
      expect(envLines()).toContain('ENV SECRET=');
    });

    it.skipIf(!hasSh)('a refused or broken git deployment removes a fresh clone, and a failing clone leaves no stack folder', () => {
      fakeGit();
      composeFake(config('      "privileged": true'));
      fakeGit();
      expect(parseScriptOutput(deploy(g).stdout).error).toMatch(/needs elevated container options \(/);
      expect(fs.existsSync(stackDir('demo'))).toBe(false);
      composeFake(config(''));
      fakeCmd('git', `echo 'fatal: repository not found' >&2; exit 128`);
      expect(parseScriptOutput(deploy(g).stdout).error).toMatch(/git clone failed: fatal: repository not found/);
      expect(fs.existsSync(stackDir('demo'))).toBe(false);
      fakeCmd('git', `case "$1" in clone) for last; do :; done; mkdir -p "$last/.git"; ;; esac; exit 0`);
      expect(parseScriptOutput(deploy(g).stdout).error).toMatch(/file deploy\/compose.yaml was not found in the repository/);
      expect(fs.existsSync(stackDir('demo'))).toBe(false);
    });

    it.skipIf(!hasSh)('a refused update of an existing checkout goes back to the previous commit', () => {
      fakeGit();
      expect(parseScriptOutput(deploy(g).stdout).error).toBeNull();
      composeFake(config('      "privileged": true'));
      fs.writeFileSync(log, '');
      fakeGit();
      expect(parseScriptOutput(deploy(g).stdout).error).toMatch(/needs elevated container options \(/);
      const repoDir = shDir('demo') + '/repo';
      expect(gitCalls().at(-1)!.join(' ')).toBe(`-C ${repoDir} reset --hard deadbeef`);
      expect(fs.existsSync(path.join(stackDir('demo'), 'repo'))).toBe(true);
    });
  });

  it.skipIf(!hasSh)('stack_action: docker compose -p with the stored files; external stacks only stop/start/restart/down', () => {
    seed('web', { 'compose.yaml': 'x', '.env': 'A=1', 'bosun.meta': 'source=editor\n' });
    seed('g', { 'repo/d/compose.yaml': 'x', 'bosun.meta': 'source=git\nfile=d/compose.yaml\n' });
    fake('exit 0');
    const web = shDir('web');
    const base = ['compose', '-p', 'web', '--project-directory', web, '-f', web + '/compose.yaml', '--env-file', web + '/.env'];
    const expected: Record<string, string[]> = { up: ['up', '-d', '--remove-orphans'], down: ['down'], restart: ['restart'], pull: ['pull'], update: ['up', '-d', '--build', '--remove-orphans'], stop: ['stop'], start: ['start'] };
    for (const [op, tail] of Object.entries(expected)) {
      fs.writeFileSync(log, '');
      expect(out('stack_action.sh', { name: 'web', op }).done, op).toBe(`${op}: web`);
      // update checks the files for risky options first (the same check as a deployment)
      const check = op === 'update' ? [[...base, 'config', '--format', 'json']] : [];
      expect(dockerCalls().filter((c) => c[0] === 'compose' && c[1] === '-p')).toEqual([...check, [...base, ...tail]]);
    }
    fs.writeFileSync(log, '');
    out('stack_action.sh', { name: 'g', op: 'restart' });
    expect(dockerCalls().filter((c) => c[1] === '-p')).toEqual([['compose', '-p', 'g', '--project-directory', shDir('g') + '/repo/d', '-f', shDir('g') + '/repo/d/compose.yaml', 'restart']]);
    fs.writeFileSync(log, '');
    expect(out('stack_action.sh', { name: 'ext', op: 'restart' }).done).toBe('restart: ext');
    expect(dockerCalls().filter((c) => c[1] === '-p')).toEqual([['compose', '-p', 'ext', 'restart']]);
    expect(out('stack_action.sh', { name: 'ext', op: 'up' }).error).toMatch(/not created by Bosun/);
    expect(out('stack_action.sh', { name: 'web', op: 'rm -rf' }).error).toMatch(/op must be/);
    expect(out('stack_action.sh', { name: 'Web', op: 'up' }).error).toMatch(/invalid stack name/);
    fake('case "$1 $2" in "compose version") exit 0 ;; esac; echo "service web: no such image" >&2; exit 1');
    expect(out('stack_action.sh', { name: 'web', op: 'start' }).error).toMatch(/docker compose start failed: service web: no such image/);
    fake('case "$1 $2" in "compose version") exit 1 ;; esac');
    expect(out('stack_action.sh', { name: 'web', op: 'start' }).error).toMatch(/is not installed/);
  });

  it.skipIf(!hasSh)('stack_action update re-checks the new version: risky options are refused (checkout restored) unless allow_risky', () => {
    seed('g', { 'repo/.git/HEAD': 'x', 'repo/d/compose.yaml': 'x', 'bosun.meta': 'source=git\nbranch=main\nfile=d/compose.yaml\n' });
    fakeCmd('git', `case "$*" in *'rev-parse HEAD'*) echo cafe1234 ;; esac; exit 0`);
    const repo = shDir('g') + '/repo';
    const gitArgs = () => calls().filter((c) => c[0] === 'git').map((c) => c.slice(1).join(' '));
    for (const svc of ['      "privileged": true', '      "volumes_from": [\n        "other"\n      ]', '      "network_mode": "service:vpn"',
      '      "volumes": [\n        {\n          "type": "bind",\n          "source": "/run",\n          "target": "/r"\n        }\n      ]']) {
      fs.writeFileSync(log, '');
      composeFake(config(svc));
      const r = out('stack_action.sh', { name: 'g', op: 'update' });
      expect(r.error, svc).toMatch(/the new version needs elevated container options .*it was not deployed/);
      expect(dockerCalls().some((c) => c.includes('up')), svc).toBe(false);
      expect(gitArgs().at(-1), svc).toBe(`-C ${repo} reset --hard cafe1234`);
      fs.writeFileSync(log, '');
      expect(out('stack_action.sh', { name: 'g', op: 'update', allow_risky: 'true' }).done, svc).toBe('update: g');
      expect(dockerCalls().some((c) => c.includes('--build')), svc).toBe(true);
    }
    // an ordinary new version goes through
    fs.writeFileSync(log, '');
    composeFake(config('      "ports": []'));
    expect(out('stack_action.sh', { name: 'g', op: 'update' }).done).toBe('update: g');
    expect(gitArgs()).toEqual([`-C ${repo} rev-parse HEAD`, `-c core.hooksPath=/dev/null -C ${repo} fetch --depth 1 origin main`, `-c core.hooksPath=/dev/null -C ${repo} reset --hard FETCH_HEAD`]);
  });

  it('stack_deploy and stack_action (update) use the same risk check, word for word', () => {
    const between = (s: string, from: string, to: string) => { const i = s.indexOf(from); return s.slice(i, s.indexOf(to, i)); };
    const parts = (f: string) => {
      const s = script(f).replace(/\r\n/g, '\n');
      return [between(s, 'sensitive() {', '\n}\n'), between(s, 'host_path_risk() {', '\n}\n'), between(s, '  function key(l,', "  }')")];
    };
    const [d, a] = [parts('stack_deploy.sh'), parts('stack_action.sh')];
    for (const p of d) expect(p.length).toBeGreaterThan(50);
    expect(a).toEqual(d);
  });

  it.skipIf(!hasSh)('stack_action guard_up returns at once and starts the stack from its files once nothing of it runs', async () => {
    seed('web', { 'compose.yaml': 'x', 'bosun.meta': 'source=editor\n' });
    // first two checks: still running (Portainer has not stopped it yet); then nothing runs
    fs.writeFileSync(path.join(bin, 'n'), '0');
    fake(`case "$*" in *"ps -q"*) n=$(cat "${sp(path.join(bin, 'n'))}"); echo $((n + 1)) > "${sp(path.join(bin, 'n'))}"; [ "$n" -lt 2 ] && echo abc123 ;; esac; exit 0`);
    const started = Date.now();
    expect(out('stack_action.sh', { name: 'web', op: 'guard_up' }).done).toBe('guard_up: web');
    expect(Date.now() - started).toBeLessThan(3000);
    const web = shDir('web');
    const up = ['compose', '-p', 'web', '--project-directory', web, '-f', web + '/compose.yaml', 'up', '-d', '--remove-orphans'];
    let seen = false;
    for (let i = 0; i < 40 && !seen; i++) {
      await new Promise(r => setTimeout(r, 250));
      seen = dockerCalls().some(c => c.join(' ') === up.join(' '));
    }
    expect(seen).toBe(true);
    expect(dockerCalls().filter(c => c.includes('-q')).length).toBeGreaterThanOrEqual(3);
    // an external stack (no stored files) cannot be guarded
    expect(out('stack_action.sh', { name: 'ext', op: 'guard_up' }).error).toMatch(/not created by Bosun/);
  }, 20000);

  it.skipIf(!hasSh)('stack_action retag pulls, tags, and re-creates only that service in the background; a failed pull changes nothing', async () => {
    seed('bosun', { 'compose.yaml': 'x', 'bosun.meta': 'source=editor\n' });
    fake('exit 0');
    const params = { name: 'bosun', op: 'retag', image: 'ghcr.io/reallango/bosun:sha-abcdef0', as: 'bosun:latest', service: 'bosun' };
    expect(out('stack_action.sh', params).done).toBe('retag: bosun bosun -> ghcr.io/reallango/bosun:sha-abcdef0');
    const d = shDir('bosun');
    let calls: string[] = [];
    for (let i = 0; i < 40; i++) {
      await new Promise(r => setTimeout(r, 250));
      calls = dockerCalls().map(c => c.join(' ')).filter(c => c !== 'compose version');
      if (calls.some(c => c.includes(' up '))) break;
    }
    // no image id from `docker image inspect` means no clean-up (nothing is removed on a guess)
    expect(calls).toEqual([
      'pull ghcr.io/reallango/bosun:sha-abcdef0',
      'tag ghcr.io/reallango/bosun:sha-abcdef0 bosun:latest',
      'image inspect --format {{.Id}} ghcr.io/reallango/bosun:sha-abcdef0',
      `compose -p bosun --project-directory ${d} -f ${d}/compose.yaml ps -aq bosun`,
      `compose -p bosun --project-directory ${d} -f ${d}/compose.yaml up -d --no-build --no-deps bosun`,
    ]);
    // a pull that fails: no tag, no restart
    fs.writeFileSync(log, '');
    fake('case "$1" in pull) echo "denied: not found" >&2; exit 1 ;; esac; exit 0');
    expect(out('stack_action.sh', params).error).toMatch(/pulling .* failed: denied: not found/);
    await new Promise(r => setTimeout(r, 2500));
    expect(dockerCalls().filter(c => c.join(' ') !== 'compose version').map(c => c[0])).toEqual(['pull']);
    // odd values are refused before anything runs
    fs.writeFileSync(log, '');
    expect(out('stack_action.sh', { ...params, image: 'x;reboot' }).error).toMatch(/image:/);
    expect(out('stack_action.sh', { ...params, service: '-x' }).error).toMatch(/service:/);
    expect(dockerCalls().filter(c => c.join(' ') !== 'compose version')).toEqual([]);
  }, 20000);

  it.skipIf(!hasSh)('stack_action retag keeps the new and the previous image and removes only the older ones of that one repository', async () => {
    seed('bosun', { 'compose.yaml': 'x', 'bosun.meta': 'source=editor\n' });
    const T = '\t';
    const img = (id: string, repo: string, tag: string) => `'"sha256:${id}"${T}"${repo}"${T}"${tag}"'`;
    const images = (upFails = false) => fake(`case "$1 $2" in
  "image inspect") echo sha256:new ;;
  "image ls") printf '%s\\n' ${[
    img('new', 'ghcr.io/o/bosun', 'sha-new'), img('prev', 'ghcr.io/o/bosun', 'sha-old'), img('one', 'ghcr.io/o/bosun', 'sha-1'),
    img('two', 'ghcr.io/o/bosun', 'sha-2'), img('other', 'docker.io/library/nginx', 'latest'), img('busy', 'ghcr.io/o/bosun', 'sha-inuse'),
  ].join(' ')} ;;
  "image rm") case "$3" in *sha-2) echo "conflict: image is being used by stopped container c1" >&2; exit 1 ;; esac; exit 0 ;;
esac
case "$1" in
  compose) case "$*" in *" ps -aq "*) echo c0 ;; *" up "*) ${upFails ? 'echo "no such image" >&2; exit 1' : 'exit 0'} ;; esac ;;
  inspect) case "$*" in *c0*) echo sha256:prev ;; *c1*) echo sha256:busy ;; esac ;;
  ps) echo c1 ;;
esac
exit 0`);
    images();
    const params = { name: 'bosun', op: 'retag', image: 'ghcr.io/o/bosun:sha-new', as: 'bosun:latest', service: 'bosun' };
    const r = out('stack_action.sh', params);
    expect(r.done).toBe('retag: bosun bosun -> ghcr.io/o/bosun:sha-new');
    // The script answers before the re-creation and clean-up run (detached): self-update depends on getting this answer
    // before the Bosun that asked is restarted.
    expect(dockerCalls().some(c => c[0] === 'image' && c[1] === 'rm')).toBe(false);
    let rms: string[] = [];
    for (let i = 0; i < 40; i++) {
      rms = dockerCalls().filter(c => c[0] === 'image' && c[1] === 'rm').map(c => c[2]);
      if (rms.length >= 2) break;
      await new Promise(res => setTimeout(res, 250));
    }
    // kept: the new image, the one the service ran before (one rollback), the image a stopped container uses and another
    // repository; removed: the two older images of the pulled image's repository, and a failed rm is not an error
    expect(rms.sort()).toEqual(['ghcr.io/o/bosun:sha-1', 'ghcr.io/o/bosun:sha-2']);
    expect(r.error).toBeNull();
    // the service did not come up on the new image: nothing is removed
    fs.writeFileSync(log, '');
    images(true);
    expect(out('stack_action.sh', params).done).toBe('retag: bosun bosun -> ghcr.io/o/bosun:sha-new');
    await new Promise(res => setTimeout(res, 3500));
    expect(dockerCalls().some(c => c.includes(' up ') || (c[0] === 'compose' && c.includes('up')))).toBe(true);
    expect(dockerCalls().filter(c => c[0] === 'image' && c[1] === 'rm')).toEqual([]);
  }, 20000);

  describe('update images', () => {
    const stackUpdateFake = (opts: { health?: string; newWeb?: string; newDb?: string } = {}) => {
      const marker = sp(path.join(bin, 'up'));
      fake(`
case "$*" in
  *' config --services'*) printf '%s\\n' web db ;;
  *' ps -aq web'*) if [ -f "${marker}" ]; then echo cweb2; else echo cweb; fi ;;
  *' ps -aq db'*) if [ -f "${marker}" ]; then echo cdb2; else echo cdb; fi ;;
  *' up -d --no-deps web'*) : > "${marker}"; exit 0 ;;
  *' up -d --force-recreate --no-deps web'*) exit 0 ;;
  *' pull'*) exit 0 ;;
esac
case "$*" in
  *'{{.Config.Image}}'*) case "$*" in *cweb*) echo nginx:1 ;; *cdb*) echo postgres:16 ;; esac; exit 0 ;;
  *'{{.Image}}'*) case "$*" in *cweb*) echo sha256:oldweb ;; *cdb*) echo sha256:olddb ;; esac; exit 0 ;;
  *'State.Health'*) printf '%s\\n' '${opts.health ?? 'true healthy'}'; exit 0 ;;
esac
case "$1 $2" in
  "image inspect") case "$*" in *nginx:1*) printf 'sha256:%s\\n' '${opts.newWeb ?? NEW}' ;; *postgres:16*) printf 'sha256:%s\\n' '${opts.newDb ?? 'olddb'}' ;; esac; exit 0 ;;
esac
exit 0`);
    };
    const P = { name: 'shop', op: 'update_images', service: '-', health_timeout: '5' };
    const E = { BOSUN_UPDATE_POLL: '0' };

    it.skipIf(!hasSh)('pulls, recreates only the service whose image changed and waits for its health', () => {
      seed('shop', { 'compose.yaml': 'x', 'bosun.meta': 'source=editor\n' });
      stackUpdateFake();
      const r = out('stack_action.sh', P, E);
      expect(r.error).toBeNull();
      expect(r.done).toBe('updated images: shop');
      const c = dockerCalls();
      const compose = c.filter((x) => x[1] === '-p');
      expect(compose.find((x) => x.includes('pull'))!.slice(-3)).toEqual(['pull', 'web', 'db']);
      expect(compose.find((x) => x.includes('up'))).toEqual(expect.arrayContaining(['up', '-d', '--no-deps', 'web']));
      expect(compose.some((x) => x.includes('up') && x.includes('db'))).toBe(false);
      expect(c.some((x) => x[0] === 'tag' || x[0] === 'rmi')).toBe(false);
    });

    it.skipIf(!hasSh)('does nothing when no service has a newer image', () => {
      seed('shop', { 'compose.yaml': 'x', 'bosun.meta': 'source=editor\n' });
      stackUpdateFake({ newWeb: 'oldweb' });
      const r = out('stack_action.sh', P, E);
      expect(r.error).toBeNull();
      expect(r.done).toBe('no newer images: shop');
      expect(dockerCalls().some((x) => x[1] === '-p' && x.includes('up'))).toBe(false);
    });

    it.skipIf(!hasSh)('an unhealthy service is put back on the recorded previous image and the action fails', () => {
      seed('shop', { 'compose.yaml': 'x', 'bosun.meta': 'source=editor\n' });
      stackUpdateFake({ health: 'true unhealthy' });
      const r = out('stack_action.sh', P, E);
      expect(r.error).toMatch(/rolled back: the service web is unhealthy/);
      const c = dockerCalls();
      expect(c.find((x) => x[0] === 'tag')).toEqual(['tag', 'sha256:oldweb', 'nginx:1']);
      expect(c.find((x) => x[1] === '-p' && x.includes('--force-recreate'))).toEqual(expect.arrayContaining(['up', '-d', '--force-recreate', '--no-deps', 'web']));
      expect(c.some((x) => x[0] === 'rmi')).toBe(false);
    });

    it.skipIf(!hasSh)('one named service is pulled and updated on its own', () => {
      seed('shop', { 'compose.yaml': 'x', 'bosun.meta': 'source=editor\n' });
      stackUpdateFake();
      const r = out('stack_action.sh', { ...P, service: 'web' }, E);
      expect(r.done).toBe('updated images: shop');
      const compose = dockerCalls().filter((x) => x[1] === '-p');
      expect(compose.find((x) => x.includes('pull'))!.slice(-2)).toEqual(['pull', 'web']);
      expect(compose.some((x) => x.includes('up') && x.includes('db'))).toBe(false);
      expect(dockerCalls().some((x) => x.join(' ').includes('config --services'))).toBe(false);
    });

    it.skipIf(!hasSh)('refuses a stack Bosun does not manage (import it first) and Bosun itself', () => {
      fake('exit 0');
      expect(out('stack_action.sh', { ...P, name: 'ext' }, E).error).toMatch(/not created by Bosun .*import it first/);
      seed('bosun', { 'compose.yaml': 'x', 'bosun.meta': 'source=editor\n' });
      expect(out('stack_action.sh', { ...P, name: 'bosun' }, E).error).toMatch(/Bosun's own stack; update it from Settings → Updates/);
      seed('shop', { 'compose.yaml': 'x', 'bosun.meta': 'source=editor\n' });
      fake(`case "$*" in
  *' config --services'*) printf '%s\\n' bosun ;;
  *' ps -aq bosun'*) echo cbosun ;;
  *'{{.Config.Image}}'*) echo ghcr.io/o/bosun:1 ;;
esac
exit 0`);
      expect(out('stack_action.sh', P, E).error).toMatch(/runs Bosun itself; update it from Settings → Updates/);
    });
  });

  it.skipIf(!hasSh)('stack_deploy also catches shared namespaces, volumes_from, build settings and host files used as secrets', () => {
    const risky: [string, string, RegExp][] = [
      ['      "volumes_from": [\n        "db"\n      ]', '', /volumes of db/],
      ['      "network_mode": "container:abc"', '', /network of container:abc/],
      ['      "pid": "service:x"', '', /PID namespace of service:x/],
      ['      "runtime": "runc-hacked"', '', /runtime runc-hacked/],
      ['      "device_cgroup_rules": [\n        "c 1:3 mr"\n      ]', '', /device rule c 1:3 mr/],
      ['      "build": {\n        "context": "/etc",\n        "dockerfile": "Dockerfile"\n      }', '', /host path \/etc/],
      ['      "build": {\n        "context": "/srv/app",\n        "network": "host"\n      }', '', /host network while building/],
      ['', ',\n  "secrets": {\n    "s": {\n      "name": "demo_s",\n      "file": "/etc/shadow"\n    }\n  }', /host path \/etc\/shadow/],
      ['', ',\n  "configs": {\n    "c": {\n      "name": "demo_c",\n      "file": "/root/.ssh/id_rsa"\n    }\n  }', /host path \/root\/.ssh\/id_rsa/],
    ];
    for (const [svc, top, why] of risky) {
      composeFake(config(svc, top));
      const r = parseScriptOutput(deploy().stdout);
      expect(r.error, svc + top).toMatch(why);
      expect(fs.existsSync(stackDir('demo')), svc + top).toBe(false);
    }
    composeFake(config('      "build": {\n        "context": "/srv/app",\n        "dockerfile": "Dockerfile"\n      }', ',\n  "secrets": {\n    "s": {\n      "name": "demo_s",\n      "file": "/srv/app/secret.txt"\n    }\n  }'));
    expect(parseScriptOutput(deploy().stdout).error).toBeNull();
  });

  it.skipIf(!hasSh)('stack_remove: down (with --volumes when asked), then the folder goes; a failing down keeps it', () => {
    seed('web', { 'compose.yaml': 'x', 'bosun.meta': 'source=editor\n' });
    fake('exit 0');
    const web = stackDir('web');
    const shweb = shDir('web');
    expect(out('stack_remove.sh', { name: 'web', volumes: 'true' }).done).toBe('removed stack web');
    expect(dockerCalls().filter((c) => c[1] === '-p')).toEqual([['compose', '-p', 'web', '--project-directory', shweb, '-f', shweb + '/compose.yaml', 'down', '--remove-orphans', '--volumes']]);
    expect(fs.existsSync(web)).toBe(false);
    seed('web', { 'compose.yaml': 'x', 'bosun.meta': 'source=editor\n' });
    fs.writeFileSync(log, '');
    out('stack_remove.sh', { name: 'web', volumes: 'false' });
    expect(dockerCalls().filter((c) => c[1] === '-p')[0].slice(-2)).toEqual(['down', '--remove-orphans']);
    seed('keep', { 'compose.yaml': 'x', 'bosun.meta': 'source=editor\n' });
    fake('case "$1 $2" in "compose version") exit 0 ;; esac; echo "boom" >&2; exit 1');
    expect(out('stack_remove.sh', { name: 'keep', volumes: 'false' }).error).toMatch(/down failed: boom/);
    expect(fs.existsSync(stackDir('keep'))).toBe(true);
    expect(out('stack_remove.sh', { name: '../..', volumes: 'false' }).error).toMatch(/invalid stack name/);
  });

  describe('stack lock', () => {
    const isRoot = typeof process.getuid === 'function' && process.getuid() === 0;
    const lockDir = (n: string) => path.join(home, 'bosun-stacks', `.lock-${n}`);
    /** Docker answers the probes before the lock and succeeds otherwise. */
    const runStack = (file: string, params: Record<string, string>) => {
      fake(`case "$1 $2" in "compose version") echo v2 ;; esac
case "$1" in ps) exit 0 ;; esac
exit 0`);
      return out(file, params);
    };
    const beforeLock: [string, Record<string, string>][] = [
      ['stack_deploy.sh', { name: 'demo', source: 'editor', yaml: 'services:\n  web:\n    image: nginx\n', env: '', repo: '-', branch: '-', file: '-', pull: 'false', allow_risky: 'false' }],
      ['stack_action.sh', { name: 'demo', op: 'restart' }],
      ['stack_remove.sh', { name: 'demo', volumes: 'false' }],
    ];

    it.skipIf(!hasSh)('an unusable stack folder is reported as such, not as another operation', () => {
      // A regular file where the folder belongs makes mkdir fail for any user, root included.
      for (const [file, params] of beforeLock) {
        fs.rmSync(path.join(home, 'bosun-stacks'), { recursive: true, force: true });
        fs.writeFileSync(path.join(home, 'bosun-stacks'), 'not a folder');
        const r = runStack(file, params);
        expect(r.error, file).toMatch(/cannot use the stack folder .*bosun-stacks: it is not writable by /);
        expect(r.error, file).toContain('owner: ');
        expect(r.error, file).toContain('fix its ownership or permissions');
        expect(r.error, file).not.toMatch(/another operation is running/);
      }
    });

    it.skipIf(!hasSh || isRoot)('a read-only stack folder is reported as not writable (skipped as root)', () => {
      const dir = path.join(home, 'bosun-stacks');
      fs.mkdirSync(dir, { mode: 0o500 });
      try {
        const r = runStack('stack_remove.sh', { name: 'demo', volumes: 'false' });
        expect(r.error).toMatch(/cannot use the stack folder .*bosun-stacks: it is not writable by /);
        expect(r.error).not.toMatch(/another operation is running/);
      } finally {
        fs.chmodSync(dir, 0o700);
      }
    });

    it.skipIf(!hasSh)('a lock that cannot be created reports mkdir\'s reason, not another operation', () => {
      fs.mkdirSync(path.join(home, 'bosun-stacks'), { recursive: true });
      const l = lockDir('demo');
      fs.symlinkSync('/nonexistent-bosun-lock-target', l);
      const old = new Date(Date.now() - 5 * 60 * 1000);
      fs.lutimesSync(l, old, old);
      const r = runStack('stack_remove.sh', { name: 'demo', volumes: 'false' });
      expect(r.error).toMatch(/cannot create the lock for stack demo in .*bosun-stacks: \S/);
      expect(r.error).not.toMatch(/another operation is running/);
    });

    it.skipIf(!hasSh)('a live lock still says another operation is running', () => {
      seed('demo', { 'compose.yaml': 'x', 'bosun.meta': 'source=editor\n' });
      fs.mkdirSync(lockDir('demo'), { recursive: true });
      fs.writeFileSync(path.join(lockDir('demo'), 'pid'), String(process.pid));
      const r = runStack('stack_remove.sh', { name: 'demo', volumes: 'false' });
      expect(r.error).toMatch(/another operation is running on the stack demo/);
      expect(fs.existsSync(stackDir('demo'))).toBe(true);
    });

    it.skipIf(!hasSh)('a lock left by a dead process is taken over', () => {
      seed('demo', { 'compose.yaml': 'x', 'bosun.meta': 'source=editor\n' });
      const dead = spawnSync('sh', ['-c', 'echo $$'], { encoding: 'utf8' }).stdout.trim();
      fs.mkdirSync(lockDir('demo'), { recursive: true });
      fs.writeFileSync(path.join(lockDir('demo'), 'pid'), dead);
      const r = runStack('stack_remove.sh', { name: 'demo', volumes: 'false' });
      expect(r.error).toBeNull();
      expect(r.done).toBe('removed stack demo');
      expect(fs.existsSync(lockDir('demo'))).toBe(false);
    });

    it('the lock text is the same in deploy, action and remove', () => {
      const block = (f: string) => /# >>> stack lock[\s\S]*# <<< stack lock/.exec(script(f))![0];
      const first = block('stack_deploy.sh');
      for (const f of ['stack_action.sh', 'stack_remove.sh']) expect(block(f), f).toBe(first);
    });
  });

  describe('overrides (svc.<service>.<key>=value lines)', () => {
    /** compose answers `version --short` with `ver`, and prints `cfg` for config. */
    const ovFake = (cfg: string, ver = '2.29.1', declaredNetworks = 'backend\n') => {
      fs.writeFileSync(path.join(bin, 'cfg.json'), cfg);
      fs.writeFileSync(path.join(bin, 'networks.txt'), declaredNetworks);
      fake(`case "$*" in "compose version --short") echo ${ver}; exit 0 ;; "compose version") echo v2; exit 0 ;; esac
case "$*" in *' config --networks'*) cat "${path.join(bin, 'networks.txt')}" ;; esac
case "$*" in *' config --format json'*) cat "${path.join(bin, 'cfg.json')}" ;; esac
exit 0`);
    };
    const OVERRIDE = '# the dialog\nsvc.web.container_name=shop-web\nsvc.web.port=127.0.0.1:8081:80/tcp\nsvc.web.port=9000:9000/udp\nsvc.web.volume=./data:/data\nsvc.web.volume=named:/n:ro\nsvc.web.network=backend\nsvc.db.port=\n';

    it.skipIf(!hasSh)('writes compose.override.yaml with !override tags, checks and starts with both files, and stores the lines', () => {
      ovFake(config('      "ports": []'));
      const r = parseScriptOutput(deploy({ override: OVERRIDE }).stdout);
      expect(r.error).toBeNull();
      expect(r.done).toBe('deployed demo');
      expect(r.steps).toEqual(['Reading the compose file', 'Checking the compose file', 'Storing the stack files', `Starting the stack demo`]);
      const d = stackDir('demo'); const sd = shDir('demo');
      expect(fs.readFileSync(path.join(d, 'compose.override.yaml'), 'utf8')).toBe([
        'services:', '  "web":', '    container_name: "shop-web"', '    ports: !override', '      - "127.0.0.1:8081:80/tcp"', '      - "9000:9000/udp"',
        '    volumes: !override', '      - "./data:/data"', '      - "named:/n:ro"', '    networks: !override', '      - "backend"',
        '  "db":', '    ports: !override []', '',
      ].join('\n'));
      expect(fs.readFileSync(path.join(d, 'bosun.override'), 'utf8')).toBe(OVERRIDE);
      expect(fs.readdirSync(d).sort()).toEqual(['.env', 'bosun.meta', 'bosun.override', 'compose.override.yaml', 'compose.yaml']);
      const c = dockerCalls().filter((x) => x[0] === 'compose' && x[1] === '-p' && !x.includes('--networks'));
      expect(c[0]).toEqual(['compose', '-p', 'demo', '--project-directory', sd, '-f', sd + '/compose.yaml.new', '-f', sd + '/compose.override.yaml.new', '--env-file', sd + '/.env.new', 'config', '--format', 'json']);
      expect(c[1]).toEqual(['compose', '-p', 'demo', '--project-directory', sd, '-f', sd + '/compose.yaml', '-f', sd + '/compose.override.yaml', '--env-file', sd + '/.env', 'up', '-d', '--remove-orphans']);
      // stack_get hands the lines back, stack_action keeps using the override file
      expect(JSON.parse(run('stack_get.sh', { name: 'demo' }).stdout).override).toBe(OVERRIDE);
      fs.writeFileSync(log, '');
      out('stack_action.sh', { name: 'demo', op: 'restart' });
      expect(dockerCalls().filter((x) => x[1] === '-p')).toEqual([['compose', '-p', 'demo', '--project-directory', sd, '-f', sd + '/compose.yaml', '-f', sd + '/compose.override.yaml', '--env-file', sd + '/.env', 'restart']]);
    });

    it.skipIf(!hasSh)('a network the compose file does not declare is attached as an external network; declared ones are left alone', () => {
      ovFake(config('      "ports": []'), '2.29.1', 'default\nbackend\n');
      const r = parseScriptOutput(deploy({ override: 'svc.web.network=backend\nsvc.web.network=ainet\n' }).stdout);
      expect(r.error).toBeNull();
      expect(fs.readFileSync(path.join(stackDir('demo'), 'compose.override.yaml'), 'utf8')).toBe([
        'services:', '  "web":', '    networks: !override', '      - "backend"', '      - "ainet"',
        '', 'networks:', '  "ainet":', '    external: true', '', '',
      ].join('\n'));
    });

    it.skipIf(!hasSh)('no override lines: no override file, and an old one is removed (also when only comments or empty container names are given)', () => {
      ovFake(config('      "ports": []'));
      deploy({ override: 'svc.web.port=8080:80' });
      expect(fs.existsSync(path.join(stackDir('demo'), 'compose.override.yaml'))).toBe(true);
      fs.writeFileSync(log, '');
      expect(parseScriptOutput(deploy({ override: '' }).stdout).done).toBe('deployed demo');
      for (const f of ['compose.override.yaml', 'bosun.override']) expect(fs.existsSync(path.join(stackDir('demo'), f)), f).toBe(false);
      const sd = shDir('demo');
      expect(dockerCalls().filter((x) => x[1] === '-p').map((x) => x.slice(5, 8).join(' '))).toEqual([`-f ${sd}/compose.yaml.new --env-file`, `-f ${sd}/compose.yaml --env-file`]);
      deploy({ override: 'svc.web.port=8080:80' });
      expect(parseScriptOutput(deploy({ override: '# nothing\n\nsvc.web.container_name=\n' }).stdout).done).toBe('deployed demo');
      expect(fs.existsSync(path.join(stackDir('demo'), 'compose.override.yaml'))).toBe(false);
      expect(JSON.parse(run('stack_get.sh', { name: 'demo' }).stdout).override).toBe('');
    });

    it.skipIf(!hasSh)('refuses lines that are not valid before anything is stored or compose is asked', () => {
      ovFake(config('      "ports": []'));
      const bad: [string, RegExp][] = [
        ['port=8080:80', /^override line 1: use svc\.<service>/], ['svc.web.port', /has no '='/], ['svc.web.ports=1:2', /use svc\./], ['svc.web.image=x', /use svc\./], ['svc..port=1:2', /use svc\./],
        ['svc.web.port=abc', /port: use \[hostip:\]hostport:containerport/], ['svc.web.port=1:2:3:4', /port: use/], ['svc.web.volume=/a', /volume: use source:target/], ['svc.web.volume=/a:rel', /target must be an absolute path/],
        ['svc.web.volume=/a:/b:zz', /mode can only be ro or rw/], ['svc.web.volume=../x:/y', /source must be a volume name/], ['svc.web.volume=./../x:/y', /\.\. is not allowed/], ['svc.web.volume=a/b:/y', /source must be a volume name/],
        ['svc.web.network=bad name', /network: invalid network name/], ['svc.web.container_name=bad name', /container_name: use letters/], ['svc.web.container_name=a\nsvc.web.container_name=b', /given twice for web/],
        ['svc.web.port=1:2$(x)', /characters that are not allowed/], ['svc.web.volume=/a:/b"', /characters that are not allowed/], ['svc.web.volume=/a\\b:/c', /characters that are not allowed/],
        ['svc.web.port=' + 'x'.repeat(1001), /longer than 1000/], [Array.from({ length: 201 }, (_, i) => `svc.s${i}.port=1:2`).join('\n'), /too many lines/],
      ];
      for (const [o, why] of bad) {
        fs.writeFileSync(log, '');
        const r = parseScriptOutput(deploy({ override: o }).stdout);
        expect(r.error ?? 'NO ERROR', o.slice(0, 50)).toMatch(why);
        expect(r.done).toBeNull();
        expect(dockerCalls().filter((x) => x[1] === '-p')).toEqual([]);
        expect(fs.existsSync(stackDir('demo')), o.slice(0, 50)).toBe(false);
      }
    });

    it.skipIf(!hasSh)('needs Docker Compose 2.24 for the !override tags, says so, and stores nothing; without overrides any version works', () => {
      for (const [ver, ok] of [['2.20.1', false], ['v2.23.9', false], ['1.29.2', false], ['2.24.0', true], ['v2.29.1', true], ['5.6.1', true], ['dev', true]] as const) {
        ovFake(config('      "ports": []'), ver);
        const r = parseScriptOutput(deploy({ override: 'svc.web.port=8080:80' }).stdout);
        if (ok) expect(r.done, ver).toBe('deployed demo'); else { expect(r.error, ver).toBe(`Overriding ports, volumes, networks or the container name needs Docker Compose 2.24 or newer (this host has ${ver.replace(/^v/, '')})`); expect(fs.existsSync(stackDir('demo')), ver).toBe(false); }
        fs.rmSync(stackDir('demo'), { recursive: true, force: true });
      }
      ovFake(config('      "ports": []'), '2.10.0');
      expect(parseScriptOutput(deploy({ override: '' }).stdout).done).toBe('deployed demo');
    });

    it.skipIf(!hasSh)('the risky check reads the MERGED configuration: a refused override keeps the stored stack as it was', () => {
      ovFake(config('      "ports": []'));
      deploy({ override: 'svc.web.port=8080:80' });
      const before = fs.readFileSync(path.join(stackDir('demo'), 'compose.override.yaml'), 'utf8');
      // the merged config (what compose prints for the two files) has a host path of /etc
      ovFake(config('      "volumes": [\n        {\n          "type": "bind",\n          "source": "/etc",\n          "target": "/x"\n        }\n      ]'));
      const r = parseScriptOutput(deploy({ override: 'svc.web.volume=/etc:/x' }).stdout);
      expect(r.error).toBe('needs elevated container options (host path /etc)');
      expect(fs.readFileSync(path.join(stackDir('demo'), 'compose.override.yaml'), 'utf8')).toBe(before);
      expect(fs.readFileSync(path.join(stackDir('demo'), 'bosun.override'), 'utf8')).toBe('svc.web.port=8080:80\n');
      expect(fs.existsSync(path.join(stackDir('demo'), 'compose.override.yaml.new'))).toBe(false);
      // with the permission it goes through
      expect(parseScriptOutput(deploy({ override: 'svc.web.volume=/etc:/x', allow_risky: 'true' }).stdout).done).toBe('deployed demo');
    });

    it.skipIf(!hasSh)('a git stack passes the override file as the second -f next to the file of the checkout', () => {
      ovFake(config('      "ports": []'));
      fakeCmd('git', `case "$*" in clone*|*' clone '*) for last; do :; done; mkdir -p "$last/.git" "$last/deploy"; printf 'services:\\n  web:\\n    image: nginx\\n' > "$last/deploy/compose.yaml" ;; esac; exit 0`);
      const r = parseScriptOutput(deploy({ source: 'git', yaml: '', env: '', repo: 'https://github.com/o/r', branch: 'main', file: 'deploy/compose.yaml', override: 'svc.web.network=backend' }).stdout);
      expect(r.error).toBeNull();
      const sd = shDir('demo');
      const up = dockerCalls().filter((x) => x[1] === '-p').at(-1)!;
      expect(up).toEqual(['compose', '-p', 'demo', '--project-directory', sd + '/repo/deploy', '-f', sd + '/repo/deploy/compose.yaml', '-f', sd + '/compose.override.yaml', 'up', '-d', '--remove-orphans']);
    });
  });
});

// ---------------------------------------------------------------------------------------------------------------------------------
// Round 2: logs, steps, prune, exports, convert, exposed ports, git datasets, stack overrides. Real outputs of Docker 29 on a host were
// captured for the fixtures (the facts a container prints through the template of the export scripts, `docker compose config`).
// ---------------------------------------------------------------------------------------------------------------------------------
const lines = (a: string[]) => a.join('\n') + '\n';
/** Everything a dataset prints is one JSON document. */
const json = (file: string, params: Record<string, string> = {}, extraEnv: Record<string, string> = {}) => JSON.parse(run(file, params, extraEnv).stdout);
/** A private TMPDIR, so that a test can see that the scripts remove their temporary folders. */
const privateTmp = () => { const t = path.join(bin, 'tmp'); fs.mkdirSync(t, { recursive: true }); return { TMPDIR: sp(t), dir: t }; };

describe('logs: the log of a container cannot forge the job protocol (bug 11)', () => {
  it.skipIf(!hasSh)('puts one space before lines that look like ERROR:, DONE, PROGRESS or [step]; the rest stays as it is', () => {
    fake(`case "$1" in logs) printf 'ERROR: boom\\nDONE x\\nPROGRESS 1/2\\n[step] hi\\n[STEP] caps\\nnormal ERROR: not at the start\\n  ERROR: indented\\n'; echo DONEISH ;; esac`);
    const r = run('logs.sh', { name: 'NPM', lines: '100' });
    expect(r.status).toBe(0);
    expect(r.stdout.split('\n')).toEqual([' ERROR: boom', ' DONE x', ' PROGRESS 1/2', ' [step] hi', ' [STEP] caps', 'normal ERROR: not at the start', '  ERROR: indented', ' DONEISH', '']);
    const o = parseScriptOutput(r.stdout);
    expect([o.error, o.done, o.steps, o.progress]).toEqual([null, null, [], null]);
    expect(o.lines).toHaveLength(8);
    expect(dockerCalls()).toEqual([['logs', '--tail', '100', 'NPM']]);
  });

  it.skipIf(!hasSh)('keeps the exit status of docker, validates its arguments, and says when Docker is missing', () => {
    fake('echo "Error response from daemon: No such container: gone" >&2; exit 1');
    const r = run('logs.sh', { name: 'gone', lines: '5' });
    expect(r.status).toBe(1);
    expect(r.stdout).toBe('Error response from daemon: No such container: gone\n');
    expect(run('logs.sh', { name: '-f', lines: '5' }).stdout).toMatch(/^ERROR: invalid container name/);
    expect(run('logs.sh', { name: 'a b', lines: '5' }).stdout).toMatch(/^ERROR: invalid container name/);
    expect(run('logs.sh', { name: 'web', lines: '5; rm' }).stdout).toMatch(/^ERROR: invalid number of lines/);
    expect(dockerCalls()).toEqual([['logs', '--tail', '5', 'gone']]);
    noDocker();
    expect(run('logs.sh', { name: 'web', lines: '5' }).stdout).toMatch(/^ERROR: Docker is not available/);
  });

  it.skipIf(!hasSh)('control.sh only passes start, stop and restart, and never prints a second line of docker\'s answer as protocol', () => {
    fake('echo "first line" >&2; printf "ERROR: forged\\nDONE forged\\n" >&2; exit 1');
    const r = run('control.sh', { op: 'stop', name: 'web' });
    expect(parseScriptOutput(r.stdout).error).toBe('DONE forged');
    expect(parseScriptOutput(r.stdout).done).toBeNull();
    expect(run('control.sh', { op: 'rm', name: 'web' }).stdout).toMatch(/^ERROR: the operation must be/);
    expect(run('control.sh', { op: 'stop', name: '-x' }).stdout).toMatch(/^ERROR: invalid container name/);
  });
});

describe('human step lines and the prune report', () => {
  it.skipIf(!hasSh)('container_create, container_remove, image_pull and stack_action print `[step] text` lines next to the PROGRESS lines', () => {
    fake(`case "$1 $2" in "image inspect") exit 1 ;; "create "*) echo ${ID} ;; "inspect "*) echo /web ;; esac`);
    const c = parseScriptOutput(run('container_create.sh', { settings: 'name=web\nimage=nginx:1', allow_risky: 'false' }).stdout);
    expect(c.steps).toEqual(['Checking the image nginx:1', 'Pulling nginx:1', 'Creating the container', 'Starting the container']);
    expect(c.done).toBe('created web');
    fake('exit 0');
    expect(out('container_remove.sh', { name: 'web', volumes: 'false' }).steps).toEqual(['Removing the container web']);
    expect(out('image_pull.sh', { ref: 'nginx:1' }).steps).toEqual(['Pulling nginx:1']);
    fs.mkdirSync(path.join(home, 'bosun-stacks', 'web'), { recursive: true });
    fs.writeFileSync(path.join(home, 'bosun-stacks', 'web', 'compose.yaml'), 'x');
    expect(out('stack_action.sh', { name: 'web', op: 'restart' }).steps).toEqual(['Running docker compose restart for the stack web']);
    expect(out('stack_remove.sh', { name: 'web', volumes: 'false' }).steps).toEqual(['Taking the stack web down', 'Deleting the stored stack files']);
  });

  it.skipIf(!hasSh)('image_prune says how many images went and how much space came back (the images before and after are compared)', () => {
    const state = path.join(bin, 'ls.count');
    fs.writeFileSync(state, '0');
    const A = 'sha256:' + 'a'.repeat(64); const B = 'sha256:' + 'b'.repeat(64); const C = 'sha256:' + 'c'.repeat(64); const E = 'sha256:' + 'e'.repeat(64);
    fake(`case "$1 $2" in
  "image ls") n=$(cat "${sp(state)}"); echo $((n + 1)) > "${sp(state)}"; if [ $n -eq 0 ]; then printf '${A}\\n${B}\\n${C}\\n${E}\\n'; else printf '${E}\\n'; fi ;;
  "image prune") printf 'Deleted Images:\\nuntagged: x:1\\ndeleted: ${A}\\ndeleted: layer\\nTotal reclaimed space: 1.2GB\\n' ;;
esac`);
    const r = parseScriptOutput(run('image_prune.sh', { all: 'true' }).stdout);
    expect(r.done).toBe('removed 3 images, reclaimed 1.2GB');
    expect(r.steps).toEqual(['Removing every image no container uses']);
    expect(dockerCalls().map((c) => c.join(' '))).toEqual(['image ls -a -q --no-trunc', 'image prune -f -a', 'image ls -a -q --no-trunc']);
    fs.writeFileSync(state, '0');
    fake(`case "$1 $2" in
  "image ls") n=$(cat "${sp(state)}"); echo $((n + 1)) > "${sp(state)}"; if [ $n -eq 0 ]; then printf '${A}\\n${E}\\n'; else printf '${E}\\n'; fi ;;
  "image prune") printf 'Deleted Images:\\ndeleted: ${A}\\nTotal reclaimed space: 5.5MB\\n' ;;
esac`);
    expect(out('image_prune.sh', { all: 'false' }).done).toBe('removed 1 image, reclaimed 5.5MB');
    fake('case "$1 $2" in "image prune") echo "Total reclaimed space: 0B" ;; esac');
    expect(out('image_prune.sh', { all: 'false' }).done).toBe('removed 0 images, reclaimed 0B');
    fake('case "$1 $2" in "image prune") echo "Error response from daemon: a prune operation is already running" >&2; exit 1 ;; esac');
    expect(out('image_prune.sh', { all: 'false' }).error).toMatch(/already running/);
  });
});

describe('export_run and export_compose (datasets)', () => {
  const FACTS = lines([
    "ID \"5d3d146bc88fe37079c9fe4bc1cfdad948e888e44f1d22715df2b7264259155c\"",
    "NAME \"/bsbt-web\"",
    "IMAGE \"alpine:3.20\"",
    "IMGID sha256:d9e853e87e55526f6b2917df91a2115c36dd7c696a35be12163d44e6e2a4b6bc",
    "ENV \"A=1\"",
    "ENV \"B=a b $x \\\"q\\\" it's\"",
    "ENV \"PATH=/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin\"",
    "CMDJ [\"-c\",\"sleep 600\"]",
    "EPJ [\"sh\"]",
    "CMD \"-c\"",
    "CMD \"sleep 600\"",
    "EP \"sh\"",
    "LABEL \"my.label=x y\"",
    "PORT \"\" \"18443\" \"443/tcp\"",
    "PORT \"127.0.0.1\" \"18080\" \"80/tcp\"",
    "MNT \"volume\" \"667410d46cf6114b6e58d63aa0bbabcbc2c2411c1d2db0987e425db81107109a\" \"/var/lib/docker/volumes/667410d46cf6114b6e58d63aa0bbabcbc2c2411c1d2db0987e425db81107109a/_data\" \"/anonvol\" true",
    "MNT \"bind\" null \"/tmp/bsbt-bind\" \"/bind\" false",
    "MNT \"volume\" \"bsbt-vol\" \"/var/lib/docker/volumes/bsbt-vol/_data\" \"/data\" true",
    "TMPFS \"/run:size=10m\"",
    "NETMODE \"bsbt-net\"",
    "NETN \"bsbt-net\"",
    "ALIAS \"bsbt-net\" \"w1\"",
    "RP \"on-failure\"",
    "RPN 3",
    "HOSTNAME \"bsbthost\"",
    "USER \"1000:1000\"",
    "WORKDIR \"/tmp\"",
    "MEM 268435456",
    "NANO 500000000",
    "DNS \"1.1.1.1\"",
    "EXTRAHOST \"h:10.0.0.9\"",
    "LOGT \"json-file\"",
    "LOGO \"max-size=1m\"",
    "STOPSIG \"SIGINT\"",
    "STOPTO 7",
    "TTY true",
    "OPEN true",
    "INIT true",
    "RO true",
    "HEALTHJ {\"Interval\":30000000000,\"Test\":[\"CMD-SHELL\",\"true\"]}",
    "HKIND \"CMD-SHELL\"",
    "HARG \"true\"",
    "HINT 30000000000",
    "HTO <no value>",
    "HRET <no value>",
    "HSTART <no value>",
    "PRIV false",
    "PIDM \"\"",
    "IPCM \"private\"",
    "CAPADD \"CAP_NET_ADMIN\"",
    "CAPDROP \"CAP_MKNOD\"",
    "SECOPT \"no-new-privileges\"",
    "SYSCTL \"net.ipv4.ip_unprivileged_port_start=0\"",
    "ULIM \"nofile\" 1024 2048",
    "SHM 134217728",
    "OOM 0",
    "CGP \"\"",
    "RT \"runc\"",
    "CPUSET \"\"",
    "CPUSHARES 0",
    "PIDSLIM <no value>",
    "MEMRES 0",
    "UTS \"\"",
    "USERNS \"\"",
  ]);
  const IFACTS = lines([
    "ENV \"PATH=/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin\"",
    "CMDJ [\"/bin/sh\"]",
    "EPJ null",
    "USER null",
    "WORKDIR \"/\"",
    "STOPSIG null",
    "HEALTHJ null",
  ]);
  const exportFake = (opts: { facts?: string; ifacts?: string; vols?: string[]; nets?: string[] } = {}) => {
    fs.writeFileSync(path.join(bin, 'facts.txt'), opts.facts ?? FACTS);
    fs.writeFileSync(path.join(bin, 'ifacts.txt'), opts.ifacts ?? IFACTS);
    fake(`case "$1 $2" in
  "inspect --type") cat "${sp(path.join(bin, 'facts.txt'))}" ;;
  "image inspect") cat "${sp(path.join(bin, 'ifacts.txt'))}" ;;
  "volume ls") printf '%s\\n' ${(opts.vols ?? ['bsbt-vol']).map((v) => `'${v}'`).join(' ')} ;;
  "network ls") printf '%s\\n' ${(opts.nets ?? ['bridge', 'bsbt-net']).map((v) => `'${v}'`).join(' ')} ;;
esac`);
  };
  const text = (file: string, name = 'bsbt-web') => { const j = json(file, { name }); expect(Object.keys(j)).toEqual(['text']); return j.text as string; };
  const WEB_ARGS = ['run', '-d', '--name', 'bsbt-web', '--restart', 'on-failure:3', '--hostname', 'bsbthost', '--user', '1000:1000', '--workdir', '/tmp', '--network', 'bsbt-net', '--network-alias', 'w1',
    '-p', '18443:443', '-p', '127.0.0.1:18080:80', '-v', '/anonvol', '-v', '/tmp/bsbt-bind:/bind:ro', '-v', 'bsbt-vol:/data', '--tmpfs', '/run:size=10m', '-e', 'A=1', '-e', 'B=a b $x "q" it\'s',
    '--label', 'my.label=x y', '--memory', '256m', '--cpus', '0.5', '--shm-size', '134217728', '--ulimit', 'nofile=1024:2048', '--dns', '1.1.1.1', '--add-host', 'h:10.0.0.9',
    '--log-driver', 'json-file', '--log-opt', 'max-size=1m', '--stop-signal', 'SIGINT', '--stop-timeout', '7', '-t', '-i', '--init', '--read-only', '--health-cmd', 'true', '--health-interval', '30s',
    '--cap-add', 'NET_ADMIN', '--cap-drop', 'MKNOD', '--security-opt', 'no-new-privileges', '--sysctl', 'net.ipv4.ip_unprivileged_port_start=0', '--entrypoint', 'sh', 'alpine:3.20', '-c', 'sleep 600'];

  it.skipIf(!hasSh)('the collector and the reader are the very same text in every script that rebuilds a container; the run writer too', () => {
    const block = (f: string, name: string) => new RegExp(`# >>> ${name}[\\s\\S]*# <<< ${name}`).exec(script(f))![0];
    for (const name of ['export collector', 'export reader']) {
      for (const f of ['export_run.sh', 'export_compose.sh', 'container_update.sh', 'backup_restore.sh']) expect(block(f, name), f).toBe(block('export_run.sh', name));
      expect(block('export_run.sh', name).length).toBeGreaterThan(1500);
    }
    for (const f of ['export_run.sh', 'container_update.sh', 'backup_restore.sh']) expect(block(f, 'export run writer'), f).toBe(block('export_run.sh', 'export run writer'));
    expect(block('export_run.sh', 'export run writer').length).toBeGreaterThan(1500);
  });

  it.skipIf(!hasSh)('export_run: a docker run -d command, one option per line with \\ continuations, what the image provides left out', () => {
    exportFake();
    expect(text('export_run.sh')).toBe(lines([
    "docker run -d \\",
    "  --name bsbt-web \\",
    "  --restart on-failure:3 \\",
    "  --hostname bsbthost \\",
    "  --user 1000:1000 \\",
    "  --workdir /tmp \\",
    "  --network bsbt-net \\",
    "  --network-alias w1 \\",
    "  -p 18443:443 \\",
    "  -p 127.0.0.1:18080:80 \\",
    "  -v /anonvol \\",
    "  -v /tmp/bsbt-bind:/bind:ro \\",
    "  -v bsbt-vol:/data \\",
    "  --tmpfs /run:size=10m \\",
    "  -e A=1 \\",
    "  -e 'B=a b $x \"q\" it'\\''s' \\",
    "  --label 'my.label=x y' \\",
    "  --memory 256m \\",
    "  --cpus 0.5 \\",
    "  --shm-size 134217728 \\",
    "  --ulimit nofile=1024:2048 \\",
    "  --dns 1.1.1.1 \\",
    "  --add-host h:10.0.0.9 \\",
    "  --log-driver json-file \\",
    "  --log-opt max-size=1m \\",
    "  --stop-signal SIGINT \\",
    "  --stop-timeout 7 \\",
    "  -t \\",
    "  -i \\",
    "  --init \\",
    "  --read-only \\",
    "  --health-cmd true \\",
    "  --health-interval 30s \\",
    "  --cap-add NET_ADMIN \\",
    "  --cap-drop MKNOD \\",
    "  --security-opt no-new-privileges \\",
    "  --sysctl net.ipv4.ip_unprivileged_port_start=0 \\",
    "  --entrypoint sh \\",
    "  alpine:3.20 \\",
    "  -c 'sleep 600'",
  ]));
  });

  it.skipIf(!hasSh)('export_run: the command, run by a shell, hands docker exactly the arguments of the container (quotes, $ and ` stay data)', () => {
    const evil = '$(touch pwned) `touch pwned2` "q" \'s\' \\ ;|&  tab\there';
    exportFake({ facts: FACTS.replace('ENV "A=1"', 'ENV ' + JSON.stringify('A=' + evil)) });
    const t = text('export_run.sh');
    fake('exit 0');
    fs.writeFileSync(log, '');
    const r = spawnSync('sh', ['-c', t], { encoding: 'utf8', cwd: bin, env: { ...process.env, PATH: `${bin}${path.delimiter}${process.env.PATH}`, LOG: log, BOSUN_IDENTITY_NO_AUTO: '1' } });
    expect(r.status).toBe(0);
    const args = [...WEB_ARGS]; args[args.indexOf('A=1')] = 'A=' + evil;
    expect(dockerCalls()).toEqual([args]);
    expect(fs.existsSync(path.join(bin, 'pwned'))).toBe(false);
    expect(fs.existsSync(path.join(bin, 'pwned2'))).toBe(false);
  });

  it.skipIf(!hasSh)('export_run: host network, privileged, no health check; export_run of a container on two networks with a static address lists the second one in a comment', () => {
    exportFake({ facts: lines([
    "ID \"ff27fc30748feb9bf165e2a60926c42264dfe2b75cdc0fe4595e5ae1609b9cc4\"",
    "NAME \"/bsbt-exp2\"",
    "IMAGE \"alpine:3.20\"",
    "IMGID sha256:d9e853e87e55526f6b2917df91a2115c36dd7c696a35be12163d44e6e2a4b6bc",
    "ENV \"X=$(touch /tmp/pwn) `id`\"",
    "ENV \"PATH=/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin\"",
    "CMDJ [\"sleep\",\"5\"]",
    "EPJ null",
    "CMD \"sleep\"",
    "CMD \"5\"",
    "LABEL \"a=b\"",
    "NETMODE \"host\"",
    "NETN \"host\"",
    "RP \"no\"",
    "RPN 0",
    "HOSTNAME \"ai-nuc\"",
    "USER \"\"",
    "WORKDIR \"/\"",
    "MEM 0",
    "NANO 0",
    "LOGT \"json-file\"",
    "STOPSIG null",
    "STOPTO <no value>",
    "TTY false",
    "OPEN false",
    "INIT <no value>",
    "RO false",
    "HEALTHJ {\"Test\":[\"NONE\"]}",
    "HKIND \"NONE\"",
    "HINT <no value>",
    "HTO <no value>",
    "HRET <no value>",
    "HSTART <no value>",
    "PRIV true",
    "PIDM \"host\"",
    "IPCM \"host\"",
    "SECOPT \"label=disable\"",
    "SHM 67108864",
    "OOM 0",
    "CGP \"\"",
    "RT \"runc\"",
    "CPUSET \"\"",
    "CPUSHARES 0",
    "PIDSLIM <no value>",
    "MEMRES 0",
    "UTS \"\"",
    "USERNS \"\"",
  ]) });
    expect(text('export_run.sh', 'bsbt-exp2')).toBe(lines([
    "docker run -d \\",
    "  --name bsbt-exp2 \\",
    "  --network host \\",
    "  -e 'X=$(touch /tmp/pwn) `id`' \\",
    "  --label a=b \\",
    "  --no-healthcheck \\",
    "  --privileged \\",
    "  --pid host \\",
    "  --ipc host \\",
    "  --security-opt label=disable \\",
    "  alpine:3.20 \\",
    "  sleep 5",
  ]));
    exportFake({ facts: lines([
    "ID \"970a37d907fde9e6192be0f9b11be1b92d7ed3cfba149734a271745928880d93\"",
    "NAME \"/bsbt-exp3\"",
    "IMAGE \"alpine:3.20\"",
    "IMGID sha256:d9e853e87e55526f6b2917df91a2115c36dd7c696a35be12163d44e6e2a4b6bc",
    "ENV \"PATH=/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin\"",
    "CMDJ [\"/bin/sh\"]",
    "EPJ null",
    "CMD \"/bin/sh\"",
    "NETMODE \"bsbt-net2\"",
    "NETN \"bsbt-net\"",
    "NETN \"bsbt-net2\"",
    "ALIAS \"bsbt-net2\" \"a1\"",
    "IP4 \"bsbt-net2\" \"10.253.77.5\"",
    "RP \"no\"",
    "RPN 0",
    "HOSTNAME \"970a37d907fd\"",
    "USER \"\"",
    "WORKDIR \"/\"",
    "MEM 0",
    "NANO 0",
    "LOGT \"local\"",
    "STOPSIG null",
    "STOPTO <no value>",
    "TTY false",
    "OPEN false",
    "INIT <no value>",
    "RO false",
    "HEALTHJ {\"Retries\":4,\"StartPeriod\":1000000000,\"Test\":[\"CMD-SHELL\",\"CMD-ignore\"],\"Timeout\":2000000000}",
    "HKIND \"CMD-SHELL\"",
    "HARG \"CMD-ignore\"",
    "HINT <no value>",
    "HTO 2000000000",
    "HRET 4",
    "HSTART 1000000000",
    "PRIV false",
    "PIDM \"\"",
    "IPCM \"private\"",
    "DEVICE \"/dev/null:/dev/nn:rw\"",
    "DCR \"c 1:3 rmw\"",
    "GRP \"5\"",
    "SHM 67108864",
    "OOM 100",
    "CGP \"\"",
    "RT \"runc\"",
    "CPUSET \"\"",
    "DNSS \"foo.local\"",
    "DNSO \"ndots:2\"",
    "CPUSHARES 512",
    "PIDSLIM 50",
    "MEMRES 67108864",
    "UTS \"host\"",
    "USERNS \"\"",
  ]) });
    expect(text('export_run.sh', 'bsbt-exp3')).toBe(lines([
    "docker run -d \\",
    "  --name bsbt-exp3 \\",
    "  --network bsbt-net2 \\",
    "  --network-alias a1 \\",
    "  --ip 10.253.77.5 \\",
    "  --memory-reservation 67108864 \\",
    "  --cpu-shares 512 \\",
    "  --pids-limit 50 \\",
    "  --oom-score-adj 100 \\",
    "  --group-add 5 \\",
    "  --dns-search foo.local \\",
    "  --dns-option ndots:2 \\",
    "  --log-driver local \\",
    "  --health-cmd CMD-ignore \\",
    "  --health-timeout 2s \\",
    "  --health-retries 4 \\",
    "  --health-start-period 1s \\",
    "  --uts host \\",
    "  --device /dev/null:/dev/nn:rw \\",
    "  --device-cgroup-rule 'c 1:3 rmw' \\",
    "  alpine:3.20",
    "# Also attached to the networks: bsbt-net (docker network connect <network> bsbt-exp3)",
  ]));
  });

  it.skipIf(!hasSh)('export_compose: one service, named volumes and networks declared external when they exist, $ doubled', () => {
    exportFake();
    expect(text('export_compose.sh')).toBe(lines([
    "services:",
    "  bsbt-web:",
    "    image: \"alpine:3.20\"",
    "    container_name: \"bsbt-web\"",
    "    restart: \"on-failure:3\"",
    "    hostname: \"bsbthost\"",
    "    user: \"1000:1000\"",
    "    working_dir: \"/tmp\"",
    "    entrypoint: [\"sh\"]",
    "    command: [\"-c\", \"sleep 600\"]",
    "    ports:",
    "      - \"18443:443\"",
    "      - \"127.0.0.1:18080:80\"",
    "    volumes:",
    "      - \"/anonvol\"",
    "      - \"/tmp/bsbt-bind:/bind:ro\"",
    "      - \"bsbt-vol:/data\"",
    "    tmpfs:",
    "      - \"/run:size=10m\"",
    "    environment:",
    "      - \"A=1\"",
    "      - \"B=a b $$x \\\"q\\\" it's\"",
    "    labels:",
    "      - \"my.label=x y\"",
    "    networks:",
    "      bsbt-net:",
    "        aliases:",
    "          - \"w1\"",
    "    mem_limit: \"256m\"",
    "    cpus: 0.5",
    "    shm_size: \"134217728b\"",
    "    ulimits:",
    "      nofile:",
    "        soft: 1024",
    "        hard: 2048",
    "    dns:",
    "      - \"1.1.1.1\"",
    "    extra_hosts:",
    "      - \"h:10.0.0.9\"",
    "    logging:",
    "      driver: \"json-file\"",
    "      options:",
    "        \"max-size\": \"1m\"",
    "    stop_signal: \"SIGINT\"",
    "    stop_grace_period: \"7s\"",
    "    tty: true",
    "    stdin_open: true",
    "    init: true",
    "    read_only: true",
    "    healthcheck:",
    "      test: [\"CMD-SHELL\", \"true\"]",
    "      interval: \"30s\"",
    "    cap_add:",
    "      - \"NET_ADMIN\"",
    "    cap_drop:",
    "      - \"MKNOD\"",
    "    security_opt:",
    "      - \"no-new-privileges\"",
    "    sysctls:",
    "      - \"net.ipv4.ip_unprivileged_port_start=0\"",
    "volumes:",
    "  bsbt-vol:",
    "    external: true",
    "networks:",
    "  bsbt-net:",
    "    external: true",
  ]));
    // a volume or network that does not exist on the host is declared plain
    exportFake({ vols: [], nets: ['bridge'] });
    const t = text('export_compose.sh');
    expect(t).toContain('volumes:\n  bsbt-vol: {}\n');
    expect(t).toContain('networks:\n  bsbt-net: {}\n');
    expect(t).not.toContain('external');
  });

  it.skipIf(!hasSh)('export_compose: host network, privileged, a second network with a static address, health check arguments, comment for what compose cannot carry', () => {
    exportFake({ facts: lines([
    "ID \"ff27fc30748feb9bf165e2a60926c42264dfe2b75cdc0fe4595e5ae1609b9cc4\"",
    "NAME \"/bsbt-exp2\"",
    "IMAGE \"alpine:3.20\"",
    "IMGID sha256:d9e853e87e55526f6b2917df91a2115c36dd7c696a35be12163d44e6e2a4b6bc",
    "ENV \"X=$(touch /tmp/pwn) `id`\"",
    "ENV \"PATH=/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin\"",
    "CMDJ [\"sleep\",\"5\"]",
    "EPJ null",
    "CMD \"sleep\"",
    "CMD \"5\"",
    "LABEL \"a=b\"",
    "NETMODE \"host\"",
    "NETN \"host\"",
    "RP \"no\"",
    "RPN 0",
    "HOSTNAME \"ai-nuc\"",
    "USER \"\"",
    "WORKDIR \"/\"",
    "MEM 0",
    "NANO 0",
    "LOGT \"json-file\"",
    "STOPSIG null",
    "STOPTO <no value>",
    "TTY false",
    "OPEN false",
    "INIT <no value>",
    "RO false",
    "HEALTHJ {\"Test\":[\"NONE\"]}",
    "HKIND \"NONE\"",
    "HINT <no value>",
    "HTO <no value>",
    "HRET <no value>",
    "HSTART <no value>",
    "PRIV true",
    "PIDM \"host\"",
    "IPCM \"host\"",
    "SECOPT \"label=disable\"",
    "SHM 67108864",
    "OOM 0",
    "CGP \"\"",
    "RT \"runc\"",
    "CPUSET \"\"",
    "CPUSHARES 0",
    "PIDSLIM <no value>",
    "MEMRES 0",
    "UTS \"\"",
    "USERNS \"\"",
  ]) });
    expect(text('export_compose.sh', 'bsbt-exp2')).toBe(lines([
    "services:",
    "  bsbt-exp2:",
    "    image: \"alpine:3.20\"",
    "    container_name: \"bsbt-exp2\"",
    "    command: [\"sleep\", \"5\"]",
    "    environment:",
    "      - \"X=$$(touch /tmp/pwn) `id`\"",
    "    labels:",
    "      - \"a=b\"",
    "    network_mode: \"host\"",
    "    healthcheck:",
    "      disable: true",
    "    privileged: true",
    "    pid: \"host\"",
    "    ipc: \"host\"",
    "    security_opt:",
    "      - \"label=disable\"",
  ]));
    exportFake({ facts: lines([
    "ID \"970a37d907fde9e6192be0f9b11be1b92d7ed3cfba149734a271745928880d93\"",
    "NAME \"/bsbt-exp3\"",
    "IMAGE \"alpine:3.20\"",
    "IMGID sha256:d9e853e87e55526f6b2917df91a2115c36dd7c696a35be12163d44e6e2a4b6bc",
    "ENV \"PATH=/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin\"",
    "CMDJ [\"/bin/sh\"]",
    "EPJ null",
    "CMD \"/bin/sh\"",
    "NETMODE \"bsbt-net2\"",
    "NETN \"bsbt-net\"",
    "NETN \"bsbt-net2\"",
    "ALIAS \"bsbt-net2\" \"a1\"",
    "IP4 \"bsbt-net2\" \"10.253.77.5\"",
    "RP \"no\"",
    "RPN 0",
    "HOSTNAME \"970a37d907fd\"",
    "USER \"\"",
    "WORKDIR \"/\"",
    "MEM 0",
    "NANO 0",
    "LOGT \"local\"",
    "STOPSIG null",
    "STOPTO <no value>",
    "TTY false",
    "OPEN false",
    "INIT <no value>",
    "RO false",
    "HEALTHJ {\"Retries\":4,\"StartPeriod\":1000000000,\"Test\":[\"CMD-SHELL\",\"CMD-ignore\"],\"Timeout\":2000000000}",
    "HKIND \"CMD-SHELL\"",
    "HARG \"CMD-ignore\"",
    "HINT <no value>",
    "HTO 2000000000",
    "HRET 4",
    "HSTART 1000000000",
    "PRIV false",
    "PIDM \"\"",
    "IPCM \"private\"",
    "DEVICE \"/dev/null:/dev/nn:rw\"",
    "DCR \"c 1:3 rmw\"",
    "GRP \"5\"",
    "SHM 67108864",
    "OOM 100",
    "CGP \"\"",
    "RT \"runc\"",
    "CPUSET \"\"",
    "DNSS \"foo.local\"",
    "DNSO \"ndots:2\"",
    "CPUSHARES 512",
    "PIDSLIM 50",
    "MEMRES 67108864",
    "UTS \"host\"",
    "USERNS \"\"",
  ]), nets: ['bridge', 'bsbt-net', 'bsbt-net2'] });
    expect(text('export_compose.sh', 'bsbt-exp3')).toBe(lines([
    "services:",
    "  bsbt-exp3:",
    "    image: \"alpine:3.20\"",
    "    container_name: \"bsbt-exp3\"",
    "    networks:",
    "      bsbt-net2:",
    "        aliases:",
    "          - \"a1\"",
    "        ipv4_address: \"10.253.77.5\"",
    "      bsbt-net: {}",
    "    mem_reservation: \"67108864b\"",
    "    cpu_shares: 512",
    "    pids_limit: 50",
    "    oom_score_adj: 100",
    "    group_add:",
    "      - \"5\"",
    "    dns_search:",
    "      - \"foo.local\"",
    "    dns_opt:",
    "      - \"ndots:2\"",
    "    logging:",
    "      driver: \"local\"",
    "    healthcheck:",
    "      test: [\"CMD-SHELL\", \"CMD-ignore\"]",
    "      timeout: \"2s\"",
    "      retries: 4",
    "      start_period: \"1s\"",
    "    uts: \"host\"",
    "    devices:",
    "      - \"/dev/null:/dev/nn:rw\"",
    "    device_cgroup_rules:",
    "      - \"c 1:3 rmw\"",
    "networks:",
    "  bsbt-net2:",
    "    external: true",
    "  bsbt-net:",
    "    external: true",
  ]));
    exportFake({ facts: FACTS.replace('NETMODE "bsbt-net"', 'NETMODE "bsbt-net"\nLABEL "com.docker.compose.project=shop"').replace('LABEL "my.label=x y"', 'LABEL "com.docker.compose.service=web"\nLABEL "my.label=x y"').replace('RP "on-failure"', 'LINK "/db:/web/db"\nRP "on-failure"') });
    const t = text('export_compose.sh');
    expect(t.split('\n')[0]).toBe('# Not exported: links (/db:/web/db); the compose labels com.docker.compose.*');
    expect(t.split('\n').slice(1).join('\n')).not.toContain('com.docker.compose');
  });

  it.skipIf(!hasSh)('a failing inspect, an odd name, a missing Docker: ERROR with exit 0, nothing else on stdout', () => {
    fake('case "$1 $2" in "inspect --type") exit 1 ;; esac');
    for (const f of ['export_run.sh', 'export_compose.sh']) {
      const r = run(f, { name: 'ghost' });
      expect([r.status, r.stdout]).toEqual([0, 'ERROR: container ghost not found or could not be inspected\n']);
      expect(run(f, { name: '$(x)' }).stdout).toMatch(/^ERROR: invalid container name/);
      noDocker();
      expect(run(f, { name: 'web' }).stdout).toMatch(/^ERROR: Docker is not available/);
      fake('case "$1 $2" in "inspect --type") exit 1 ;; esac');
    }
  });

  it.skipIf(!hasSh)('the temporary folder is removed, and the image defaults are applied only when the image is known', () => {
    const t = privateTmp();
    exportFake();
    run('export_run.sh', { name: 'bsbt-web' }, { TMPDIR: t.TMPDIR });
    run('export_compose.sh', { name: 'bsbt-web' }, { TMPDIR: t.TMPDIR });
    expect(fs.readdirSync(t.dir)).toEqual([]);
    // without the image's own data the environment of the image (PATH) is part of the container's
    exportFake({ ifacts: '' });
    expect(text('export_run.sh')).toContain('-e PATH=/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin');
  });
});

describe('convert (dataset)', () => {
  type Conv = { fill: Record<string, string | string[]>; errors: string[]; notes: string[] };
  const conv = (input: string, extraEnv: Record<string, string> = {}) => json('convert.sh', { input }, extraEnv) as Conv;
  const KEYS = ['name', 'image', 'cmd', 'entrypoint', 'env', 'port', 'volume', 'tmpfs', 'label', 'network', 'network_alias', 'restart', 'hostname', 'user', 'workdir', 'memory', 'cpus', 'shm_size', 'dns', 'add_host', 'log_driver', 'log_opt',
    'stop_signal', 'stop_timeout', 'tty', 'interactive', 'init', 'read_only', 'health_cmd', 'health_interval', 'health_timeout', 'health_retries', 'privileged', 'pid', 'ipc', 'cap_add', 'cap_drop', 'device', 'security_opt', 'sysctl', 'gpus'];
  /** What a person's dialog would send: the fill object as a settings blob. */
  const blob = (fill: Conv['fill']) => Object.entries(fill).flatMap(([k, v]) => (Array.isArray(v) ? v : [v]).map((x) => `${k}=${x}`)).join('\n');
  const created = (c: Conv) => { fake(`case "$1 $2" in create*) echo ${ID} ;; "inspect --format") echo /x ;; esac`); return out('container_create.sh', { settings: blob(c.fill), allow_risky: 'true' }); };

  it.skipIf(!hasSh)('the typical command', () => {
    const c = conv('docker run -d --name web -p 8080:80 -v /srv/a:/data:ro -e A=1 --restart unless-stopped nginx:alpine');
    expect(c).toEqual({ fill: { name: 'web', image: 'nginx:alpine', env: ['A=1'], port: ['8080:80'], volume: ['/srv/a:/data:ro'], restart: 'unless-stopped' }, errors: [], notes: [] });
    expect(created(c).error).toBeNull();
  });

  it.skipIf(!hasSh)('a multi-line command: continuations, quotes of both kinds, --flag=value, combined short flags, comments, the command arguments after the image', () => {
    const text = String.raw`sudo docker run -dit --rm --name=app \
  -p 127.0.0.1:8443:443/tcp -p 53:53/udp \
  -v "/srv/my data:/data" -v named:/n:ro \
  -e "GREETING=hello world" -e 'Q=it'"'"'s $HOME' -e P="a\$b \"q\"" \
  --memory 512m --cpus=1.5 \
  --health-cmd "curl -f http://localhost/ || exit 1" --health-interval 1m30s \
  --network mynet --network-alias a1 \
  --mount type=bind,source=/srv/x,target=/x,readonly --tmpfs /run:size=1m \
  myorg/img:1.2 --flag "x y" arg2 # trailing comment
`;
    const c = conv(text);
    expect(c.fill).toEqual({
      name: 'app', image: 'myorg/img:1.2', cmd: ['--flag', 'x y', 'arg2'], env: ['GREETING=hello world', 'Q=it\'s $HOME', 'P=a$b "q"'], port: ['127.0.0.1:8443:443/tcp', '53:53/udp'],
      volume: ['/srv/my data:/data', 'named:/n:ro', '/srv/x:/x:ro'], tmpfs: ['/run:size=1m'], network: 'mynet', network_alias: ['a1'], memory: '512m', cpus: '1.5', tty: 'true', interactive: 'true',
      health_cmd: 'curl -f http://localhost/ || exit 1', health_interval: '90s',
    });
    expect(c.errors).toEqual([]);
    expect(c.notes).toEqual(['--rm was ignored: the container is created normally and is not removed when it stops']);
    expect(created(c).error).toBeNull();
    const cr = conv('docker create ^\r\n  --name=w ^\r\n  -p8080:80 -hhost -ual nginx');   // cmd.exe continuations and CRLF
    expect(cr.fill).toEqual({ name: 'w', image: 'nginx', port: ['8080:80'], hostname: 'host', user: 'al' });
  });

  it.skipIf(!hasSh)('every option of the table converts to its key, and nothing but the keys of the table ever shows up', () => {
    const c = conv([
      'docker run -d --name n --hostname h -u 1:2 -w /w -m 1g --cpus 2 --shm-size 2g --dns 1.1.1.1 --dns 8.8.8.8 --add-host a:1.2.3.4 --add-host b=5.6.7.8 --log-driver json-file --log-opt max-size=1m --log-opt max-file=3',
      "--stop-signal SIGINT --stop-timeout 20 -t -i --init --read-only --privileged --health-cmd 'true' --health-interval 30s --health-timeout 5s --health-retries 3 --pid host --ipc host --cap-add NET_ADMIN --cap-drop ALL",
      "--device /dev/null:/dev/x --security-opt seccomp=unconfined --sysctl net.ipv4.ip_forward=1 --tmpfs /t --gpus all -l a.b=c -l bare --restart on-failure:3 --network-alias x --network host --entrypoint /bin/sh -e K=v=w -p 80 -p 127.0.0.1::81 -p '[::1]:82:83/udp' img a b",
    ].join(' \\\n  '));
    expect(c.errors).toEqual([]);
    expect(Object.keys(c.fill).every((k) => KEYS.includes(k))).toBe(true);
    expect(c.fill).toEqual({
      name: 'n', image: 'img', cmd: ['a', 'b'], entrypoint: ['/bin/sh'], env: ['K=v=w'], port: ['80', '127.0.0.1::81', '[::1]:82:83/udp'], tmpfs: ['/t'], label: ['a.b=c', 'bare='], network: 'host', network_alias: ['x'], restart: 'on-failure:3',
      hostname: 'h', user: '1:2', workdir: '/w', memory: '1g', cpus: '2', shm_size: '2g', dns: ['1.1.1.1', '8.8.8.8'], add_host: ['a:1.2.3.4', 'b:5.6.7.8'], log_driver: 'json-file', log_opt: ['max-size=1m', 'max-file=3'], stop_signal: 'SIGINT', stop_timeout: '20',
      tty: 'true', interactive: 'true', init: 'true', read_only: 'true', health_cmd: 'true', health_interval: '30s', health_timeout: '5s', health_retries: '3', privileged: 'true', pid: 'host', ipc: 'host', cap_add: ['NET_ADMIN'], cap_drop: ['ALL'],
      device: ['/dev/null:/dev/x'], security_opt: ['seccomp=unconfined'], sysctl: ['net.ipv4.ip_forward=1'], gpus: 'all',
    });
    expect(created(c).error).toBeNull();
    // booleans can be written =false, a plain memory number is bytes (the editor reads a plain number as MB)
    expect(conv('docker run --init=false -m 536870912 --tty=true img').fill).toEqual({ image: 'img', init: 'false', memory: '536870912b', tty: 'true' });
    // a plain shared memory number is bytes too (2 GB must not be read as 2 MB)
    expect(conv('docker run --shm-size 2097152000 img').fill).toEqual({ image: 'img', shm_size: '2097152000b' });
  });

  it.skipIf(!hasSh)('every flag it cannot convert is named in errors, with its value and the reason', () => {
    const c = conv('docker run -d --name web --cpu-shares 512 --weird thing --ulimit nofile=1:2 -P --env-file .env -e KEY -v /data -v ./rel:/r --label-file l --no-healthcheck --platform linux/arm64 --network container:x --restart sometimes -p abc --stop-timeout x --mount type=volume,target=/v nginx');
    expect(c.fill).toEqual({ name: 'web', image: 'nginx' });
    expect(c.errors).toEqual([
      'Not converted: --cpu-shares 512 (not supported by the editor)',
      'Not converted: --weird thing (unknown flag, not supported by the editor)',
      'Not converted: --ulimit nofile=1:2 (not supported by the editor)',
      'Not converted: -P (random published ports are not supported: use -p)',
      'Not converted: --env-file .env (the file is not available here: put the variables in -e options)',
      'Not converted: -e KEY (takes the value from the environment of the person who runs docker: write KEY=value)',
      'Not converted: -v /data (anonymous volumes are not supported: give the volume a name (name:/path))',
      'Not converted: -v ./rel:/r (a relative host path is not supported: use an absolute path or a volume name)',
      'Not converted: --label-file l (the file is not available here: put the labels in -l options)',
      'Not converted: --no-healthcheck (disabling a health check is not supported by the editor)',
      'Not converted: --platform linux/arm64 (choosing a platform is not supported by the editor)',
      'Not converted: --network container:x (sharing the network of another container is not supported)',
      'Not converted: --restart sometimes (use no, always, unless-stopped, on-failure or on-failure:N)',
      'Not converted: -p abc (not a valid port mapping)',
      'Not converted: --stop-timeout x (use a number of seconds)',
      'Not converted: --mount type=volume,target=/v (anonymous volumes are not supported: give the volume a name)',
    ]);
    // a flag that is unknown but is the last thing before the image does not swallow the image
    expect(conv('docker run --odd nginx').fill).toEqual({ image: 'nginx' });
    expect(conv('docker run --odd nginx').errors).toEqual(['Not converted: --odd (unknown flag, not supported by the editor)']);
    // mounts
    const m = conv('docker run --mount type=bind,source=/srv/x,target=/x,readonly --mount type=tmpfs,target=/t,tmpfs-size=10m --mount type=volume,src=v1,dst=/v --mount type=bind,source=/a,target=/b,bind-propagation=rshared nginx');
    expect(m.fill).toEqual({ image: 'nginx', volume: ['/srv/x:/x:ro', 'v1:/v'], tmpfs: ['/t:size=10m'] });
    expect(m.errors).toEqual(['Not converted: --mount type=bind,source=/a,target=/b,bind-propagation=rshared (the mount option bind-propagation is not supported)']);
  });

  it.skipIf(!hasSh)('$(...) and backticks are refused with an error that names them, and nothing is ever run; $VAR stays text with a note', () => {
    for (const [text, name] of [['docker run -e A=$(touch pwned) nginx', '$(...)'], ['docker run -e A="`touch pwned`" nginx', 'backticks'], ['docker run nginx $(touch pwned)', '$(...)'], ['docker run -e "A=$(touch pwned)" nginx', '$(...)']] as const) {
      const c = conv(text);
      expect(c.fill).toEqual({});
      expect(c.errors).toHaveLength(1);
      expect(c.errors[0]).toContain(name);
      expect(c.errors[0]).toMatch(/^Refused:/);
    }
    // inside single quotes it is plain text
    expect(conv('docker run -e \'A=$(not run) `no`\' nginx').fill).toEqual({ image: 'nginx', env: ['A=$(not run) `no`'] });
    expect(fs.existsSync(path.join(bin, 'pwned'))).toBe(false);
    const v = conv('docker run -e A=$HOME/x -e "B=${PORT}" -v $PWD/data:/d --name web nginx');
    expect(v.fill).toEqual({ name: 'web', image: 'nginx', env: ['A=$HOME/x', 'B=${PORT}'], volume: ['$PWD/data:/d'] });
    expect(v.errors).toEqual([]);
    expect(v.notes).toEqual(['Variables such as $VAR are kept as text: Docker does not expand them here, so replace them with their values']);
    // single-quoted and escaped dollars are not variables
    expect(conv('docker run -e \'A=$HOME\' -e B=\\$HOME nginx').notes).toEqual([]);
  });

  it.skipIf(!hasSh)('shell operators end the command (named in errors), a second command is not converted, and text that is no docker command says so', () => {
    const a = conv('docker run -e A=1 nginx; rm -rf /');
    expect(a.fill).toEqual({ image: 'nginx', env: ['A=1'] });
    expect(a.errors).toEqual(['Not converted: ; rm -rf / (shell operators such as ; | & < > are not supported; the rest of the line was left out)']);
    expect(conv('docker run nginx | tee out').errors[0]).toMatch(/^Not converted: \| tee out/);
    expect(conv('docker run nginx && docker run other').errors[0]).toMatch(/^Not converted: && docker run other/);
    const b = conv('docker run nginx\ndocker run other');
    expect(b.fill).toEqual({ image: 'nginx' });
    expect(b.errors).toEqual(['Not converted: docker run other (only the first command was converted)']);
    expect(conv('ls -la').errors).toEqual(['This is not a docker run command (it should start with docker run).']);
    expect(conv('docker ps').errors).toEqual(['This is not a docker run command (it should start with docker run or docker create).']);
    expect(conv('docker run --name x').errors).toEqual(['No image was found in the command.']);
    expect(conv('docker run "unterminated nginx').errors).toEqual(['The command has an unterminated quote.']);
    expect(conv('   \n ').errors).toEqual(['Paste a docker run command or a compose file.']);
    expect(conv('# only a comment\n').errors).toEqual(['Paste a docker run command or a compose file.']);
    expect(conv('docker container run --rm -- nginx -x').fill).toEqual({ image: 'nginx', cmd: ['-x'] });
    expect(conv('docker run --name c \\\n  nginx # d').fill).toEqual({ name: 'c', image: 'nginx' });
    // a comment ends at its line: the command ends there too (as in a shell)
    expect(conv('docker run # c\n  --name c\n  nginx').errors).toEqual(['No image was found in the command.']);
  });

  it.skipIf(!hasSh)('limit of 2000 lines', () => {
    // blank lines keep the parameter short (the shell of Windows cuts a command line at 8 KB)
    expect(conv('docker run nginx' + '\n'.repeat(2001)).errors).toEqual(['The text has too many lines (at most 2000).']);
    expect(conv('docker run nginx' + '\n'.repeat(1990)).errors).toEqual([]);
  });

  // (a 64 KB parameter does not fit the command line of Windows, so the character limit is only exercised on Linux)
  it.skipIf(!hasSh || process.platform === 'win32')('limit of 65536 characters', () => {
    expect(conv('docker run -e A=' + 'x'.repeat(65536) + ' nginx').errors).toEqual(['The text is too long (at most 65536 characters).']);
    expect(conv('docker run -e A=' + 'x'.repeat(60000) + ' nginx').fill.env).toHaveLength(1);
  });

  describe('a compose file', () => {
    const YAML = lines(['# two services; web is first in the file, db first in the alphabet', 'services:', '  web:', '    image: nginx:alpine', '    container_name: webby', '    build: .', '    depends_on: [db]', '    ulimits:', '      nofile: 1024', '  db:', '    image: postgres:16', '']);
    /** The fake prints `docker compose config` as compose does; @PD@ stands for the project folder the script chose. */
    const composeFake = (cfg: string, extra = '') => {
      fs.writeFileSync(path.join(bin, 'cfg.json'), cfg);
      fake(`case "$1 $2" in "compose version") echo v5; exit 0 ;; esac
case "$*" in *' config '*)
  pd=''; p=0; for a in "$@"; do if [ $p = 1 ]; then pd=$a; p=0; fi; [ "$a" = --project-directory ] && p=1; done
  ${extra}
  sed "s#@PD@#$pd#g" "${sp(path.join(bin, 'cfg.json'))}" ;;
esac
exit 0`);
    };
    const CFG_S2 = lines([
    "{",
    "  \"name\": \"bosun-convert\",",
    "  \"networks\": {",
    "    \"default\": {",
    "      \"name\": \"bosun-convert_default\"",
    "    },",
    "    \"front\": {",
    "      \"external\": true,",
    "      \"name\": \"bsbt-net\"",
    "    }",
    "  },",
    "  \"services\": {",
    "    \"db\": {",
    "      \"image\": \"postgres:16\",",
    "      \"networks\": {",
    "        \"default\": null",
    "      }",
    "    },",
    "    \"web\": {",
    "      \"build\": {",
    "        \"context\": \"@PD@\",",
    "        \"dockerfile\": \"Dockerfile\"",
    "      },",
    "      \"command\": \"sleep 5 \\\"a b\\\"\",",
    "      \"container_name\": \"webby\",",
    "      \"cpus\": 0.5,",
    "      \"depends_on\": {",
    "        \"db\": {",
    "          \"condition\": \"service_started\",",
    "          \"required\": true",
    "        }",
    "      },",
    "      \"devices\": [",
    "        {",
    "          \"permissions\": \"rwm\",",
    "          \"source\": \"/dev/null\",",
    "          \"target\": \"/dev/x\"",
    "        }",
    "      ],",
    "      \"dns\": [",
    "        \"1.1.1.1\"",
    "      ],",
    "      \"entrypoint\": [",
    "        \"/bin/sh\",",
    "        \"-c\"",
    "      ],",
    "      \"environment\": {",
    "        \"A\": \"1\",",
    "        \"B\": \"${UNSET_VAR}\",",
    "        \"C\": null,",
    "        \"D\": 2",
    "      },",
    "      \"extra_hosts\": [",
    "        \"h:10.0.0.1\"",
    "      ],",
    "      \"healthcheck\": {",
    "        \"interval\": \"1m30s\",",
    "        \"test\": \"curl -f http://localhost\"",
    "      },",
    "      \"image\": \"nginx:alpine\",",
    "      \"labels\": [",
    "        \"a=b\",",
    "        \"c\"",
    "      ],",
    "      \"mem_limit\": \"512m\",",
    "      \"networks\": {",
    "        \"front\": null",
    "      },",
    "      \"ports\": [",
    "        {",
    "          \"mode\": \"ingress\",",
    "          \"protocol\": \"tcp\",",
    "          \"published\": \"8080\",",
    "          \"target\": 80",
    "        },",
    "        {",
    "          \"host_ip\": \"127.0.0.1\",",
    "          \"mode\": \"ingress\",",
    "          \"protocol\": \"tcp\",",
    "          \"published\": \"8443\",",
    "          \"target\": 443",
    "        },",
    "        {",
    "          \"mode\": \"ingress\",",
    "          \"protocol\": \"udp\",",
    "          \"published\": 5353,",
    "          \"target\": 53",
    "        }",
    "      ],",
    "      \"restart\": \"unless-stopped\",",
    "      \"shm_size\": \"1g\",",
    "      \"stop_grace_period\": \"1m10s\",",
    "      \"sysctls\": {",
    "        \"net.core.somaxconn\": 1024",
    "      },",
    "      \"tmpfs\": \"/run\",",
    "      \"ulimits\": {",
    "        \"nofile\": 1024",
    "      },",
    "      \"user\": \"1000\",",
    "      \"volumes\": [",
    "        {",
    "          \"bind\": {",
    "            \"create_host_path\": true",
    "          },",
    "          \"read_only\": true,",
    "          \"source\": \"@PD@/data\",",
    "          \"target\": \"/data\",",
    "          \"type\": \"bind\"",
    "        },",
    "        {",
    "          \"source\": \"named\",",
    "          \"target\": \"/n\",",
    "          \"type\": \"volume\",",
    "          \"volume\": {}",
    "        },",
    "        {",
    "          \"bind\": {",
    "            \"create_host_path\": true",
    "          },",
    "          \"source\": \"/abs\",",
    "          \"target\": \"/a\",",
    "          \"type\": \"bind\"",
    "        },",
    "        {",
    "          \"target\": \"/t\",",
    "          \"type\": \"tmpfs\"",
    "        }",
    "      ]",
    "    }",
    "  },",
    "  \"volumes\": {",
    "    \"named\": {",
    "      \"name\": \"bosun-convert_named\"",
    "    }",
    "  }",
    "}",
  ]);
    const CFG_K1 = lines([
    "{",
    "  \"name\": \"bosun-convert\",",
    "  \"networks\": {",
    "    \"backend\": {",
    "      \"name\": \"bosun-convert_backend\"",
    "    }",
    "  },",
    "  \"services\": {",
    "    \"app\": {",
    "      \"build\": {",
    "        \"context\": \"@PD@\",",
    "        \"dockerfile\": \"Dockerfile\"",
    "      },",
    "      \"environment\": [",
    "        \"NODE_ENV=production\",",
    "        \"TOKEN=pa$$word\"",
    "      ],",
    "      \"networks\": {",
    "        \"backend\": null",
    "      },",
    "      \"ports\": [",
    "        {",
    "          \"mode\": \"ingress\",",
    "          \"protocol\": \"tcp\",",
    "          \"published\": \"3000\",",
    "          \"target\": 3000",
    "        }",
    "      ]",
    "    }",
    "  }",
    "}",
  ]);
    const CFG_K2 = lines([
    "{",
    "  \"name\": \"bosun-convert\",",
    "  \"networks\": {",
    "    \"default\": {",
    "      \"name\": \"bosun-convert_default\"",
    "    },",
    "    \"shared\": {",
    "      \"external\": true,",
    "      \"name\": \"bsbt-net\"",
    "    }",
    "  },",
    "  \"services\": {",
    "    \"cache\": {",
    "      \"image\": \"redis:7\",",
    "      \"networks\": {",
    "        \"default\": null",
    "      }",
    "    },",
    "    \"web\": {",
    "      \"deploy\": {",
    "        \"replicas\": 2,",
    "        \"resources\": {",
    "          \"limits\": {",
    "            \"cpus\": \"0.5\",",
    "            \"memory\": \"256M\"",
    "          },",
    "          \"reservations\": {",
    "            \"devices\": [",
    "              {",
    "                \"capabilities\": [",
    "                  \"gpu\"",
    "                ],",
    "                \"count\": 2,",
    "                \"driver\": \"nvidia\"",
    "              }",
    "            ]",
    "          }",
    "        }",
    "      },",
    "      \"expose\": [",
    "        \"9000\"",
    "      ],",
    "      \"healthcheck\": {",
    "        \"interval\": \"10s\",",
    "        \"retries\": 3,",
    "        \"start_period\": \"5s\",",
    "        \"test\": [",
    "          \"CMD\",",
    "          \"wget\",",
    "          \"-q\",",
    "          \"--spider\",",
    "          \"http://localhost/\"",
    "        ],",
    "        \"timeout\": \"2s\"",
    "      },",
    "      \"image\": \"nginx:1.27\",",
    "      \"networks\": {",
    "        \"shared\": null",
    "      },",
    "      \"platform\": \"linux/amd64\",",
    "      \"ports\": [",
    "        {",
    "          \"mode\": \"ingress\",",
    "          \"protocol\": \"tcp\",",
    "          \"published\": \"8080\",",
    "          \"target\": 80",
    "        }",
    "      ],",
    "      \"pull_policy\": \"always\",",
    "      \"volumes\": [",
    "        {",
    "          \"read_only\": true,",
    "          \"source\": \"data\",",
    "          \"target\": \"/usr/share/nginx/html\",",
    "          \"type\": \"volume\",",
    "          \"volume\": {}",
    "        },",
    "        {",
    "          \"bind\": {",
    "            \"create_host_path\": true",
    "          },",
    "          \"source\": \"@PD@/conf\",",
    "          \"target\": \"/etc/nginx/conf.d\",",
    "          \"type\": \"bind\"",
    "        },",
    "        {",
    "          \"bind\": {",
    "            \"create_host_path\": true",
    "          },",
    "          \"source\": \"/var/run/docker.sock\",",
    "          \"target\": \"/var/run/docker.sock\",",
    "          \"type\": \"bind\"",
    "        }",
    "      ]",
    "    }",
    "  },",
    "  \"volumes\": {",
    "    \"data\": {",
    "      \"external\": true,",
    "      \"name\": \"data\"",
    "    }",
    "  }",
    "}",
  ]);

    it.skipIf(!hasSh)('is resolved by docker compose config (without expanding variables, in a folder that is removed), and the first service in the file is converted', () => {
      const t = privateTmp();
      composeFake(CFG_S2);
      const input = lines(['services:', '  web:', '    image: nginx:alpine', '    container_name: webby', '  db:', '    image: postgres:16']);
      const c = conv(input, { TMPDIR: t.TMPDIR });
      expect(c.fill.name).toBe('webby');
      expect(c.fill.image).toBe('nginx:alpine');
      const call = dockerCalls().find((x) => x[0] === 'compose' && x.includes('config'))!;
      expect(call).toEqual(expect.arrayContaining(['-p', 'bosun-convert', '--no-interpolate', '--format', 'json']));
      expect(call.join(' ')).not.toMatch(/\$|\.\.|;/);
      expect(c.notes).toContain('The compose file has more than one service; only web was converted (not converted: db)');
      expect(fs.readdirSync(t.dir)).toEqual([]);
    });

    it.skipIf(!hasSh)('maps the fields of the service to the keys, and names what cannot be converted (build, depends_on, ulimits, relative paths, other networks...)', () => {
      composeFake(CFG_S2);
      const c = conv(lines(['services:', '  web:', '    image: nginx:alpine', '  db:', '    image: x']));
      expect(c.fill).toEqual({
        name: 'webby', image: 'nginx:alpine', cmd: ['sleep', '5', 'a b'], entrypoint: ['/bin/sh', '-c'], env: ['A=1', 'B=${UNSET_VAR}', 'D=2'], port: ['8080:80', '127.0.0.1:8443:443', '5353:53/udp'],
        volume: ['named:/n', '/abs:/a'], tmpfs: ['/t', '/run'], label: ['a=b', 'c='], network: 'bsbt-net', restart: 'unless-stopped', user: '1000', memory: '512m', cpus: '0.5', shm_size: '1g', dns: ['1.1.1.1'], add_host: ['h:10.0.0.1'],
        stop_timeout: '70', health_cmd: 'curl -f http://localhost', health_interval: '90s', device: ['/dev/null:/dev/x:rwm'], sysctl: ['net.core.somaxconn=1024'],
      });
      expect(c.errors).toEqual([
        'Not converted: build (building the image from a Dockerfile is not supported; the image nginx:alpine is used as it is)',
        'Not converted: environment C (it takes its value from the environment of the host running docker compose; write KEY=value)',
        'Not converted: volumes ./data:/data (a relative host path is not supported: use an absolute path)',
        'Not converted: depends_on (the start order of services is not supported: deploy it as a stack instead)',
        'Not converted: ulimits (not in the list of settings the editor can set)',
      ]);
      expect(c.notes).toEqual(['The compose file has more than one service; only web was converted (not converted: db)', 'Compose variables such as ${VAR} are not expanded: they are kept as text, so replace them with their values']);
      expect(Object.keys(c.fill).every((k) => KEYS.includes(k))).toBe(true);
    });

    it.skipIf(!hasSh)('a file with build: and no image, an undefined network, deploy limits and GPUs, an external volume and network', () => {
      composeFake(CFG_K1);
      const a = conv(lines(['services:', '  app:', '    build: .']));
      expect(a.fill).toEqual({ name: 'app', env: ['NODE_ENV=production', 'TOKEN=pa$word'], port: ['3000:3000'] });
      expect(a.errors).toEqual([
        'Not converted: build (this service builds its image from a Dockerfile, which the editor cannot do; give the service an image instead)',
        'Not converted: networks backend (the network is defined in the compose file and does not exist yet: create it, mark it external, or use a stack)',
      ]);
      composeFake(CFG_K2);
      const b = conv(lines(['services:', '  web:', '    image: x', '  cache:', '    image: redis:7']));
      expect(b.fill).toEqual({
        name: 'web', image: 'nginx:1.27', port: ['8080:80'], volume: ['data:/usr/share/nginx/html:ro', '/var/run/docker.sock:/var/run/docker.sock'], network: 'bsbt-net', memory: '256M', cpus: '0.5',
        health_cmd: 'wget -q --spider http://localhost/', health_interval: '10s', health_timeout: '2s', health_retries: '3', gpus: '2',
      });
      expect(b.errors).toEqual([
        'Not converted: volumes ./conf:/etc/nginx/conf.d (a relative host path is not supported: use an absolute path)',
        'Not converted: healthcheck start_period 5s (the health check start period is not supported by the editor)',
        'Not converted: deploy replicas (only resource limits and GPU reservations are converted)',
        'Not converted: platform (not supported by the editor)',
      ]);
      expect(b.notes).toEqual(expect.arrayContaining(['expose was ignored: it only documents ports, nothing is published', 'pull_policy was ignored: a missing image is pulled, an existing one is used as it is']));
      expect(created(b).error).toBeNull();
    });

    it.skipIf(!hasSh)('refuses env_file, include and extends without running compose; reports the message of compose when it cannot read the file; needs compose', () => {
      composeFake(CFG_S2);
      for (const key of ['env_file: .env', 'include: [other.yaml]', 'extends: {file: x.yaml, service: a}']) {
        fs.writeFileSync(log, '');
        const c = conv(lines(['services:', '  a:', '    image: x', `    ${key}`]));
        expect(c.fill).toEqual({});
        expect(c.errors[0]).toMatch(/^Not converted: (env_file|include|extends)/);
        expect(dockerCalls().some((x) => x[0] === 'compose' && x.includes('config'))).toBe(false);
      }
      fake(`case "$1 $2" in "compose version") exit 0 ;; esac
echo "yaml: line 3: did not find expected key" >&2; exit 1`);
      expect(conv(lines(['services:', '  a:', ' image: [x'])).errors).toEqual(['Docker Compose could not read the file: yaml: line 3: did not find expected key ']);
      fake('case "$1 $2" in "compose version") exit 1 ;; esac');
      expect(conv(lines(['services:', '  a:', '    image: x'])).errors[0]).toMatch(/is not installed on this host/);
      noDocker();
      expect(conv(lines(['services:', '  a:', '    image: x'])).errors[0]).toMatch(/Docker is not available/);
      composeFake('{"services": {}}');
      expect(conv(lines(['services:', '  a:', '    image: x'])).errors).toEqual(['The compose file has no services.']);
    });
  });
});

describe('exposed_ports (dataset)', () => {
  /** An image with the given exposed ports (the template output: one `80/tcp` per line); `ssPorts` are listening on the host. */
  const portsFake = (o: { exposed?: string[]; missing?: boolean; pullFails?: boolean; published?: string[]; listening?: [number, number] } = {}) => {
    const flag = path.join(bin, 'pulled');
    fs.rmSync(flag, { force: true });
    fake(`case "$1 $2" in
  "image inspect") case "$*" in *'{{.Id}}'*) ${o.missing ? `[ -f "${sp(flag)}" ] || exit 1` : ':'} ;; *) printf '%s\\n' ${(o.exposed ?? ['80/tcp']).map((p) => `'${p}'`).join(' ')} ;; esac ;;
  "pull "*) ${o.pullFails ? 'echo "Error response from daemon: pull access denied for img, repository does not exist" >&2; exit 1' : `touch "${sp(flag)}"`} ;;
  "ps -aq") echo ${'1'.repeat(64)} ;;
  "inspect --type") printf '%s\\n' ${(o.published ?? []).map((p) => `'${p}'`).join(' ')} ;;
esac
exit 0`);
    fakeCmd('ss', `${o.listening ? `echo 'Netid State Recv-Q Send-Q Local Address:Port Peer Address:Port'; seq ${o.listening[0]} ${o.listening[1]} | awk '{ printf "tcp LISTEN 0 4096 0.0.0.0:%s 0.0.0.0:*\\n", $1 }'` : ':'}`);
  };
  const ports = (ref = 'nginx:alpine') => json('exposed_ports.sh', { ref }) as { fill: { port: string[] }; errors: string[]; notes: string[] };

  it.skipIf(!hasSh)('maps each exposed port to a random free host port in 49152-65535, in numeric order, none twice', () => {
    portsFake({ exposed: ['443/tcp', '80/tcp', '53/udp', '8080/tcp'] });
    const r = ports();
    expect(r.errors).toEqual([]);
    expect(r.notes).toEqual(['The image exposes 53/udp, 80/tcp, 443/tcp, 8080/tcp']);
    expect(r.fill.port).toHaveLength(4);
    const hosts = r.fill.port.map((p) => Number(p.split(':')[0]));
    expect(r.fill.port.map((p) => p.split(':')[1])).toEqual(['53/udp', '80/tcp', '443/tcp', '8080/tcp']);
    for (const h of hosts) { expect(h).toBeGreaterThanOrEqual(49152); expect(h).toBeLessThanOrEqual(65535); }
    expect(new Set(hosts).size).toBe(4);
    // random: several answers are not all the same
    const seen = new Set<string>(); for (let i = 0; i < 4; i++) seen.add(ports().fill.port[0]);
    expect(seen.size).toBeGreaterThan(1);
  });

  it.skipIf(!hasSh)('seeds from the full 32-bit range: different high seeds (2^31 and up) give different ports (mawk clamps such seeds to one value)', () => {
    portsFake({ exposed: ['80/tcp'] });
    const first = (seed: number) => {
      fakeCmd('od', `echo "  ${seed}"`);                      // the script reads its seed from od -An -N4 -tu4 /dev/urandom
      return ports().fill.port[0];
    };
    const highs = [3000000000, 3500000000, 4000000000, 4294967295 - 7];
    const answers = highs.map(first);
    expect(new Set(answers).size).toBe(highs.length);        // before the fix every one of these gave the same port under mawk
    expect(first(3000000000)).toBe(answers[0]);              // and one seed is repeatable
    for (const a of answers) { const h = Number(a.split(':')[0]); expect(h).toBeGreaterThanOrEqual(49152); expect(h).toBeLessThanOrEqual(65535); }
  });

  it.skipIf(!hasSh)('avoids ports that are listening on the host and ports that containers publish', () => {
    const published = ['65152', '65153', '65154', '65155', '65156', '65157', '65158', '65159', '65160', '65161'];
    portsFake({ exposed: ['1/tcp', '2/tcp', '3/tcp', '4/tcp', '5/tcp'], listening: [49152, 65151], published });   // 49152..65151 listen, 65152..65161 are published
    const r = ports();
    const hosts = r.fill.port.map((p) => Number(p.split(':')[0]));
    expect(hosts).toHaveLength(5);
    for (const h of hosts) { expect(h).toBeGreaterThanOrEqual(65162); expect(h).toBeLessThanOrEqual(65535); }
    expect(new Set(hosts).size).toBe(5);
    expect(dockerCalls().some((c) => c[0] === 'inspect' && c.includes(`--type`))).toBe(true);
  });

  it.skipIf(!hasSh)('no exposed ports: an empty list and a note; a missing image is pulled first; a failed pull is an error in the answer', () => {
    portsFake({ exposed: [] });
    const none = ports('alpine:3.20');
    expect(none.fill.port).toEqual([]);
    expect(none.notes).toEqual(['The image alpine:3.20 does not expose any ports (no EXPOSE).']);
    portsFake({ missing: true });
    const r = ports('nginx:alpine');
    expect(r.fill.port).toHaveLength(1);
    expect(dockerCalls().map((c) => c.slice(0, 2).join(' '))).toContain('pull nginx:alpine');
    portsFake({ missing: true, pullFails: true });
    const bad = ports('nope:1');
    expect(bad.fill.port).toEqual([]);
    expect(bad.errors).toEqual(['The image nope:1 is not on this host and could not be pulled: Error response from daemon: pull access denied for img, repository does not exist']);
    // an odd reference never reaches docker; without ss or netstat the note says that the host could not be checked
    fs.writeFileSync(log, '');
    expect(run('exposed_ports.sh', { ref: 'a b' }).stdout).toBe('ERROR: invalid image reference\n');
    expect(run('exposed_ports.sh', { ref: '-x' }).stdout).toBe('ERROR: invalid image reference\n');
    expect(dockerCalls()).toEqual([]);
    noDocker();
    expect(run('exposed_ports.sh', { ref: 'nginx' }).stdout).toBe('ERROR: Docker is not available to this account\n');
  });
});

describe('git datasets: git_branches, git_files, git_services', () => {
  const TOKEN = 'ghp_SECRET0123456789abcdef';
  /** A fake git: ls-remote prints `lsremote`, clone creates the files of `repoFiles` in the destination, ls-tree prints `tree`; every call logs the environment lines that matter. */
  const gitFake = (o: { lsremote?: string; tree?: string; repoFiles?: Record<string, string>; fails?: string } = {}) => {
    fs.writeFileSync(path.join(bin, 'lsremote.txt'), o.lsremote ?? '');
    fs.writeFileSync(path.join(bin, 'tree.txt'), o.tree ?? '');
    const make = Object.entries(o.repoFiles ?? {}).map(([f, c]) => `mkdir -p "$last/$(dirname ${f})"; printf '%s' '${c.replace(/'/g, `'\\''`)}' > "$last/${f}"`).join('\n');
    fakeCmd('git', `
{ echo "ENV GIT_CONFIG_COUNT=$GIT_CONFIG_COUNT"; echo "ENV GIT_CONFIG_VALUE_0=$GIT_CONFIG_VALUE_0"; echo "ENV GIT_CONFIG_KEY_1=$GIT_CONFIG_KEY_1"; echo "ENV GIT_ALLOW_PROTOCOL=$GIT_ALLOW_PROTOCOL"; echo "ENV GIT_TERMINAL_PROMPT=$GIT_TERMINAL_PROMPT"; echo "ENV SECRET=$BOSUN_SECRET_git_token"; } >> "$LOG"
${o.fails ? `echo '${o.fails}' >&2; exit 128` : ''}
case "$*" in
  *ls-remote*) cat "${sp(path.join(bin, 'lsremote.txt'))}" ;;
  *' clone '*) for last; do :; done; mkdir -p "$last/.git"; ${make} ;;
  *ls-tree*) cat "${sp(path.join(bin, 'tree.txt'))}" ;;
esac
exit 0`);
  };
  const gitCalls = () => calls().filter((c) => c[0] === 'git').map((c) => c.slice(1).filter((a) => !a.startsWith('ENV ')));
  const envLines = () => fs.readFileSync(log, 'utf8').split('\n').filter((l) => l.startsWith('ENV '));
  const R = 'https://github.com/o/r';
  const T = '\t';

  it.skipIf(!hasSh)('the git helpers are the very same text in the three scripts, and so is the JSON reader of convert and git_services', () => {
    const block = (f: string, name: string) => new RegExp(`# >>> ${name}[\\s\\S]*# <<< ${name}`).exec(script(f))![0];
    expect(block('git_branches.sh', 'git helpers')).toBe(block('git_files.sh', 'git helpers'));
    expect(block('git_branches.sh', 'git helpers')).toBe(block('git_services.sh', 'git helpers'));
    // the credentials code is shared by every script that uses git
    for (const f of ['git_files.sh', 'git_services.sh', 'stack_deploy.sh', 'stack_action.sh']) expect(block(f, 'git credentials'), f).toBe(block('git_branches.sh', 'git credentials'));
    expect(block('convert.sh', 'json flatten')).toBe(block('git_services.sh', 'json flatten'));
    expect(block('git_services.sh', 'json flatten').length).toBeGreaterThan(2000);
  });

  it.skipIf(!hasSh)('git_branches: the default branch first, then alphabetical; names stack_deploy would refuse are left out; only ls-remote runs', () => {
    gitFake({ lsremote: `ref: refs/heads/main${T}HEAD\n1111${T}HEAD\n2222${T}refs/heads/zeta\n3333${T}refs/heads/main\n4444${T}refs/heads/dev\n5555${T}refs/heads/feature/x-1\n6666${T}refs/heads/bad name\n7777${T}refs/heads/a..b\n8888${T}refs/heads/-x\n` });
    expect(json('git_branches.sh', { repo: R })).toEqual({ items: [{ name: 'main', default: true }, { name: 'dev', default: false }, { name: 'feature/x-1', default: false }, { name: 'zeta', default: false }] });
    expect(gitCalls()).toEqual([['-c', 'core.hooksPath=/dev/null', '-c', 'core.fsmonitor=false', '-c', 'protocol.file.allow=never', 'ls-remote', '--symref', '--', R, 'HEAD', 'refs/heads/*']]);
    // an old git prints no symref line: the default is the branch HEAD points at
    gitFake({ lsremote: `aaaa${T}HEAD\nbbbb${T}refs/heads/dev\naaaa${T}refs/heads/master\n` });
    expect(json('git_branches.sh', { repo: R })).toEqual({ items: [{ name: 'master', default: true }, { name: 'dev', default: false }] });
    gitFake({ lsremote: '' });
    expect(json('git_branches.sh', { repo: R })).toEqual({ items: [] });
  });

  it.skipIf(!hasSh)('git_branches, git_files and git_services: the token only in the environment of git, only for github.com; https and odd names refused', () => {
    for (const [f, p] of [['git_branches.sh', {}], ['git_files.sh', { branch: 'main' }], ['git_services.sh', { branch: 'main', file: 'compose.yaml' }]] as const) {
      gitFake({ lsremote: `ref: refs/heads/main${T}HEAD\n1${T}refs/heads/main\n`, tree: `100644 blob abc${T}docker-compose.yml\n`, repoFiles: { 'compose.yaml': 'services: {}\n' } });
      fake('exit 0');   // for git_services: docker and compose exist (the config it prints is empty)
      fs.writeFileSync(log, '');
      run(f, { repo: R, ...p }, { BOSUN_SECRET_git_token: TOKEN });
      const expected = 'Authorization: Basic ' + Buffer.from(`x-access-token:${TOKEN}`).toString('base64');
      expect(envLines().filter((l) => l.startsWith('ENV GIT_CONFIG_VALUE_0=')).every((l) => l === `ENV GIT_CONFIG_VALUE_0=${expected}`), f).toBe(true);
      expect(envLines()).toContain('ENV GIT_CONFIG_COUNT=2');
      expect(envLines()).toContain('ENV GIT_ALLOW_PROTOCOL=https');
      expect(envLines()).toContain('ENV GIT_TERMINAL_PROMPT=0');
      expect(envLines()).toContain('ENV SECRET=');
      expect(fs.readFileSync(log, 'utf8').replace(expected, '')).not.toContain(TOKEN);
      expect(gitCalls().flat().join(' ')).not.toContain(TOKEN);
      fs.writeFileSync(log, '');
      run(f, { repo: 'https://gitlab.com/o/r', ...p }, { BOSUN_SECRET_git_token: TOKEN });
      expect(envLines().every((l) => !l.includes('Authorization') && l !== 'ENV GIT_CONFIG_COUNT=2'), f).toBe(true);
      expect(run(f, { repo: R, ...p }, { BOSUN_SECRET_git_token: 'a b' }).stdout, f).toBe('ERROR: a Git credential has unexpected characters\n');
      for (const [repo, why] of [['http://github.com/o/r', /^ERROR: repo: use an https/], ['https://github.com', /^ERROR: repo: use https:\/\/host\/owner\/name/], ['https://-x.com/o/r', /invalid host/], ['https://github.com/o/../r', /invalid path/], ['https://github.com/o/r;x', /invalid path/], ['file:///etc', /use an https/]] as const) {
        expect(run(f, { repo, ...p }).stdout, `${f} ${repo}`).toMatch(why);
      }
    }
  });

  it.skipIf(!hasSh)('git credentials for other hosts: each entry only for its own host (port included), user:token or a default user', () => {
    const basic = (pair: string) => `ENV GIT_CONFIG_VALUE_0=Authorization: Basic ${Buffer.from(pair).toString('base64')}`;
    const creds = 'gitlab.com=glpat-AAA, git.lan:3000=bosun:tok-B; bitbucket.org=bbt-C Git.Example.org=gt-D';
    const cases: [string, string | null][] = [
      ['https://gitlab.com/o/r', 'oauth2:glpat-AAA'],
      ['https://git.lan:3000/o/r', 'bosun:tok-B'],
      ['https://git.lan/o/r', null],                 // another port is another host
      ['https://bitbucket.org/o/r', 'x-token-auth:bbt-C'],
      ['https://git.example.org/o/r', 'git:gt-D'],   // host names compare case-insensitively
      ['https://evil.example/o/r', null],
      ['https://github.com/o/r', `x-access-token:${TOKEN}`], // github.com still uses git_token
    ];
    for (const [repo, pair] of cases) {
      gitFake({ lsremote: `ref: refs/heads/main${T}HEAD\n1${T}refs/heads/main\n` });
      fs.writeFileSync(log, '');
      run('git_branches.sh', { repo }, { BOSUN_SECRET_git_token: TOKEN, BOSUN_SECRET_git_credentials: creds });
      const auth = envLines().filter((l) => l.startsWith('ENV GIT_CONFIG_VALUE_0='));
      if (pair) expect(auth, repo).toEqual([basic(pair)]);
      else expect(auth.every((l) => l === 'ENV GIT_CONFIG_VALUE_0='), repo).toBe(true);
      expect(fs.readFileSync(log, 'utf8'), repo).not.toMatch(/glpat-AAA|tok-B|bbt-C|gt-D/);
    }
    // an entry for github.com wins over git_token; odd characters are refused before git runs
    gitFake({ lsremote: '' }); fs.writeFileSync(log, '');
    run('git_branches.sh', { repo: R }, { BOSUN_SECRET_git_token: TOKEN, BOSUN_SECRET_git_credentials: 'github.com=me:pat-E' });
    expect(envLines().filter((l) => l.startsWith('ENV GIT_CONFIG_VALUE_0='))).toEqual([basic('me:pat-E')]);
    expect(run('git_branches.sh', { repo: 'https://gitlab.com/o/r' }, { BOSUN_SECRET_git_credentials: 'gitlab.com=a$(reboot)' }).stdout).toBe('ERROR: a Git credential has unexpected characters\n');
    expect(run('git_branches.sh', { repo: 'https://git.lan:x/o/r' }).stdout).toMatch(/invalid port/);
  });

  it.skipIf(!hasSh)('git_branches: a repository git cannot read is an ERROR with git\'s words', () => {
    gitFake({ fails: 'fatal: repository not found' });
    expect(run('git_branches.sh', { repo: R }).stdout).toBe('ERROR: git could not read the repository: fatal: repository not found \n');
    noDocker();   // git needs no Docker at all
    fakeCmd('git', 'case "$*" in *ls-remote*) printf "ref: refs/heads/main\\tHEAD\\n1\\trefs/heads/main\\n" ;; esac');
    expect(json('git_branches.sh', { repo: R })).toEqual({ items: [{ name: 'main', default: true }] });
  });

  it.skipIf(!hasSh)('git_files: compose files up to 3 folders deep, root first then alphabetical, no links, submodules, node_modules or odd names; the temp folder is removed', () => {
    const tree = [
      ['100644 blob', 'docker-compose.yml'], ['100644 blob', 'compose.yaml'], ['100644 blob', 'docker-compose.prod.yaml'], ['100644 blob', 'README.md'], ['100644 blob', 'deploy/compose.yaml'], ['100644 blob', 'a/b/c/docker-compose.yml'],
      ['100644 blob', 'a/b/c/d/compose.yml'], ['100644 blob', 'node_modules/x/compose.yml'], ['100644 blob', 'web/node_modules/compose.yml'], ['120000 blob', 'link/compose.yml'], ['120000 blob', 'compose.link.yml'], ['160000 commit', 'sub/compose.yml'],
      ['100644 blob', 'my dir/compose.yml'], ['100644 blob', 'sample-compose.yml'], ['100644 blob', 'composer.json'], ['100644 blob', 'z/docker-compose.override.yml'], ['100644 blob', 'docker-compose.yaml.bak'],
    ].map(([m, p]) => `${m} abc123${T}${p}`).join('\n') + '\n';
    gitFake({ tree });
    const t = privateTmp();
    const r = json('git_files.sh', { repo: R, branch: 'feature/x' }, { TMPDIR: t.TMPDIR });
    expect(r).toEqual({ items: ['compose.yaml', 'docker-compose.prod.yaml', 'docker-compose.yml', 'a/b/c/docker-compose.yml', 'deploy/compose.yaml', 'z/docker-compose.override.yml'] });
    expect(fs.readdirSync(t.dir)).toEqual([]);
    const c = gitCalls();
    expect(c[0].slice(6)).toEqual(['clone', '--quiet', '--depth', '1', '--single-branch', '--no-checkout', '--filter=blob:none', '--branch', 'feature/x', '--', R, expect.stringMatching(/\/repo$/)]);
    expect(c[1].slice(6, 7)).toEqual(['-C']);
    expect(c[1].slice(-3)).toEqual(['ls-tree', '-r', 'HEAD']);
    // no compose files at all
    gitFake({ tree: `100644 blob abc${T}README.md\n` });
    expect(json('git_files.sh', { repo: R, branch: 'main' })).toEqual({ items: [] });
    // a branch that is not there, and odd branch names
    gitFake({ fails: 'fatal: Remote branch nope not found in upstream origin' });
    expect(run('git_files.sh', { repo: R, branch: 'nope' }).stdout).toMatch(/^ERROR: git clone failed: fatal: Remote branch nope not found/);
    for (const b of ['', '-x', 'a..b', 'a b', 'a;b', 'x'.repeat(101)]) expect(run('git_files.sh', { repo: R, branch: b }).stdout, b).toMatch(/^ERROR: branch:/);
  });

  describe('git_services', () => {
    const CFG = `{
  "name": "r",
  "networks": {
    "backend": {
      "name": "r_backend"
    },
    "default": {
      "name": "r_default"
    }
  },
  "services": {
    "db": {
      "image": "postgres:16",
      "networks": {
        "backend": null
      },
      "volumes": [
        {
          "type": "volume",
          "source": "dbdata",
          "target": "/var/lib/postgresql/data"
        }
      ]
    },
    "web": {
      "container_name": "webby",
      "image": "nginx",
      "networks": {
        "backend": null,
        "default": null
      },
      "ports": [
        {
          "mode": "ingress",
          "host_ip": "127.0.0.1",
          "target": 80,
          "published": "8080",
          "protocol": "tcp"
        },
        {
          "mode": "ingress",
          "target": 53,
          "published": "5353",
          "protocol": "udp"
        },
        {
          "mode": "ingress",
          "target": 9000,
          "protocol": "tcp"
        }
      ],
      "volumes": [
        {
          "type": "bind",
          "source": "@PD@/data",
          "target": "/data",
          "read_only": true
        },
        {
          "type": "bind",
          "source": "/abs/path",
          "target": "/abs"
        },
        {
          "type": "tmpfs",
          "target": "/t"
        }
      ]
    },
    "worker": {
      "build": {
        "context": "@PD@"
      }
    }
  }
}`;
    const FILE = 'services:\n  web:\n    image: nginx\n  db:\n    image: postgres:16\n  worker:\n    build: .\n';
    /** compose fake: the first call may fail with `firstErr`; `--no-interpolate` calls print the raw file. */
    const svcFake = (o: { cfg?: string; firstErr?: string; warn?: string } = {}) => {
      fs.writeFileSync(path.join(bin, 'cfg.json'), o.cfg ?? CFG);
      gitFake({ repoFiles: { 'deploy/compose.yaml': FILE } });
      fs.writeFileSync(path.join(bin, 'docker'), `#!/bin/sh
[ "$1" = ps ] && [ $# -eq 1 ] && exit 0
{ echo "CALL docker"; for a in "$@"; do printf 'ARG %s\\n' "$a"; done; } >> "${sp(log)}"
case "$*" in 'compose version') exit 0 ;; esac
pd=''; p=0; for a in "$@"; do if [ $p = 1 ]; then pd=$a; p=0; fi; [ "$a" = --project-directory ] && p=1; done
case "$*" in *' config '*) env | grep -E '^(BOSUN|MY_)' | sed 's/^/ENV /' >> "${sp(log)}" ;; esac
case "$*" in
  *--no-interpolate*) sed "s#@PD@#$pd#g" "${sp(path.join(bin, 'cfg.json'))}" ;;
  *' config '*) ${o.firstErr ? `echo '${o.firstErr}' >&2; exit 1` : `${o.warn ? `echo '${o.warn}' >&2;` : ''} sed "s#@PD@#$pd#g" "${sp(path.join(bin, 'cfg.json'))}"`} ;;
esac
exit 0
`, { mode: 0o755 });
    };
    const svc = (extra: Record<string, string> = {}, env: Record<string, string> = {}) => json('git_services.sh', { repo: R, branch: 'main', file: 'deploy/compose.yaml', ...extra }, env);

    it.skipIf(!hasSh)('the services in the order of the file with ports, volumes and networks; "default" is the first network of the file', () => {
      svcFake();
      const t = privateTmp();
      expect(svc({}, { TMPDIR: t.TMPDIR, MY_SECRET: 'x', BOSUN_PARAM_secret: 'y' })).toEqual({
        services: [
          { name: 'web', container_name: 'webby', image: 'nginx', ports: ['127.0.0.1:8080:80/tcp', '5353:53/udp', '9000/tcp'], volumes: ['./data:/data:ro', '/abs/path:/abs'], networks: ['backend', 'default'] },
          { name: 'db', container_name: '', image: 'postgres:16', ports: [], volumes: ['dbdata:/var/lib/postgresql/data'], networks: ['backend'] },
          { name: 'worker', container_name: '', image: '', ports: [], volumes: [], networks: ['default'] },
        ],
        networks: ['default', 'backend'],
        warnings: [],
      });
      expect(fs.readdirSync(t.dir)).toEqual([]);
      const compose = dockerCalls().find((c) => c[0] === 'compose' && c.includes('config'))!;
      expect(compose.slice(0, 1)).toEqual(['compose']);
      expect(compose).toEqual(expect.arrayContaining(['--project-directory', '-f', 'config', '--format', 'json']));
      // compose runs with a clean environment: nothing of this host (a variable, a parameter, the token) is in it
      expect(envLines().filter((l) => /^ENV (MY_|BOSUN_)/.test(l))).toEqual([]);
    });

    it.skipIf(!hasSh)('unset variables are warnings; a required variable makes it read the file again without expanding, with a warning; a broken file is an ERROR', () => {
      svcFake({ warn: 'time="2026-10-31T17:44:21Z" level=warning msg="The \\"PORT\\" variable is not set. Defaulting to a blank string."' });
      expect((svc() as { warnings: string[] }).warnings).toEqual(['The variable PORT is not set (counted as blank)']);
      svcFake({ firstErr: 'error while interpolating services.a.environment.X: required variable REQ is missing a value: must be set' });
      fs.writeFileSync(log, '');
      const r = svc() as { services: unknown[]; warnings: string[] };
      expect(r.services).toHaveLength(3);
      expect(r.warnings).toEqual(['The file needs a variable that is not set (required variable REQ is missing a value: must be set): it is shown with the variables as written']);
      expect(dockerCalls().filter((c) => c[0] === 'compose' && c.includes('config')).map((c) => c.includes('--no-interpolate'))).toEqual([false, true]);
      svcFake({ firstErr: 'services must be a mapping' });
      expect(run('git_services.sh', { repo: R, branch: 'main', file: 'deploy/compose.yaml' }).stdout).toBe('ERROR: docker compose could not read the file: services must be a mapping \n');
    });

    it.skipIf(!hasSh)('refuses a file that is missing, outside or a link, odd names, and a missing Docker or compose', () => {
      svcFake();
      expect(run('git_services.sh', { repo: R, branch: 'main', file: 'nope.yaml' }).stdout).toBe('ERROR: the file nope.yaml was not found in the repository\n');
      for (const f of ['', '/etc/passwd', '../x', 'a b', '-x', 'a;b']) expect(run('git_services.sh', { repo: R, branch: 'main', file: f }).stdout, f).toMatch(/^ERROR: file:/);
      expect(run('git_services.sh', { repo: R, branch: '..', file: 'a.yaml' }).stdout).toMatch(/^ERROR: branch:/);
      fake('case "$1 $2" in "compose version") exit 1 ;; esac');
      expect(run('git_services.sh', { repo: R, branch: 'main', file: 'deploy/compose.yaml' }).stdout).toMatch(/^ERROR: Docker Compose .* is not installed/);
      noDocker();
      expect(run('git_services.sh', { repo: R, branch: 'main', file: 'deploy/compose.yaml' }).stdout).toBe('ERROR: Docker is not available to this account\n');
    });
  });
});

describe('image_updates (local list only)', () => {
  type ImageRow = { cid: string; name: string; ref: string; psRef?: string; stack?: string; service?: string; imageId: string; repoDigests: string; identity?: 'pull' | 'build'; labels?: Record<string, string> };
  // A fake Docker for image_updates.sh and ps.sh. `psRef` is what `docker ps` prints when it differs from
  // `.Config.Image` (a bare id after the tag moved); `tagIds` is the image id each tag points to locally now.
  const imageFake = (list: ImageRow[], tagIds: Record<string, string> = {}) => {
    const lines = (xs: string[]) => xs.join('\\n');
    const ps = lines(list.map((r) => `${r.cid}|${r.name}|${r.psRef ?? r.ref}|${r.stack ?? ''}|${r.service ?? ''}`));
    const label = (r: ImageRow, key: string) => r.labels?.[key] ?? '';
    const psjson = lines(list.map((r) => JSON.stringify({
      ID: r.cid, Names: r.name, Image: r.psRef ?? r.ref, State: 'running', Status: 'Up 1 minute', Ports: '', CreatedAt: '2026-01-01 00:00:00 +0000 UTC', RunningFor: '1 minute',
      ComposeProject: r.stack ?? '', ComposeService: r.service ?? '',
      WebUI: label(r, 'bosun.webui'), Icon: label(r, 'bosun.icon'),
      UnraidWebUI: label(r, 'net.unraid.docker.webui'), UnraidIcon: label(r, 'net.unraid.docker.icon'),
    })));
    const cid = lines(list.map((r) => `${r.cid}|${r.ref}|${r.imageId}`));
    const ident = (r: ImageRow) => (r.identity === 'pull' ? '{"Pull":[{"Repository":"o/app"}]}' : r.identity === 'build' ? '{"Build":[{"Ref":"abc"}]}' : 'null');
    const imgs = lines(Array.from(new Map(list.map((r) => [r.imageId, `${r.repoDigests}|${ident(r)}`])).entries()).map(([id, d]) => `${id}|${d}`));
    const tagId = (ref: string) => tagIds[ref] ?? list.find((r) => r.ref === ref)?.imageId ?? '';
    const tagCases = Array.from(new Set(list.map((r) => r.ref))).filter((ref) => !ref.includes('@')).map((ref) => `    ${ref}) printf '%s\\n' '${tagId(ref)}' ;;`).join('\n');
    fake(`case "$1" in
  ps)
    if [ "$2" = "-a" ] && [ "$3" = "--no-trunc" ]; then
      case "$5" in
        *'"ID":'*) printf '%b\\n' '${psjson}' ;;
        *) printf '%b\\n' '${ps}' ;;
      esac
    fi ;;
  inspect) printf '%b\\n' '${cid}' ;;
  image)
    if [ "$4" = '{{.Id}}' ]; then
      case "$5" in
${tagCases}
      esac
    else
      printf '%b\\n' '${imgs}'
    fi ;;
esac`);
  };
  const marker = (r: { stdout: string }) => JSON.parse(r.stdout.split('BOSUN_REGISTRY_ROWS ')[1].split('\n')[0]) as {
    docker_images: number; rows: Array<Record<string, unknown>>;
  };

  it.skipIf(!hasSh)('prints the local rows with the fields the containers table joins, and makes no registry request', () => {
    const OLD = '1'.repeat(64);
    const MOVED = '2'.repeat(64);
    imageFake([
      { cid: 'c1', name: 'web', ref: 'nginx:latest', stack: 'shop', service: 'web', imageId: `sha256:${ID}`, repoDigests: `["nginx@sha256:${ID}"]`, identity: 'pull' },
      { cid: 'c2', name: 'db', ref: 'postgres:16', imageId: 'sha256:i2', repoDigests: `["postgres@sha256:${NEW}"]`, identity: 'pull' },
      { cid: 'c3', name: 'api', ref: 'myapp:api', imageId: 'sha256:local', repoDigests: '["myapp@sha256:local"]', identity: 'build' },
      { cid: 'c4', name: 'pinned', ref: `ghcr.io/o/app@sha256:${ID}`, imageId: 'sha256:i4', repoDigests: `["ghcr.io/o/app@sha256:${ID}"]` },
      { cid: 'c5', name: 'old', ref: 'busybox:latest', psRef: `sha256:${OLD}`, imageId: `sha256:${OLD}`, repoDigests: `["busybox@sha256:${OLD}"]`, identity: 'pull' },
      { cid: 'c6', name: 'tmp', ref: `sha256:${NEW}`, imageId: `sha256:${NEW}`, repoDigests: '[]' },
    ], { 'busybox:latest': `sha256:${MOVED}` });
    const r = run('image_updates.sh');
    expect(r.status).toBe(0);
    expect(marker(r).docker_images).toBe(3);
    expect(marker(r).rows).toEqual([
      { container: 'web', stack: 'shop', service: 'web', image: 'nginx:latest', image_id: `sha256:${ID}`, local_digest: `sha256:${ID}`, type: 'normal', note: '', maybe: false, tag_id: `sha256:${ID}` },
      { container: 'db', stack: '', service: '', image: 'postgres:16', image_id: 'sha256:i2', local_digest: `sha256:${NEW}`, type: 'normal', note: '', maybe: false, tag_id: 'sha256:i2' },
      { container: 'api', stack: '', service: '', image: 'myapp:api', image_id: 'sha256:local', local_digest: '', type: 'local', note: 'built locally', maybe: false, tag_id: '' },
      { container: 'pinned', stack: '', service: '', image: `ghcr.io/o/app@sha256:${ID}`, image_id: 'sha256:i4', local_digest: `sha256:${ID}`, type: 'pinned', note: 'pinned by digest', maybe: false, tag_id: '' },
      { container: 'old', stack: '', service: '', image: 'busybox:latest', image_id: `sha256:${OLD}`, local_digest: `sha256:${OLD}`, type: 'normal', note: '', maybe: false, tag_id: `sha256:${MOVED}` },
      { container: 'tmp', stack: '', service: '', image: `sha256:${NEW}`, image_id: `sha256:${NEW}`, local_digest: '', type: 'imageid', note: 'created from an image ID', maybe: false, tag_id: '' },
    ]);
    const verbs = dockerCalls().map((c) => c[0]);
    expect(verbs).not.toContain('buildx');
    expect(verbs).not.toContain('manifest');
    expect(verbs).not.toContain('curl');
  });

  it.skipIf(!hasSh)('reports a container created from an image id instead of dropping it', () => {
    const raw = `sha256:${'f'.repeat(64)}`;
    imageFake([{ cid: 'c1', name: 'tmp', ref: raw, imageId: 'sha256:i2', repoDigests: '[]' }]);
    expect(marker(run('image_updates.sh')).rows[0]).toMatchObject({
      image: raw, image_id: 'sha256:i2', local_digest: '', type: 'imageid', note: 'created from an image ID', tag_id: '',
    });
  });

  it.skipIf(!hasSh)('reports a Docker Hub image with no pull record as normal without a digest, not as a lookup', () => {
    imageFake([{ cid: 'c1', name: 'app', ref: 'myapp:api', imageId: `sha256:${ID}`, repoDigests: '[]', identity: 'pull' }]);
    expect(marker(run('image_updates.sh')).rows[0]).toMatchObject({
      image: 'myapp:api', image_id: `sha256:${ID}`, local_digest: '', type: 'normal', note: 'no repo digest for this reference',
    });
  });

  it.skipIf(!hasSh)('keeps the local build and digest-pinned rows as before', () => {
    const own = (repo: string, id: string) => `["${repo}@sha256:${id}"]`;
    imageFake([
      { cid: 'c1', name: 'audio', ref: 'audiobook-studio', imageId: `sha256:${ID}`, repoDigests: own('audiobook-studio', ID), identity: 'build' },
      { cid: 'c2', name: 'app', ref: `ghcr.io/o/app@sha256:${ID}`, imageId: 'sha256:i2', repoDigests: `["ghcr.io/o/app@sha256:${ID}"]` },
    ]);
    const rows = marker(run('image_updates.sh')).rows;
    expect(rows[0]).toMatchObject({ local_digest: '', type: 'local', note: 'built locally' });
    expect(rows[1]).toMatchObject({ image: `ghcr.io/o/app@sha256:${ID}`, local_digest: `sha256:${ID}`, type: 'pinned', note: 'pinned by digest' });
  });

  it.skipIf(!hasSh)("leaves Bosun's own image to the self-update", () => {
    imageFake([
      { cid: 'c1', name: 'bosun', ref: 'bosun:latest', imageId: 'sha256:i1', repoDigests: `["bosun@sha256:${ID}"]` },
      { cid: 'c2', name: 'bosun2', ref: 'ghcr.io/o/bosun:1.2', imageId: 'sha256:i2', repoDigests: `["ghcr.io/o/bosun@sha256:${NEW}"]` },
    ]);
    const rows = marker(run('image_updates.sh')).rows;
    expect(rows.map((x) => x.note)).toEqual(["updated by Bosun's self-update", "updated by Bosun's self-update"]);
    expect(rows.every((x) => x.type === 'bosun')).toBe(true);
  });

  it.skipIf(!hasSh)('ps.sh reports the configured reference and ImageId when docker ps printed a bare id', () => {
    const OLD = '3'.repeat(64);
    imageFake([{ cid: 'old', name: 'old', ref: 'busybox:latest', psRef: `sha256:${OLD}`, imageId: `sha256:${OLD}`, repoDigests: `["busybox@sha256:${OLD}"]`, identity: 'pull' }]);
    const rows = run('ps.sh').stdout.trim().split('\n').map((line) => JSON.parse(line) as Record<string, unknown>);
    expect(rows[0]).toMatchObject({ Names: 'old', Image: 'busybox:latest', ImageId: `sha256:${OLD}` });
    const joined = joinRows(
      rows.map((row) => ({ ...row, name: row.Names, image: row.Image })),
      { spec: { path: 'datasets.updates', on: { name: 'container', image: 'image' }, as: 'update' }, data: [{ container: 'old', image: 'busybox:latest', update_available: true }], status: 'ready' },
    );
    expect(joined).toMatchObject([{ name: 'old', update: { update_available: true } }]);
  });

  it.skipIf(!hasSh)('ps.sh prints only validated WebUI/Icon labels, bosun.* first and Unraid\'s as the fallback', () => {
    imageFake([
      { cid: 'c1', name: 'both', ref: 'app:1', imageId: 'sha256:i1', repoDigests: '[]', labels: {
        'bosun.webui': 'http://[IP]:[PORT:8080]/admin', 'net.unraid.docker.webui': 'http://unraid/ignored',
        'bosun.icon': 'https://icons.example/bosun.png', 'net.unraid.docker.icon': 'https://icons.example/ignored.png',
      } },
      { cid: 'c2', name: 'unraid', ref: 'app:2', imageId: 'sha256:i2', repoDigests: '[]', labels: {
        'net.unraid.docker.webui': 'http://[IP]:[PORT:9090]/', 'net.unraid.docker.icon': 'https://icons.example/unraid.png',
      } },
      { cid: 'c3', name: 'fallback', ref: 'app:3', imageId: 'sha256:i3', repoDigests: '[]', labels: {
        'bosun.webui': 'javascript:alert(1)', 'net.unraid.docker.webui': 'https://ok.example/',
        'bosun.icon': 'http://user:pass@icons.example/i.png', 'net.unraid.docker.icon': 'data:image/png;base64,AAAA',
      } },
      { cid: 'c4', name: 'invalid', ref: 'app:4', imageId: 'sha256:i4', repoDigests: '[]', labels: {
        'bosun.webui': 'http://space.example/a b', 'bosun.icon': `http://icons.example/${'x'.repeat(300)}`,
      } },
      { cid: 'c5', name: 'no-host', ref: 'app:5', imageId: 'sha256:i5', repoDigests: '[]', labels: {
        'bosun.webui': 'http://', 'bosun.icon': 'https://',
      } },
      { cid: 'c6', name: 'none', ref: 'app:6', imageId: 'sha256:i6', repoDigests: '[]' },
    ]);
    const rows = run('ps.sh').stdout.trim().split('\n').map((line) => JSON.parse(line) as Record<string, unknown>);
    expect(rows.map((r) => ({ name: r.Names, WebUI: r.WebUI, Icon: r.Icon }))).toEqual([
      { name: 'both', WebUI: 'http://[IP]:[PORT:8080]/admin', Icon: 'https://icons.example/bosun.png' },
      { name: 'unraid', WebUI: 'http://[IP]:[PORT:9090]/', Icon: 'https://icons.example/unraid.png' },
      { name: 'fallback', WebUI: 'https://ok.example/', Icon: '' },
      { name: 'invalid', WebUI: '', Icon: '' },
      { name: 'no-host', WebUI: '', Icon: '' },
      { name: 'none', WebUI: '', Icon: '' },
    ]);
    // The raw Unraid fields are internal: they must not reach the browser.
    expect(rows.every((r) => !('UnraidWebUI' in r) && !('UnraidIcon' in r))).toBe(true);
    // Exactly the two Compose labels, the four WebUI labels and the two identity labels (used only for the badge)
    // are read; no other label, command, mount or config field is requested.
    const psCall = dockerCalls().find((c) => c[0] === 'ps' && c.includes('--format'))!;
    const format = psCall[psCall.length - 1];
    const labels = Array.from(format.matchAll(/\.Label "([^"]+)"/g)).map((m) => m[1]).sort();
    expect(labels).toEqual([
      'bosun.icon', 'bosun.identity.gid', 'bosun.identity.uid', 'bosun.webui',
      'com.docker.compose.project', 'com.docker.compose.service',
      'net.unraid.docker.icon', 'net.unraid.docker.webui',
    ]);
    expect(format).not.toMatch(/\.Config|\.Mounts|\.Command|\.Args/);
  });

  it.skipIf(!hasSh)('says when Docker is not available', () => {
    noDocker();
    const r = run('image_updates.sh');
    expect(r.status).toBe(3);
    expect(r.stdout).toBe('');
    expect(r.stderr).toMatch(/Docker is not available/);
  });

  it.skipIf(!hasSh)('the host scripts no longer include a token or a registry lookup', () => {
    const manifest = JSON.parse(fs.readFileSync(path.join(process.cwd(), 'widgets', 'docker', 'manifest.json'), 'utf8'));
    const spec = manifest.widgets[0].spec;
    for (const id of ['image_updates', 'summary']) {
      const script = spec.scripts[id];
      expect(script.include?.linux ?? []).not.toContain('scripts/lib/registry_login.sh');
      expect(script.include?.linux ?? []).toContain('scripts/lib/image_local.sh');
      const body = fs.readFileSync(path.join(process.cwd(), 'widgets', 'docker', script.linux), 'utf8');
      expect(body).not.toMatch(/curl|DOCKER_CONFIG|registry_login|BOSUN_CRED_REGISTRY|Authorization/);
    }
    const local = fs.readFileSync(path.join(process.cwd(), 'widgets', 'docker', 'scripts', 'lib', 'image_local.sh'), 'utf8');
    const localCode = local.split('\n').filter((line) => !line.trim().startsWith('#')).join('\n');
    expect(localCode).not.toMatch(/curl|DOCKER_CONFIG|registry_login|BOSUN_CRED_REGISTRY|Authorization/);
    expect(spec.scripts.registry_test).toBeUndefined();
    expect(fs.existsSync(path.join(process.cwd(), 'widgets', 'docker', 'scripts', 'registry_test.sh'))).toBe(false);
    for (const id of ['image_pull', 'stack_deploy', 'stack_action', 'container_update', 'container_recreate', 'container_create']) {
      expect(spec.scripts[id].include?.linux ?? [], id).toContain('scripts/lib/registry_login.sh');
    }
  });
});

describe('backup and restore (restic in a container)', () => {

  const DIG = '1'.repeat(64);
  const IMGID = 'sha256:' + '2'.repeat(64);
  const CID = 'a'.repeat(64);
  const SNAP = 'c'.repeat(64);
  // What `restic cat snapshot` answers: the tags Bosun writes on a snapshot of the container web and the stack demo.
  const SNAPSHOT_TAGS = '{"tags":["bosun:kind=container","bosun:container=web","bosun:kind=stack","bosun:stack=demo"]}';
  const NEWID = 'd'.repeat(64);
  const CAPTURE_META = `meta=''; prev=''
for a in "$@"; do [ "$prev" = -v ] && case "$a" in *:/bosun/meta:ro) meta=\${a%:/bosun/meta:ro} ;; esac; prev=$a; done
[ -z "$meta" ] || cp -r "$meta"/. "$CAPTURE"/ 2>/dev/null`;

  /** A fake docker for a standalone container; `backup` is the body of the restic backup call. */
  const backupDocker = (opts: {
    label?: string; mounts?: string; backup?: string; facts?: string;
    save?: string; onBackup?: string; pinned?: string; exportFacts?: string; ifacts?: string; snapshots?: string;
    snapshotsFail?: boolean; stats?: string; snapshotTags?: string;
  } = {}) => {
    const label = opts.label ?? '1.2.3';
    const mounts = opts.mounts ?? 'volume\\tdata\\t/var/lib/docker/volumes/data/_data\\t/data\\ttrue\\nbind\\t-\\t/srv/app\\t/app\\tfalse';
    const backup = opts.backup ?? `echo '{"snapshot_id":"${SNAP}"}'`;
    const facts = opts.facts ?? `printf 'ID %s\\nRUN true\\nREF nginx:latest\\nIMGID ${IMGID}\\nPROJ \\nSVC \\n' ${CID}`;
    const exportFacts = opts.exportFacts ?? `ID "${CID}"\nNAME "/web"\nIMAGE "nginx:latest"\nIMGID ${IMGID}\n`;
    const ifacts = opts.ifacts ?? '';
    fs.writeFileSync(path.join(bin, 'export-facts.txt'), exportFacts);
    fs.writeFileSync(path.join(bin, 'image-facts.txt'), ifacts);
    return fake(`case "$1" in
  ps) case "$*" in *-aq*) echo ${CID} ;; esac; exit 0 ;;
  image) case "$2" in inspect) case "$*" in *RepoDigests*) echo '["nginx@sha256:${DIG}"]' ;; *opencontainers*) echo '${label}' ;; *'{{$c := .Config}}'*) cat "${sp(path.join(bin, 'image-facts.txt'))}" ;; *) exit 0 ;; esac ;; *) exit 0 ;; esac ;;
  inspect) case "$*" in
    *web-bosun-old*) exit 1 ;;
    *'{{$c := .Config}}'*) cat "${sp(path.join(bin, 'export-facts.txt'))}" ;;
    *'{{range .Mounts}}'*) printf '${mounts}\\n' ;;
    *'{{json .Config.Labels}}'*) echo '{"com.docker.compose.project":"","com.docker.compose.service":""}' ;;
    *'{{.Name}}'*) echo /web ;;
    *'--format {{.State.Running}}'*) echo true ;;
    *'--format {{.Id}}'*) echo ${CID} ;;
    *'--format {{.Image}}'*) echo ${IMGID} ;;
    *RUN*) ${facts} ;;
    *REF*) printf 'ID %s\\nREF nginx:latest\\nIMGID ${IMGID}\\nPROJ \\nSVC \\n' ${CID} ;;
    *) exit 0 ;;
  esac ;;
  create) echo ${NEWID} ;;
  rename|stop|start|rm|pull) exit 0 ;;
  run) case "$*" in
    *'--entrypoint /bin/sh'*) case "$*" in *'du -sk'*) echo 123 ;; *'restore'*) echo restored ;; *'compose.yaml'*) printf '# Managed by Bosun\\nservices:\\n  web:\\n    image: nginx:latest\\n' ;; *) echo ok ;; esac ;;
    *' backup '*) ${CAPTURE_META}${opts.onBackup ? `; ${opts.onBackup}` : ''}; ${backup} ;;
    *' forget '*) echo forgot ;;
    *' cat config'*) exit 0 ;;
    *' cat snapshot'*) echo '${opts.snapshotTags ?? SNAPSHOT_TAGS}' ;;
    *' snapshots --json'*) ${opts.snapshotsFail ? 'exit 1' : `echo '${opts.snapshots ?? '[]'}'`} ;;
    *' stats '*) echo '${opts.stats ?? '{"total_size":0}'}' ;;
    *' dump '*) case "$*" in
      *'/bosun/meta/restore_map'*) printf 'web\\tvolume\\tdata\\t/data\\ttrue\\t/bosun/data/0-v1\\nweb\\tbind\\t${bin}/app\\t/app\\tfalse\\t/bosun/data/0-b1\\n' ;;
      *'/bosun/meta/pinned_map'*) printf '${opts.pinned ?? 'web\\t-\\tnginx:1.2.3\\t1.2.3'}\\n' ;;
      *) exit 1 ;;
    esac ;;
    *) exit 0 ;;
  esac ;;
  save) ${opts.save ?? 'exit 0'} ;;
  *) exit 0 ;;
esac`);
  };

  const env = (repo: string, extra: Record<string, string> = {}) => ({
    BOSUN_SECRET_backup_repository: repo, BOSUN_SECRET_backup_password: 'repo-pw', ...extra,
  });
  const repoPath = () => path.join(bin, 'repo');

  it.skipIf(!hasSh)('backs up only what was chosen, and records the pinned image version in the metadata', () => {
    backupDocker();
    const r = run('backup_run.sh', {
      mode: 'run', kind: 'container', name: 'web',
      settings: 'volumes=false\nbinds=true\nstack_files=false\nimage=false\nconsistency=live\nkeep_daily=3',
    }, env(repoPath()));
    expect(r.stdout).not.toContain('ERROR:');
    const backup = dockerCalls().find(c => c[0] === 'run' && c.includes('backup'))!;
    expect(backup.some(a => a.includes('/bosun/data/0-b1'))).toBe(true);
    expect(backup.some(a => a.includes('/bosun/data/0-v1'))).toBe(false);
    expect(backup).toEqual(expect.arrayContaining(['--tag', 'bosun:binds=1', '--tag', 'bosun:pinned=nginx:1.2.3', '--tag', 'bosun:version=1.2.3']));
    expect(backup).not.toContain('bosun:volumes=1');
    expect(backup).not.toContain('bosun:files=1');
    const meta = JSON.parse(fs.readFileSync(path.join(capture, 'web.json'), 'utf8'));
    expect(meta).toMatchObject({
      kind: 'container', name: 'web', container: 'web', image: 'nginx:latest', image_id: IMGID,
      repo_digest: 'sha256:' + DIG, resolved_version: '1.2.3', pinned_ref: 'nginx:1.2.3', version_source: 'label',
      included: { volumes: false, binds: true, stack_files: false, image: false },
    });
    expect(meta.mounts).toEqual([{ type: 'bind', source: '/srv/app', destination: '/app', target: '/bosun/data/0-b1', read_only: false }]);
    expect(meta.labels).toHaveProperty('com.docker.compose.project');
  });

  it.skipIf(!hasSh)('refuses a sensitive bind path and never starts restic', () => {
    backupDocker({ mounts: 'bind\\t-\\t/etc\\t/etc\\tfalse' });
    const r = run('backup_run.sh', {
      mode: 'run', kind: 'container', name: 'web', settings: 'binds=true\nvolumes=false\nimage=false',
    }, env(repoPath()));
    expect(r.stdout).toMatch(/sensitive host path/);
    expect(dockerCalls().some(c => c[0] === 'run' && c.includes('backup'))).toBe(false);
  });

  it.skipIf(!hasSh)('resolves a moving tag from the registry tags when there is no version label', () => {
    backupDocker({ label: '' });
    fakeCmd('curl', `case "$*" in
  *auth.docker.io*) echo '{"token":"tok"}' ;;
  *tags/list*) echo '{"name":"library/nginx","tags":["latest","1.2.3","1.2.4"]}' ;;
  *manifests/1.2.4*) printf 'HTTP/1.1 200 OK\\r\\nDocker-Content-Digest: sha256:${DIG}\\r\\n' ;;
  *manifests/*) printf 'HTTP/1.1 200 OK\\r\\nDocker-Content-Digest: sha256:0000000000000000000000000000000000000000000000000000000000000000\\r\\n' ;;
  *) exit 0 ;;
esac`);
    const r = run('backup_run.sh', { mode: 'run', kind: 'container', name: 'web', settings: 'volumes=true\nbinds=false\nimage=false' }, env(repoPath()));
    expect(r.stdout).not.toContain('ERROR:');
    const meta = JSON.parse(fs.readFileSync(path.join(capture, 'web.json'), 'utf8'));
    expect(meta).toMatchObject({ resolved_version: '1.2.4', pinned_ref: 'nginx:1.2.4', version_source: 'registry' });
    const backup = dockerCalls().find(c => c[0] === 'run' && c.includes('backup'))!;
    expect(backup).toContain('bosun:pinned=nginx:1.2.4');
  });

  it.skipIf(!hasSh)('falls back to the repo digest when no tag can be resolved', () => {
    backupDocker({ label: '' });
    fakeCmd('curl', `case "$*" in *tags/list*) echo '{"name":"library/nginx","tags":[]}' ;; *) exit 0 ;; esac`);
    const r = run('backup_run.sh', { mode: 'run', kind: 'container', name: 'web', settings: 'volumes=true\nbinds=false\nimage=false' }, env(repoPath()));
    expect(r.stdout).not.toContain('ERROR:');
    const meta = JSON.parse(fs.readFileSync(path.join(capture, 'web.json'), 'utf8'));
    expect(meta).toMatchObject({ resolved_version: 'sha256:' + DIG, pinned_ref: 'nginx@sha256:' + DIG, version_source: 'digest' });
  });

  it.skipIf(!hasSh)('applies retention only to this container', () => {
    backupDocker();
    const r = run('backup_run.sh', {
      mode: 'run', kind: 'container', name: 'web',
      settings: 'volumes=true\nbinds=false\nimage=false\nkeep_last=2\nkeep_daily=3\nkeep_weekly=4\nkeep_monthly=5',
    }, env(repoPath()));
    expect(r.stdout).not.toContain('ERROR:');
    const forget = dockerCalls().find(c => c[0] === 'run' && c.includes('forget'))!;
    expect(forget).toEqual(expect.arrayContaining(['--tag', 'bosun:container=web', '--keep-last', '2', '--keep-daily', '3', '--keep-weekly', '4', '--keep-monthly', '5']));
    expect(forget).not.toContain('bosun:stack=web');
  });

  it.skipIf(!hasSh)('stop mode stops the container and always starts it again, even when the backup fails', () => {
    backupDocker({ backup: 'exit 1' });
    const r = run('backup_run.sh', { mode: 'run', kind: 'container', name: 'web', settings: 'consistency=stop\nvolumes=false\nbinds=false\nimage=false' }, env(repoPath()));
    expect(r.stdout).toContain('ERROR:');
    expect(verbs()).toContain('stop ' + CID);
    expect(verbs()).toContain('start ' + CID);
  });

  it.skipIf(!hasSh)('restores the recorded volumes and folders without touching the image when pinning is off', () => {
    backupDocker();
    const r = run('backup_restore.sh', {
      mode: 'restore', kind: 'container', name: 'web', snapshot: CID,
      settings: 'pin_image=false\nrestore_mode=replace\nmode=restore',
    }, env(repoPath()));
    expect(r.stdout).not.toContain('ERROR:');
    const restore = dockerCalls().find(c => c[0] === 'run' && c.includes('restore') && !c.includes('--entrypoint'))!;
    expect(restore).toEqual(expect.arrayContaining(['-v', `data:/bosun/target-root/bosun/data/0-v1`, '-v', `${bin}/app:/bosun/target-root/bosun/data/0-b1`]));
    expect(dockerCalls().some(c => c[0] === 'create')).toBe(false);
  });

  it.skipIf(!hasSh)('pins a standalone container to the image version recorded in the snapshot', () => {
    backupDocker();
    const r = run('backup_restore.sh', {
      mode: 'restore', kind: 'container', name: 'web', snapshot: CID,
      settings: 'pin_image=true\nrestore_mode=replace\nmode=restore',
    }, env(repoPath()));
    expect(r.stdout).not.toContain('ERROR:');
    const create = dockerCalls().find(c => c[0] === 'create')!;
    expect(create).toEqual(expect.arrayContaining(['--name=web', 'nginx:1.2.3']));
    expect(verbs()).toEqual(expect.arrayContaining(['start ' + NEWID, 'rename web', 'rm -f']));
  });

  it.skipIf(!hasSh)('keeps an anonymous volume by its name when it pins the image', () => {
    const anon = 'e'.repeat(64);
    backupDocker({
      exportFacts: `ID "${CID}"\nNAME "/web"\nIMAGE "nginx:latest"\nIMGID ${IMGID}\nMNT "volume" "${anon}" "/var/lib/docker/volumes/${anon}/_data" "/anon" true\n`,
    });
    const r = run('backup_restore.sh', {
      mode: 'restore', kind: 'container', name: 'web', snapshot: CID,
      settings: 'pin_image=true\nrestore_mode=replace\nmode=restore',
    }, env(repoPath()));
    expect(r.stdout).not.toContain('ERROR:');
    const create = dockerCalls().find(c => c[0] === 'create')!;
    expect(create.join(' ')).toContain(`-v ${anon}:/anon`);
  });

  it.skipIf(!hasSh)('pins a Bosun-managed stack with an extra override file, leaving the compose file alone', () => {
    backupDocker({ pinned: 'web\\tweb\\tnginx:1.2.3\\t1.2.3' });
    const stackDir = path.join(home, 'bosun-stacks', 'demo');
    fs.mkdirSync(stackDir, { recursive: true });
    fs.writeFileSync(path.join(stackDir, 'compose.yaml'), '# Managed by Bosun\nservices:\n  web:\n    image: nginx:latest\n');
    const r = run('backup_restore.sh', {
      mode: 'restore', kind: 'stack', name: 'demo', snapshot: 'b'.repeat(64),
      settings: 'pin_image=true\nrestore_mode=replace\nmode=restore',
    }, env(repoPath()));
    expect(r.stdout).not.toContain('ERROR:');
    expect(fs.readFileSync(path.join(stackDir, 'compose.yaml'), 'utf8')).toContain('nginx:latest');
    expect(fs.readFileSync(path.join(stackDir, 'compose.backup-pin.yaml'), 'utf8')).toContain('image: "nginx:1.2.3"');
    const up = dockerCalls().find(c => c[0] === 'compose' && c.includes('up'))!;
    expect(up).toContain(path.join(stackDir, 'compose.backup-pin.yaml'));
  });

  it.skipIf(!hasSh)('saves the image itself when asked', () => {
    backupDocker();
    const r = run('backup_run.sh', { mode: 'run', kind: 'container', name: 'web', settings: 'volumes=false\nbinds=false\nimage=true' }, env(repoPath()));
    expect(r.stdout).not.toContain('ERROR:');
    const save = dockerCalls().find(c => c[0] === 'save')!;
    expect(save.join(' ')).toContain('web.tar');
    const backup = dockerCalls().find(c => c[0] === 'run' && c.includes('backup'))!;
    expect(backup.some(a => a.includes('/bosun/images'))).toBe(true);
    expect(backup).toContain('bosun:image=1');
    const meta = JSON.parse(fs.readFileSync(path.join(capture, 'web.json'), 'utf8'));
    expect(meta.included.image).toBe(true);
  });

  it.skipIf(!hasSh)('backs up a stack with its files and scopes retention to the stack', () => {
    backupDocker();
    const stackDir = path.join(home, 'bosun-stacks', 'demo');
    fs.mkdirSync(stackDir, { recursive: true });
    fs.writeFileSync(path.join(stackDir, 'compose.yaml'), '# Managed by Bosun\nservices:\n  web:\n    image: nginx:latest\n');
    fs.writeFileSync(path.join(stackDir, '.env'), 'TAG=1\n');
    const r = run('backup_run.sh', { mode: 'run', kind: 'stack', name: 'demo', settings: 'volumes=true\nbinds=true\nstack_files=true\nimage=false\nkeep_weekly=2' }, env(repoPath()));
    expect(r.stdout).not.toContain('ERROR:');
    const backup = dockerCalls().find(c => c[0] === 'run' && c.includes('backup'))!;
    expect(backup).toContain('bosun:stack=demo');
    expect(backup).toContain('bosun:files=1');
    expect(backup.some(a => a.includes('/bosun/stack'))).toBe(true);
    const forget = dockerCalls().find(c => c[0] === 'run' && c.includes('forget'))!;
    expect(forget).toContain('bosun:stack=demo');
    expect(forget).toEqual(expect.arrayContaining(['--keep-weekly', '2']));
    const meta = JSON.parse(fs.readFileSync(path.join(capture, 'web.json'), 'utf8'));
    expect(meta).toMatchObject({ kind: 'stack', stack: 'demo', service: 'web', included: { stack_files: true } });
  });

  it.skipIf(!hasSh)('can restore into new volumes without stopping the container', () => {
    backupDocker();
    const r = run('backup_restore.sh', {
      mode: 'restore', kind: 'container', name: 'web', snapshot: CID,
      settings: 'pin_image=false\nrestore_mode=new_volume\nmode=restore',
    }, env(repoPath()));
    expect(r.stdout).not.toContain('ERROR:');
    expect(r.stdout).toContain('bosun-restore-');
    expect(verbs()).not.toContain('stop ' + CID);
    const create = dockerCalls().find(c => c[0] === 'volume' && c[1] === 'create')!;
    expect(create[2]).toContain('bosun-restore-');
  });

  it.skipIf(!hasSh)('restores only a snapshot that belongs to the container or stack it names', () => {
    backupDocker({ snapshotTags: '{"tags":["bosun:kind=stack","bosun:stack=other"]}' });
    const r = run('backup_restore.sh', {
      mode: 'restore', kind: 'stack', name: 'demo', snapshot: SNAP,
      settings: 'pin_image=false\nrestore_mode=new_volume\nmode=restore',
    }, env(repoPath()));
    expect(r.stdout).toContain('ERROR: the backup ' + SNAP + ' is not a backup of the stack demo');
    expect(dockerCalls().some(c => c[0] === 'run' && c.some(a => a.endsWith(' restore')))).toBe(false);
    expect(verbs()).not.toContain('stop ' + CID);
  });

  it.skipIf(!hasSh)('deletes only a snapshot that belongs to the container or stack it names', () => {
    backupDocker({ snapshotTags: '{"tags":["bosun:kind=container","bosun:container=other"]}' });
    const r = run('backup_restore.sh', { mode: 'forget', kind: 'container', name: 'web', snapshot: SNAP }, env(repoPath()));
    expect(r.stdout).toContain('ERROR: the backup ' + SNAP + ' is not a backup of the container web');
    expect(dockerCalls().some(c => c[0] === 'run' && c.includes('forget'))).toBe(false);
  });

  it.skipIf(!hasSh)('never puts the repository password or the credentials on a command line or in the output', () => {
    backupDocker();
    const secret = 'sup3r-secret-pw';
    const creds = Buffer.from('-----BEGIN OPENSSH PRIVATE KEY-----\nKEY\n-----END OPENSSH PRIVATE KEY-----').toString('base64');
    const r = run('backup_run.sh', { mode: 'run', kind: 'container', name: 'web', settings: 'volumes=true\nbinds=false\nimage=false' }, {
      BOSUN_SECRET_backup_repository: `sftp:user@host:${repoPath()}`,
      BOSUN_SECRET_backup_password: secret,
      BOSUN_SECRET_backup_credentials: creds,
    });
    expect(r.stdout).not.toContain('ERROR:');
    for (const c of dockerCalls()) expect(c.join(' '), 'arguments').not.toContain(secret);
    expect(r.stdout).not.toContain(secret);
    expect(r.stderr).not.toContain(secret);
    const backup = dockerCalls().find(c => c[0] === 'run' && c.includes('backup'))!;
    expect(backup.join(' ')).not.toContain(creds);
    expect(backup.join(' ')).toContain('/bosun/secret/id');
  });

  it.skipIf(!hasSh)('uses this target\'s latest snapshot as the parent, so unchanged files are skipped', () => {
    backupDocker({ snapshots: `[{"id":"${SNAP}","short_id":"${SNAP.slice(0, 8)}"}]` });
    const r = run('backup_run.sh', { mode: 'run', kind: 'container', name: 'web', settings: 'volumes=true\nbinds=false\nimage=false' }, env(repoPath()));
    expect(r.stdout).not.toContain('ERROR:');
    const lookup = dockerCalls().find(c => c[0] === 'run' && c.includes('snapshots'))!;
    expect(lookup).toEqual(expect.arrayContaining(['snapshots', '--json', '--latest', '1', '--tag', 'bosun:container=web']));
    const backup = dockerCalls().find(c => c[0] === 'run' && c.includes('backup'))!;
    expect(backup).toEqual(expect.arrayContaining(['--parent', SNAP]));
  });

  it.skipIf(!hasSh)('backs up without a parent when the target has none or the lookup fails', () => {
    backupDocker({ snapshots: '[]' });
    let r = run('backup_run.sh', { mode: 'run', kind: 'container', name: 'web', settings: 'volumes=true\nbinds=false\nimage=false' }, env(repoPath()));
    expect(r.stdout).not.toContain('ERROR:');
    expect(dockerCalls().find(c => c[0] === 'run' && c.includes('backup'))).not.toContain('--parent');

    backupDocker({ snapshotsFail: true });
    r = run('backup_run.sh', { mode: 'run', kind: 'container', name: 'web', settings: 'volumes=true\nbinds=false\nimage=false' }, env(repoPath()));
    expect(r.stdout).not.toContain('ERROR:');
    expect(dockerCalls().find(c => c[0] === 'run' && c.includes('backup'))).not.toContain('--parent');
  });

  it.skipIf(!hasSh)('records what this backup added and its file counts, not the full size', () => {
    backupDocker({
      backup: `echo '{"message_type":"summary","files_new":12,"files_changed":3,"files_unmodified":480,"data_added":39845888,"data_added_packed":40000000,"snapshot_id":"${SNAP}"}'`,
    });
    const r = run('backup_run.sh', { mode: 'run', kind: 'container', name: 'web', settings: 'volumes=true\nbinds=false\nimage=false' }, env(repoPath()));
    expect(r.stdout).not.toContain('ERROR:');
    const tag = dockerCalls().find(c => c[0] === 'run' && c.includes('tag'))!;
    expect(tag).toEqual(expect.arrayContaining([SNAP, '--add', 'bosun:added=39845888', '--add', 'bosun:added_files=12/3/480']));
    expect(tag).not.toContain('bosun:added=40000000');
  });

  it.skipIf(!hasSh)('falls back to data_added_packed when restic reports no data_added', () => {
    backupDocker({ backup: `echo '{"data_added_packed":1234,"snapshot_id":"${SNAP}"}'` });
    const r = run('backup_run.sh', { mode: 'run', kind: 'container', name: 'web', settings: 'volumes=true\nbinds=false\nimage=false' }, env(repoPath()));
    expect(r.stdout).not.toContain('ERROR:');
    const tag = dockerCalls().find(c => c[0] === 'run' && c.includes('tag'))!;
    expect(tag).toEqual(expect.arrayContaining(['--add', 'bosun:added=1234']));
  });

  it.skipIf(!hasSh)('shows the added size, the file counts and the repository on disk in the backups dataset', () => {
    const snap = {
      id: SNAP, short_id: SNAP.slice(0, 8), time: '2026-11-27T00:00:00Z', hostname: 'bosun',
      tags: ['bosun:kind=container', 'bosun:container=web', 'bosun:bytes=4509715660', 'bosun:added=39845888', 'bosun:added_files=12/3/480'],
    };
    backupDocker({ snapshots: JSON.stringify([snap]), stats: '{"total_size":4294967296}' });
    const r = run('backup_list.sh', { kind: 'all' }, env(repoPath()));
    expect(r.stdout).not.toContain('ERROR:');
    const data = JSON.parse(r.stdout);
    expect(data.status.size_bytes).toBe(4294967296);
    expect(data.rows[0]).toMatchObject({
      size_bytes: 4509715660, added_bytes: 39845888, added: '38.0 MiB',
      size_added: '4.2 GiB · added 38.0 MiB', files: '12 new, 3 changed, 480 unchanged',
    });
  });
});

describe('container rebuild: one implementation for every caller', () => {
  // A container with the settings an edit must preserve, in the shape the shared collector prints.
  const FACTS = lines([
    `ID "${'a'.repeat(64)}"`,
    'NAME "/web"',
    'IMAGE "nginx:1.2.3"',
    `IMGID sha256:${'2'.repeat(64)}`,
    'ENV "A=1"', 'ENV "B=a b"',
    'CMDJ ["-c","sleep 600"]',
    'EPJ ["sh"]',
    'CMD "-c"', 'CMD "sleep 600"',
    'EP "sh"',
    'LABEL "mine=1"',
    'PORT "127.0.0.1" "18080" "80/tcp"',
    'PORT "" "8443" "443/tcp"',
    'MNT "volume" "data" "/var/lib/docker/volumes/data/_data" "/data" true',
    'MNT "bind" null "/srv/app" "/app" false',
    'TMPFS "/run:size=10m"',
    'NETMODE "shop"',
    'NETN "shop"',
    'ALIAS "shop" "web1"',
    'RP "on-failure"',
    'RPN 3',
    'HOSTNAME "webhost"',
    'USER "1000:1000"',
    'WORKDIR "/srv"',
    'MEM 268435456',
    'NANO 500000000',
    'DNS "1.1.1.1"',
    'EXTRAHOST "db:10.0.0.2"',
    'LOGT "json-file"',
    'LOGO "max-size=1m"',
    'STOPSIG "SIGINT"',
    'STOPTO 7',
    'TTY true',
    'OPEN true',
    'INIT true',
    'RO true',
    'HEALTHJ {"Interval":30000000000,"Test":["CMD-SHELL","true"]}',
    'HKIND "CMD-SHELL"',
    'HARG "true"',
    'HINT 30000000000',
    'HTO <no value>',
    'HRET <no value>',
    'HSTART <no value>',
    'PRIV false',
    'PIDM ""',
    'IPCM "private"',
    'CAPADD "CAP_NET_ADMIN"',
    'CAPDROP "CAP_MKNOD"',
    'DEVICE "/dev/sda:/dev/xvda:rwm"',
    'SECOPT "no-new-privileges"',
    'SYSCTL "net.ipv4.ip_unprivileged_port_start=0"',
    'DCR "c 1:3 rwm"',
    'GPU -1',
    'ULIM "nofile" 1024 2048',
    'SHM 134217728',
    'OOM 0',
    'CGP ""',
    'RT "runc"',
    'SOPT "size=10G"',
    'CPUSET ""',
    'CPUSHARES 0',
    'PIDSLIM <no value>',
    'MEMRES 0',
    'UTS ""',
    'USERNS ""',
  ]);
  const IFACTS = lines([
    'ENV "PATH=/usr/bin"',
    'CMDJ ["/bin/sh"]',
    'EPJ null',
    'USER null',
    'WORKDIR "/"',
    'STOPSIG null',
    'HEALTHJ null',
  ]);

  const rebuildFake = () => {
    fs.writeFileSync(path.join(bin, 'facts.txt'), FACTS);
    fs.writeFileSync(path.join(bin, 'ifacts.txt'), IFACTS);
    fake(`
case "$1" in
  image) case "$*" in
    *'{{.Id}}'*) printf 'sha256:%s\\n' '${'3'.repeat(64)}' ;;
    *'{{$c := .Config}}'*) cat "${sp(path.join(bin, 'ifacts.txt'))}" ;;
    *) exit 0 ;;
  esac ;;
  inspect) case "$*" in
    *'{{$c := .Config}}{{$h := .HostConfig}}'*) cat "${sp(path.join(bin, 'facts.txt'))}" ;;
    *'{{.Config.Image}}'*) printf '%s\\n' 'nginx:1.2.3' ;;
    *'{{.Image}}'*) printf 'sha256:%s\\n' '${'2'.repeat(64)}' ;;
    *'State.Health'*) printf '%s\\n' 'true healthy' ;;
    *'{{.State.Running}}'*) printf '%s\\n' 'true' ;;
    *'web-bosun-old'*) exit 1 ;;
    *'{{.Id}}'*) printf '%s\\n' '${ID}' ;;
    *) exit 0 ;;
  esac ;;
  create) printf '%s\\n' '${NEW}' ;;
  volume) exit 0 ;;
  network) exit 0 ;;
  run) case "$*" in
    *' cat snapshot'*) printf '{"tags":["bosun:kind=container","bosun:container=web"]}\\n' ;;
    *'/bosun/meta/restore_map'*) printf 'web\\tvolume\\tdata\\t/data\\ttrue\\t/bosun/data/0-v1\\n' ;;
    *'/bosun/meta/pinned_map'*) printf 'web\\t-\\tnginx:1.2.3\\t1.2.3\\n' ;;
    *) exit 0 ;;
  esac ;;
  *) exit 0 ;;
esac`);
  };

  /** Run a `docker run -d` command text (what export_run prints) through the fake docker and return its arguments. */
  const runText = (text: string) => {
    fs.writeFileSync(log, '');
    const r = spawnSync('sh', ['-c', text], {
      cwd: bin, encoding: 'utf8',
      env: { ...process.env, PATH: `${bin}${path.delimiter}${process.env.PATH}`, LOG: log, HOME: home, BOSUN_IDENTITY_NO_AUTO: '1' },
    });
    expect(r.status, r.stderr).toBe(0);
    const call = dockerCalls().find((c) => c[0] === 'run');
    expect(call).toBeTruthy();
    return call!;
  };

  it.skipIf(!hasSh)('export_run, container_update and the pinned-image restore build the same command', () => {
    rebuildFake();
    const text = json('export_run.sh', { name: 'web' }).text as string;
    const fromExport = runText(text);

    rebuildFake();
    fs.writeFileSync(log, '');
    const update = out('container_update.sh', { name: 'web', health_timeout: '5' }, { BOSUN_UPDATE_POLL: '0' });
    expect(update.error).toBeNull();
    expect(update.done).toBe('updated web');
    const fromUpdate = dockerCalls().find((c) => c[0] === 'create')!;

    rebuildFake();
    fs.writeFileSync(log, '');
    const restore = out('backup_restore.sh', {
      mode: 'restore', kind: 'container', name: 'web', snapshot: 'c'.repeat(64),
      settings: 'pin_image=true\nrestore_mode=replace\nmode=restore',
    }, {
      BOSUN_SECRET_backup_repository: path.join(bin, 'repo'), BOSUN_SECRET_backup_password: 'pw',
    });
    expect(restore.error).toBeNull();
    const fromRestore = dockerCalls().find((c) => c[0] === 'create')!;

    // export_run prints `docker run -d`, container_update runs `docker create` with the rest.
    expect(fromUpdate.slice(1)).toEqual(fromExport.slice(2));
    // backup_restore asks the shared writer for `--name=web` (its own spelling); everything else is identical.
    const normalised = fromRestore.slice(1).flatMap((a) => (a === '--name=web' ? ['--name', 'web'] : [a]));
    expect(normalised).toEqual(fromUpdate.slice(1));
    expect(fromUpdate).toEqual(expect.arrayContaining([
      '--restart', 'on-failure:3', '--network', 'shop', '--network-alias', 'web1',
      '-p', '127.0.0.1:18080:80', '-p', '8443:443', '-v', 'data:/data', '-v', '/srv/app:/app:ro',
      '-e', 'A=1', '-e', 'B=a b', '--label', 'mine=1',
      '--health-cmd', 'true', '--health-interval', '30s',
      '--device', '/dev/sda:/dev/xvda:rwm', '--cap-add', 'NET_ADMIN', '--cap-drop', 'MKNOD', '--gpus', 'all',
      'nginx:1.2.3',
    ]));
  });
});

describe('settings made from app sources', () => {
  const create = (settings: string, allow: string) => out('container_create.sh', { settings, allow_risky: allow });
  const entries: Record<string, unknown>[] = JSON.parse(fs.readFileSync(path.join(process.cwd(), 'src/lib/app-sources/__fixtures__/community-apps.json'), 'utf8'));
  beforeEach(() => fake(`case "$1" in create) echo ${ID} ;; inspect) echo /web ;; esac`));

  // The converter and the script are two implementations of the same table: every real feed entry must pass the real parser,
  // and the converter's own risk list must agree with whether the script wants the elevated flag.
  for (const e of entries) {
    it.skipIf(!hasSh)(`the script accepts the settings of ${String(e.Name)} and agrees on whether it is elevated`, async () => {
      const { appToFill, fillToSettings, fromCommunityEntry } = await import('../app-sources');
      const r = appToFill(fromCommunityEntry(e), { includeRisky: true, name: 'app1' });
      const settings = fillToSettings(r.fill);
      const refused = create(settings, 'false');
      if (r.risks.length === 0) {
        expect(refused.error, settings).toBeNull();
        expect(refused.done).toMatch(/^created /);
      } else {
        expect(refused.error ?? '', settings).toContain('elevated');
        const allowed = create(settings, 'true');
        expect(allowed.error, settings).toBeNull();
        expect(allowed.done).toMatch(/^created /);
      }
    });
  }
});

// Unraid: a container made here has to show up in Unraid's own Docker tab as one it manages (label, template, update status).
describe('Unraid support in the container scripts', () => {
  const NAME = 'web';
  let ur: { env: Record<string, string>; templates: string; version: string; dm: string };
  beforeEach(() => {
    const templates = path.join(home, 'dockerMan', 'templates-user');
    const dm = path.join(home, 'dm');
    fs.mkdirSync(templates, { recursive: true });
    fs.mkdirSync(path.join(dm, 'include'), { recursive: true });
    fs.writeFileSync(path.join(dm, 'include', 'DockerClient.php'), '<?php');
    const version = path.join(home, 'unraid-version');
    fs.writeFileSync(version, 'version="7.4.1"\n');
    ur = { templates, version, dm, env: { BOSUN_UNRAID_VERSION_FILE: sp(version), BOSUN_UNRAID_TEMPLATES: sp(templates), BOSUN_UNRAID_DOCKERMAN: sp(dm), BOSUN_UNRAID_AUTOSTART: sp(path.join(home, 'unraid-autostart')), BOSUN_UNRAID_NOSUDO: '1' } };
  });
  const notUnraid = (): Record<string, string> => ({ ...ur.env, BOSUN_UNRAID_VERSION_FILE: sp(path.join(home, 'nope')) });
  /** Not Unraid, and on the service-account path (a stub sudo), so the test shows the same calls when it runs as root. */
  const notUnraidPriv = (): Record<string, string> => ({ ...priv(), BOSUN_UNRAID_VERSION_FILE: sp(path.join(home, 'nope')) });
  const tpl = () => path.join(ur.templates, `my-${NAME}.xml`);

  /** The container as Docker reports it for the template: one port, one bind mount, one variable, the labels, and an image with its own variable. */
  const unraidDocker = (extra = '', id = '') => `
case "$*" in
  'image inspect --format {{.Id}} '*) exit 0 ;;
  'create '*) echo ${ID} ;;
  'inspect --format {{.Name}} '*) echo /${NAME} ;;
  *'RestartPolicy.Name'*) echo "\${FAKE_POLICY:-unless-stopped}" ;;
  *'.Config.Image'*) printf 'nginx:1\\nbridge\\nfalse\\nsha256:img\\n' ;;
  *'PortBindings'*) printf 'P|80/tcp|8080\\nM|/data|rw|/mnt/user/appdata/web\\nE|TZ=Europe/Berlin\\n${id}E|PATH=/usr/bin\\nL|net.unraid.docker.managed|dockerman\\nL|net.unraid.docker.webui|http://[IP]:[PORT:80]/\\nL|net.unraid.docker.icon|http://x/i.png\\nL|org.example.note|a & b\\nL|maintainer|someone\\nL|bosun.own.id|11111111111111111111111111111111\\nL|bosun.own.owner|user:1\\nL|bosun.own.instance|inst1\\n' ;;
  'image inspect --format {{range .Config.Env}}'*) printf 'E|PATH=/usr/bin\\nL|maintainer|someone\\n' ;;
  'image inspect --format {{range .RepoDigests}}'*) echo 'nginx@sha256:abc123' ;;
esac
${extra}`;
  const createArgs = () => dockerCalls().find((c) => c[0] === 'create') ?? [];

  it.skipIf(!hasSh)('labels a new container as managed by Unraid and gives it a WebUI link from its first web port', () => {
    fake(unraidDocker());
    const r = parseScriptOutput(run('container_create.sh', { settings: `name=${NAME}\nimage=nginx:1\nport=8080:80`, allow_risky: 'false' }, ur.env).stdout);
    expect(r.done).toBe('created web');
    const args = createArgs();
    expect(args).toContain('--label=net.unraid.docker.managed=dockerman');
    expect(args).toContain('--label=net.unraid.docker.webui=http://[IP]:[PORT:80]/');
  });

  it.skipIf(!hasSh)('leaves the settings alone off Unraid, and respects labels and non-web ports on it', () => {
    fake(unraidDocker());
    run('container_create.sh', { settings: `name=${NAME}\nimage=nginx:1\nport=8080:80`, allow_risky: 'false' }, notUnraid());
    expect(createArgs().filter((a) => a.includes('net.unraid'))).toEqual([]);
    expect(fs.readdirSync(ur.templates)).toEqual([]);

    fs.writeFileSync(log, '');
    run('container_create.sh', { settings: `name=${NAME}\nimage=nginx:1\nport=8080:80\nlabel=net.unraid.docker.managed=composeman\nlabel=net.unraid.docker.webui=http://[IP]:[PORT:8080]/x`, allow_risky: 'false' }, ur.env);
    const labels = createArgs().filter((a) => a.includes('net.unraid'));
    expect(labels).toEqual(['--label=net.unraid.docker.managed=composeman', '--label=net.unraid.docker.webui=http://[IP]:[PORT:8080]/x']);

    fs.writeFileSync(log, '');
    run('container_create.sh', { settings: `name=${NAME}\nimage=postgres:16\nport=5432:5432`, allow_risky: 'false' }, ur.env);
    expect(createArgs().filter((a) => a.includes('net.unraid'))).toEqual(['--label=net.unraid.docker.managed=dockerman']);
  });

  it.skipIf(!hasSh)('turns the neutral app-source labels into Unraid\'s WebUI and icon labels on Unraid only', () => {
    fake(unraidDocker());
    const settings = `name=${NAME}\nimage=nginx:1\nport=8080:80\nlabel=bosun.webui=http://[IP]:[PORT:3001]/web\nlabel=bosun.icon=https://x.test/i.png`;
    run('container_create.sh', { settings, allow_risky: 'false' }, ur.env);
    const args = createArgs();
    expect(args.filter((a) => a.includes('docker.webui'))).toEqual(['--label=net.unraid.docker.webui=http://[IP]:[PORT:3001]/web']);
    expect(args).toContain('--label=net.unraid.docker.icon=https://x.test/i.png');
    expect(args).toContain('--label=bosun.webui=http://[IP]:[PORT:3001]/web');
    expect(args).toContain('--label=net.unraid.docker.managed=dockerman');

    // An Unraid label in the settings wins; off Unraid nothing is added.
    fs.writeFileSync(log, '');
    run('container_create.sh', { settings: `${settings}\nlabel=net.unraid.docker.webui=http://[IP]:[PORT:1]/\nlabel=net.unraid.docker.icon=https://own.test/o.png`, allow_risky: 'false' }, ur.env);
    expect(createArgs().filter((a) => a.includes('net.unraid.docker.webui') || a.includes('net.unraid.docker.icon'))).toEqual([
      '--label=net.unraid.docker.webui=http://[IP]:[PORT:1]/', '--label=net.unraid.docker.icon=https://own.test/o.png']);
    fs.writeFileSync(log, '');
    run('container_create.sh', { settings, allow_risky: 'false' }, notUnraid());
    expect(createArgs().filter((a) => a.includes('net.unraid'))).toEqual([]);
  });

  it.skipIf(!hasSh)('mirrors the restart policy into Unraid\'s autostart list: added for always/unless-stopped, removed otherwise, wait times kept', () => {
    fake(unraidDocker());
    const auto = path.join(home, 'unraid-autostart');
    const create = (policy: string) => run('container_create.sh', { settings: `name=${NAME}\nimage=nginx:1\nport=8080:80`, allow_risky: 'false' }, { ...ur.env, FAKE_POLICY: policy });
    create('unless-stopped');
    expect(fs.readFileSync(auto, 'utf8')).toBe(`${NAME}\n`);
    create('always');   // already there: not repeated
    expect(fs.readFileSync(auto, 'utf8')).toBe(`${NAME}\n`);
    fs.writeFileSync(auto, `other 30\n${NAME} 10\n`);   // an entry Unraid already has keeps its wait time
    create('unless-stopped');
    expect(fs.readFileSync(auto, 'utf8')).toBe(`other 30\n${NAME} 10\n`);
    create('no');       // no longer asks to be kept running: off the list, the others stay
    expect(fs.readFileSync(auto, 'utf8')).toBe('other 30\n');
    create('on-failure');
    expect(fs.readFileSync(auto, 'utf8')).toBe('other 30\n');
    create('unless-stopped');
    expect(fs.readFileSync(auto, 'utf8')).toBe(`other 30\n${NAME}\n`);
  });

  it.skipIf(!hasSh)('takes a removed container off the autostart list, and leaves the list alone off Unraid', () => {
    fake(unraidDocker());
    const auto = path.join(home, 'unraid-autostart');
    fs.writeFileSync(auto, `other\n${NAME} 5\nweb2\n`);
    run('container_remove.sh', { name: NAME, volumes: 'false' }, ur.env);
    expect(fs.readFileSync(auto, 'utf8')).toBe('other\nweb2\n');   // only that name; "web2" is another container

    fs.writeFileSync(auto, `${NAME}\n`);
    run('container_remove.sh', { name: NAME, volumes: 'false' }, notUnraid());
    expect(fs.readFileSync(auto, 'utf8')).toBe(`${NAME}\n`);
    fs.rmSync(auto);
    run('container_create.sh', { settings: `name=${NAME}\nimage=nginx:1\nport=8080:80`, allow_risky: 'false' }, notUnraid());
    expect(fs.existsSync(auto)).toBe(false);
  });

  it.skipIf(!hasSh)('removes the exact template of a removed container, even after Unraid rewrote it', () => {
    const docker = (exists: boolean) => `case "$*" in 'inspect --type container '*) exit ${exists ? 0 : 1} ;; esac`;
    fake(docker(false));
    fs.writeFileSync(tpl(), '<!-- bosun-managed template: written by Bosun -->\n<Container><Name>web</Name></Container>\n');
    run('container_remove.sh', { name: NAME, volumes: 'false' }, ur.env);
    expect(fs.existsSync(tpl())).toBe(false);

    // Unraid's own Docker tab rewrites the template without the Bosun marker; the file is still ours.
    fs.writeFileSync(tpl(), '<Container version="2"><Name>web</Name><Repository>nginx:1</Repository></Container>\n');
    run('container_remove.sh', { name: NAME, volumes: 'false' }, ur.env);
    expect(fs.existsSync(tpl())).toBe(false);
  });

  it.skipIf(!hasSh)("leaves a user's own template of another name alone, and never a live container's", () => {
    const docker = (exists: boolean) => `case "$*" in 'inspect --type container '*) exit ${exists ? 0 : 1} ;; esac`;
    fake(docker(false));
    const own = path.join(ur.templates, 'my-app.xml');
    fs.writeFileSync(own, '<Container><Name>app</Name></Container>\n');
    run('container_remove.sh', { name: 'cu-app', volumes: 'false' }, ur.env);
    expect(fs.existsSync(own)).toBe(true);
    expect(fs.existsSync(path.join(ur.templates, 'my-cu-app.xml'))).toBe(false);

    fake(docker(true));
    const live = path.join(ur.templates, 'my-live.xml');
    fs.writeFileSync(live, '<Container><Name>live</Name></Container>\n');
    run('container_remove.sh', { name: 'live', volumes: 'false' }, ur.env);
    expect(fs.existsSync(live)).toBe(true);
  });

  it.skipIf(!hasSh)('refuses a name with a slash instead of following it out of templates-user', () => {
    fake(`case "$*" in 'inspect --type container '*) exit 1 ;; esac`);
    fs.writeFileSync(tpl(), '<Container><Name>web</Name></Container>\n');
    const r = parseScriptOutput(run('container_remove.sh', { name: '../my-web', volumes: 'false' }, ur.env).stdout);
    expect(r.error).toBe('invalid container name');
    expect(fs.existsSync(tpl())).toBe(true);
  });

  /** `inspect.sh` for a container Unraid manages: its facts, the image's, and the label the script asks for first. */
  const fakeUnraidInspect = (facts: string[], managed = 'dockerman') => {
    fs.writeFileSync(path.join(bin, 'c.txt'), facts.join('\n') + '\n');
    fs.writeFileSync(path.join(bin, 'i.txt'), 'CMDJ null\n');
    fake(`case "$*" in
  *'unraid.docker.managed'*) echo '${managed}' ;;
  *) case "$1" in inspect) cat "${path.join(bin, 'c.txt')}" ;; image) cat "${path.join(bin, 'i.txt')}" ;; esac ;;
esac`);
  };
  const webFacts = (policy: string) => [`ID "${ID}"`, 'NAME "web"', 'IMAGE "nginx:1"', 'IMGID sha256:1', 'STATE "running"',
    'ENV "TZ=Europe/Berlin"', 'ENV "HOST_OS=Unraid"', 'ENV "HOST_HOSTNAME=Tower"', 'ENV "HOST_CONTAINERNAME=web"', 'ENV "MINE=1"',
    'NETMODE "bridge"', 'NETN "bridge"', `RP "${policy}"`, 'RPN 0', 'HOSTNAME "x"'];

  it.skipIf(!hasSh)('shows a container on Unraid\'s autostart list as kept running, whatever Docker\'s own policy says', () => {
    const auto = path.join(home, 'unraid-autostart');
    fakeUnraidInspect(webFacts('no'));
    fs.writeFileSync(auto, `other\n${NAME} 5\n`);
    expect(JSON.parse(run('inspect.sh', { name: NAME }, ur.env).stdout).settings.restart).toBe('unless-stopped');   // Unraid's own update leaves policy "no"
    fs.writeFileSync(auto, 'web2\n');
    expect(JSON.parse(run('inspect.sh', { name: NAME }, ur.env).stdout).settings.restart).toBe('no');               // not listed: as Docker says
    fs.writeFileSync(auto, `${NAME}\n`);
    expect(JSON.parse(run('inspect.sh', { name: NAME }, notUnraid()).stdout).settings.restart).toBe('no');          // not Unraid: untouched
    fakeUnraidInspect(webFacts('on-failure'));
    expect(JSON.parse(run('inspect.sh', { name: NAME }, ur.env).stdout).settings.restart).toBe('on-failure');       // only "no" is reinterpreted
  });

  it.skipIf(!hasSh)('shows the variables Unraid injects as read-only notes, not as editable settings, on containers Unraid manages', () => {
    fakeUnraidInspect(webFacts('no'));
    const j = JSON.parse(run('inspect.sh', { name: NAME }, ur.env).stdout);
    expect(j.settings.env).toEqual(['MINE=1']);
    expect(j.preserved).toEqual(['TZ=Europe/Berlin (set by Unraid)', 'HOST_OS=Unraid (set by Unraid)', 'HOST_HOSTNAME=Tower (set by Unraid)', 'HOST_CONTAINERNAME=web (set by Unraid)']);
    expect(j.preserved_text).toContain('TZ=Europe/Berlin (set by Unraid)');

    // not Unraid, or a container Unraid does not manage: the variables are the user's and stay editable
    for (const [env, managed] of [[notUnraid(), 'dockerman'], [ur.env, 'composeman'], [ur.env, '']] as const) {
      fakeUnraidInspect(webFacts('no'), managed);
      const k = JSON.parse(run('inspect.sh', { name: NAME }, env).stdout);
      expect(k.settings.env).toEqual(['TZ=Europe/Berlin', 'HOST_OS=Unraid', 'HOST_HOSTNAME=Tower', 'HOST_CONTAINERNAME=web', 'MINE=1']);
      expect(k.preserved).toEqual([]);
    }
  });

  /** The old container for `container_recreate.sh`: the token-prefixed facts, with the Unraid label and variables. */
  const recreateFake = (lines: string[]) => fake(`
case "$*" in
  *'$T :='*) tok=$(printf '%s' "$5" | sed -n 's/.*{{$T := "\\([^"]*\\)"}}.*/\\1/p'); ${['ID ' + ID, 'RUN true', 'IMG nginx:1', ...lines].map((l) => `printf '%s ${l}\\n' "$tok";`).join(' ')} ;;
  *'State.Running'*) echo 'true false' ;;
  'inspect --type container --format {{.Id}} web-bosun-old') exit 1 ;;
  *'RestartPolicy.Name'*) echo "\${FAKE_POLICY:-unless-stopped}" ;;
esac
case "$1" in create) echo ${NEW} ;; esac
exit 0`);
  const unraidOld = ['LBL net.unraid.docker.managed=dockerman', 'ENV TZ=Europe/Berlin', 'ENV HOST_OS=Unraid', 'ENV HOST_CONTAINERNAME=web', 'ENV MINE=1'];
  const recreateEnv = (settings: string, env = ur.env) => {
    run('container_recreate.sh', { name: NAME, settings, allow_risky: 'false' }, env);
    return (createArgs()).filter((a) => a.startsWith('--env='));
  };

  it.skipIf(!hasSh)('saving the form with restart "no" still takes the container off the list, and keeping the shown value keeps it', () => {
    const auto = path.join(home, 'unraid-autostart');
    recreateFake(unraidOld);
    fs.writeFileSync(auto, `${NAME} 5\n`);
    run('container_recreate.sh', { name: NAME, settings: `name=${NAME}\nimage=nginx:1\nrestart=unless-stopped`, allow_risky: 'false' }, ur.env);
    expect(fs.readFileSync(auto, 'utf8')).toBe(`${NAME} 5\n`);
    run('container_recreate.sh', { name: NAME, settings: `name=${NAME}\nimage=nginx:1\nrestart=no`, allow_risky: 'false' }, { ...ur.env, FAKE_POLICY: 'no' });   // the fake reports what the container now has
    expect(fs.readFileSync(auto, 'utf8')).toBe('');
  });

  it.skipIf(!hasSh)('a recreate carries the Unraid-injected variables over without saving them as settings, and not the user\'s own old ones', () => {
    recreateFake(unraidOld);
    expect(recreateEnv(`name=${NAME}\nimage=nginx:1\nenv=NEW=1`)).toEqual(['--env=NEW=1', '--env=TZ=Europe/Berlin', '--env=HOST_OS=Unraid', '--env=HOST_CONTAINERNAME=web']);
  });

  it.skipIf(!hasSh)('a recreate lets the settings override TZ, and renames HOST_CONTAINERNAME with the container', () => {
    recreateFake(unraidOld);
    fs.writeFileSync(log, '');
    expect(recreateEnv(`name=${NAME}\nimage=nginx:1\nenv=TZ=UTC`)).toEqual(['--env=TZ=UTC', '--env=HOST_OS=Unraid', '--env=HOST_CONTAINERNAME=web']);
    fs.writeFileSync(log, '');
    expect(recreateEnv(`name=web2\nimage=nginx:1`)).toContain('--env=HOST_CONTAINERNAME=web2');
  });

  it.skipIf(!hasSh)('a recreate copies nothing off Unraid, or from a container Unraid does not manage', () => {
    recreateFake(unraidOld);
    expect(recreateEnv(`name=${NAME}\nimage=nginx:1`, notUnraid())).toEqual(['--env=TZ=Europe/Berlin', '--env=HOST_OS=Unraid', '--env=HOST_CONTAINERNAME=web']);
    fs.writeFileSync(log, '');
    recreateFake(unraidOld.filter((l) => !l.startsWith('LBL')));
    expect(recreateEnv(`name=${NAME}\nimage=nginx:1`)).toEqual([]);
  });

  it.skipIf(!hasSh)('a recreate keeps the Unraid labels the settings leave out, lets given ones win, and adds none to other containers', () => {
    const labels = () => createArgs().filter((a) => a.startsWith('--label='));
    const old = [...unraidOld, 'LBL net.unraid.docker.webui=http://[IP]:[PORT:80]/', 'LBL net.unraid.docker.icon=https://x.test/i.png', 'LBL other=1'];
    recreateFake(old);
    run('container_recreate.sh', { name: NAME, settings: `name=${NAME}\nimage=nginx:1`, allow_risky: 'false' }, ur.env);
    expect(labels()).toEqual(['--label=net.unraid.docker.managed=dockerman', '--label=net.unraid.docker.webui=http://[IP]:[PORT:80]/', '--label=net.unraid.docker.icon=https://x.test/i.png']);
    fs.writeFileSync(log, '');
    run('container_recreate.sh', { name: NAME, settings: `name=${NAME}\nimage=nginx:1\nlabel=net.unraid.docker.webui=http://new/`, allow_risky: 'false' }, ur.env);
    expect(labels()).toEqual(['--label=net.unraid.docker.webui=http://new/', '--label=net.unraid.docker.managed=dockerman', '--label=net.unraid.docker.icon=https://x.test/i.png']);
    fs.writeFileSync(log, '');
    recreateFake(old.filter((l) => l !== 'LBL net.unraid.docker.managed=dockerman'));
    run('container_recreate.sh', { name: NAME, settings: `name=${NAME}\nimage=nginx:1`, allow_risky: 'false' }, ur.env);
    expect(labels()).toEqual([]);
  });

  it.skipIf(!hasSh)('does not tell Unraid a tag is up to date while another container still runs an older image of it', () => {
    fakeCmd('php', 'exit 0');
    const body = (others: string) => `
case "$*" in
  'inspect --type container --format {{.Config.Image}} web') echo nginx:1 ;;
  'inspect --type container --format {{.Image}} web') echo sha256:cur ;;
  'inspect --type container --format {{.State.Running}} web') echo true ;;
  'image inspect --format {{.Id}} nginx:1') echo sha256:cur ;;
  'image inspect --format {{range .RepoDigests}}'*) echo 'nginx@sha256:abc123' ;;
  'ps -aq') printf 'c1\\nc2\\nc3\\nc4\\n' ;;
  'inspect --type container --format {{.Name}} {{.Config.Image}} {{.Image}} c1') echo '/web nginx:1 sha256:cur' ;;
  'inspect --type container --format {{.Name}} {{.Config.Image}} {{.Image}} c2') echo '/web3 docker.io/library/nginx:1 sha256:cur' ;;
  'inspect --type container --format {{.Name}} {{.Config.Image}} {{.Image}} c3') echo '/db postgres:16 sha256:other' ;;
  'inspect --type container --format {{.Name}} {{.Config.Image}} {{.Image}} c4') echo '${others}' ;;
esac`;
    // a leftover <name>-bosun-old and containers on other images or already current do not hold it back
    fake(body('/web-bosun-old nginx:1 sha256:older'));
    let r = parseScriptOutput(run('container_update.sh', { name: NAME, health_timeout: '0' }, ur.env).stdout);
    expect(r.done).toBe('already up to date: web');
    expect(calls().some((c) => c[0] === 'php')).toBe(true);

    fs.writeFileSync(log, '');
    fake(body('/web2 nginx:1 sha256:older'));
    r = parseScriptOutput(run('container_update.sh', { name: NAME, health_timeout: '0' }, ur.env).stdout);
    expect(r.done).toBe('already up to date: web');
    expect(calls().some((c) => c[0] === 'php')).toBe(false);
    expect(r.steps.join('\n')).toContain("Left Unraid's update status for nginx:1 as it is: web2 still run an older image");
  });

  it.skipIf(!hasSh)('writes the Unraid template from what Docker reports, without the image\'s own variables and labels', () => {
    fake(unraidDocker());
    run('container_create.sh', { settings: `name=${NAME}\nimage=nginx:1\nport=8080:80`, allow_risky: 'false' }, ur.env);
    const xml = fs.readFileSync(tpl(), 'utf8');
    expect(xml).toContain('bosun-managed template');
    expect(xml).toContain('<Name>web</Name>');
    expect(xml).toContain('<Repository>nginx:1</Repository>');
    expect(xml).toContain('<Network>bridge</Network>');
    expect(xml).toContain('<WebUI>http://[IP]:[PORT:80]/</WebUI>');
    expect(xml).toContain('<Icon>http://x/i.png</Icon>');
    expect(xml).toContain('Type="Port" Display="always" Required="false" Mask="false">8080</Config>');
    expect(xml).toContain('Target="/data"');
    expect(xml).toContain('>/mnt/user/appdata/web</Config>');
    expect(xml).toContain('Target="TZ"');
    expect(xml).toContain('>Europe/Berlin</Config>');
    expect(xml).not.toContain('PATH');
    expect(xml).not.toContain('maintainer');
    expect(xml).not.toContain('net.unraid.docker.managed');
    expect(xml).toContain('>a &amp; b</Config>');
    // Every bosun.* label becomes a hidden Label row, so Unraid's own recreate keeps bosun.own.* on the container.
    for (const [name, value] of [['bosun.own.id', '1'.repeat(32)], ['bosun.own.owner', 'user:1'], ['bosun.own.instance', 'inst1']]) {
      expect(xml).toContain(`<Config Name="${name}" Target="${name}" Default="" Mode="" Description="" Type="Label" Display="advanced-hide" Required="false" Mask="false">${value}</Config>`);
    }
  });

  it.skipIf(!hasSh)('adds the environment Unraid puts into its own containers, unless the settings name it', () => {
    const env = { ...ur.env, BOSUN_UNRAID_HOSTNAME: 'tower', BOSUN_UNRAID_TZ: 'Europe/Berlin' };
    fake(unraidDocker());
    run('container_create.sh', { settings: `name=${NAME}\nimage=nginx:1\nport=8080:80`, allow_risky: 'false' }, env);
    let args = createArgs();
    expect(args).toContain('--env=TZ=Europe/Berlin');
    expect(args).toContain('--env=HOST_OS=Unraid');
    expect(args).toContain('--env=HOST_HOSTNAME=tower');
    expect(args).toContain('--env=HOST_CONTAINERNAME=web');

    fs.writeFileSync(log, '');
    fake(unraidDocker());
    run('container_create.sh', { settings: `name=${NAME}\nimage=nginx:1\nenv=TZ=UTC\nenv=HOST_OS=Other`, allow_risky: 'false' }, env);
    args = createArgs();
    expect(args).toContain('--env=TZ=UTC');
    expect(args).toContain('--env=HOST_OS=Other');
    expect(args).not.toContain('--env=TZ=Europe/Berlin');
    expect(args).not.toContain('--env=HOST_OS=Unraid');
    expect(args).toContain('--env=HOST_HOSTNAME=tower');

    fs.writeFileSync(log, '');
    fake(unraidDocker());
    run('container_create.sh', { settings: `name=${NAME}\nimage=nginx:1`, allow_risky: 'false' }, notUnraid());
    args = createArgs();
    expect(args.some((a) => /^--env=(TZ|HOST_OS|HOST_HOSTNAME|HOST_CONTAINERNAME)=/.test(a))).toBe(false);
  });

  it.skipIf(!hasSh)('creates a missing /mnt bind source as nobody:users 0777, only the folders it made, and warns for a file', () => {
    fakeSudo();
    fake(unraidDocker());
    const mnt = fs.mkdtempSync(path.join(home, 'mnt-'));
    const appdata = path.join(mnt, 'mnt/user/appdata');
    const keep = path.join(appdata, 'keep');
    fs.mkdirSync(keep, { recursive: true });
    fs.chmodSync(keep, 0o755);
    const settings = [
      `name=${NAME}`, 'image=nginx:1', 'volume=/mnt/user/appdata/keep:/keep',
      'volume=/mnt/user/appdata/web:/data', 'volume=/mnt/user/appdata/web/config.json:/config.json',
      'volume=/mnt/user/isos:/isos:ro',
    ].join('\n');
    const r = parseScriptOutput(run('container_create.sh', { settings, allow_risky: 'false' }, priv({ BOSUN_UNRAID_MNT_ROOT: sp(mnt) })).stdout);
    expect(r.done).toBe('created web');
    const lines = sudoCalls();
    const web = path.join(mnt, 'mnt/user/appdata/web');
    const isos = path.join(mnt, 'mnt/user/isos');
    expect(lines).toContain(`SUDO -n mkdir -p ${sp(web)}`);
    expect(lines).toContain(`SUDO -n mkdir -p ${sp(isos)}`);
    expect(lines).toContain(`SUDO -n chown nobody:users ${sp(web)}`);
    expect(lines).toContain(`SUDO -n chmod 0777 ${sp(web)}`);
    expect(lines).toContain(`SUDO -n chown nobody:users ${sp(isos)}`);
    expect(lines.some((l) => l.includes(`${sp(appdata)} `))).toBe(false);
    expect(lines.some((l) => l.includes(`${sp(keep)}`))).toBe(false);
    expect(fs.statSync(web).mode & 0o777).toBe(0o777);
    expect(fs.statSync(keep).mode & 0o777).toBe(0o755);
    // a source that names a file gets its parent, never a folder with the file's name
    expect(fs.existsSync(path.join(web, 'config.json'))).toBe(false);
    expect(r.steps.join('\n')).toContain('host file /mnt/user/appdata/web/config.json does not exist; the container may fail to start');
  });

  it.skipIf(!hasSh)('creates a /mnt bind source that ends in a slash as nobody:users 0777', () => {
    fakeSudo();
    fake(unraidDocker());
    const mnt = fs.mkdtempSync(path.join(home, 'mnt-'));
    const db = path.join(mnt, 'mnt/user/appdata/redis/db');
    const dozzle = path.join(mnt, 'mnt/user/appdata/dozzle');
    const r = parseScriptOutput(run('container_create.sh', {
      settings: [
        `name=${NAME}`, 'image=nginx:1',
        'volume=/mnt/user/appdata/redis/db/:/data',
        'volume=/mnt/user/appdata/dozzle/:/data2',
      ].join('\n'), allow_risky: 'false',
    }, priv({ BOSUN_UNRAID_MNT_ROOT: sp(mnt) })).stdout);
    expect(r.done).toBe('created web');
    expect(sudoCalls()).toContain(`SUDO -n mkdir -p ${sp(db)}`);
    expect(sudoCalls()).toContain(`SUDO -n chown nobody:users ${sp(db)}`);
    expect(sudoCalls()).toContain(`SUDO -n chmod 0777 ${sp(db)}`);
    expect(sudoCalls()).toContain(`SUDO -n chown nobody:users ${sp(dozzle)}`);
    expect(fs.statSync(db).mode & 0o777).toBe(0o777);
    expect(r.steps.join('\n')).toContain('Created the host folder /mnt/user/appdata/redis/db');
    expect(r.steps.join('\n')).toContain('Created the host folder /mnt/user/appdata/dozzle');
  });

  it.skipIf(!hasSh)('reports the reason, not the help hint, when docker create fails', () => {
    fake(`
case "$*" in
  'image inspect --format {{.Id}} '*) exit 0 ;;
  'create '*) printf "docker: network-scoped aliases are only supported for user-defined networks.\\nSee 'docker create --help'.\\n" >&2; exit 1 ;;
esac`);
    const r = parseScriptOutput(run('container_create.sh', { settings: `name=${NAME}\nimage=nginx:1\nnetwork_alias=x`, allow_risky: 'false' }, notUnraid()).stdout);
    expect(r.error).toBe('creating the container failed: docker: network-scoped aliases are only supported for user-defined networks.');
    fake(`
case "$*" in
  'image inspect --format {{.Id}} '*) exit 0 ;;
  'create '*) printf "See 'docker create --help'.\\n" >&2; exit 1 ;;
esac`);
    const hint = parseScriptOutput(run('container_create.sh', { settings: `name=${NAME}\nimage=nginx:1`, allow_risky: 'false' }, notUnraid()).stdout);
    expect(hint.error).toBe("creating the container failed: See 'docker create --help'.");
  });

  it.skipIf(!hasSh)('gives a new bind folder on Linux to the numeric user the container runs as', () => {
    fakeSudo();
    fake(unraidDocker());
    fs.writeFileSync(path.join(bin, 'chown'), '#!/bin/sh\nexit 0\n', { mode: 0o755 });
    const root = fs.mkdtempSync(path.join(home, 'linux-'));
    const settings = (user: string, env = '') => [`name=${NAME}`, 'image=nginx:1', user, env, `volume=${sp(root)}/app/data:/data`].filter(Boolean).join('\n');
    const dir = path.join(root, 'app', 'data');
    let r = parseScriptOutput(run('container_create.sh', { settings: settings('user=99:100'), allow_risky: 'false' }, notUnraidPriv()).stdout);
    expect(r.done).toBe('created web');
    expect(sudoCalls()).toContain(`SUDO -n mkdir -p ${sp(dir)}`);
    expect(sudoCalls()).toContain(`SUDO -n chown 99:100 ${sp(dir)}`);
    expect(sudoCalls()).toContain(`SUDO -n chmod 0755 ${sp(dir)}`);
    expect(r.steps.join('\n')).toContain(`Created the host folder ${dir} for user 99:100`);

    fs.rmSync(path.join(root, 'app'), { recursive: true, force: true });
    fs.writeFileSync(sudoFile(), '');
    r = parseScriptOutput(run('container_create.sh', { settings: settings('user=99'), allow_risky: 'false' }, notUnraidPriv()).stdout);
    expect(sudoCalls()).toContain(`SUDO -n chown 99:99 ${sp(dir)}`);

    fs.rmSync(path.join(root, 'app'), { recursive: true, force: true });
    fs.writeFileSync(sudoFile(), '');
    r = parseScriptOutput(run('container_create.sh', { settings: settings('', 'env=PUID=1000\nenv=PGID=1001'), allow_risky: 'false' }, notUnraidPriv()).stdout);
    expect(sudoCalls()).toContain(`SUDO -n chown 1000:1001 ${sp(dir)}`);
  });

  it.skipIf(!hasSh)('gives only the deepest new Linux folder to the container user, not the shared parents', () => {
    fakeSudo();
    fake(unraidDocker());
    fs.writeFileSync(path.join(bin, 'chown'), '#!/bin/sh\nexit 0\n', { mode: 0o755 });
    const root = fs.mkdtempSync(path.join(home, 'linux-'));
    const appdata = path.join(root, 'appdata');
    const dir = path.join(appdata, 'x', 'data');
    const r = parseScriptOutput(run('container_create.sh', {
      settings: [`name=${NAME}`, 'image=nginx:1', 'user=99:100', `volume=${sp(dir)}:/data`].join('\n'),
      allow_risky: 'false',
    }, notUnraidPriv()).stdout);
    expect(r.done).toBe('created web');
    expect(sudoCalls().filter((l) => l.startsWith('SUDO -n chown'))).toEqual([`SUDO -n chown 99:100 ${sp(dir)}`]);
    expect(sudoCalls().filter((l) => l.startsWith('SUDO -n chmod'))).toEqual([`SUDO -n chmod 0755 ${sp(dir)}`]);
    expect(sudoCalls()).not.toContain(`SUDO -n chown 99:100 ${sp(appdata)}`);
    expect(sudoCalls()).not.toContain(`SUDO -n chown 99:100 ${sp(path.join(appdata, 'x'))}`);
    expect(fs.statSync(appdata).mode & 0o777).toBe(0o755);
    expect(fs.statSync(path.join(appdata, 'x')).mode & 0o777).toBe(0o755);
  });

  it.skipIf(!hasSh)('gives a new Linux folder to the image user the container runs as, resolved with docker run', () => {
    fakeSudo();
    fs.writeFileSync(path.join(bin, 'chown'), '#!/bin/sh\nexit 0\n', { mode: 0o755 });
    const ownerDocker = (cfg: string, uidOut: string, gidOut: string, fail = false) => `
case "$*" in
  'image inspect --format {{.Id}} '*) exit 0 ;;
  'image inspect --format {{.Config.User}} '*) printf '%s\\n' '${cfg}' ;;
  *'--entrypoint id'*' -u') ${fail ? 'exit 1' : `printf '%s\\n' '${uidOut}'`} ;;
  *'--entrypoint id'*' -g') ${fail ? 'exit 1' : `printf '%s\\n' '${gidOut}'`} ;;
  'create '*) echo ${ID} ;;
  'inspect --format {{.Name}} '*) echo /${NAME} ;;
esac`;
    const root = fs.mkdtempSync(path.join(home, 'linux-'));
    const dir = path.join(root, 'appdata', 'filebrowser');
    const settings = (extra = '') => [`name=${NAME}`, 'image=filebrowser/filebrowser', extra, `volume=${sp(dir)}:/config`].filter(Boolean).join('\n');

    // the image names its user (filebrowser: Config.User "user"); the container runs as uid/gid 1000
    fake(ownerDocker('user', '1000', '1000'));
    let r = parseScriptOutput(run('container_create.sh', { settings: settings(), allow_risky: 'false' }, notUnraidPriv()).stdout);
    expect(r.done).toBe('created web');
    expect(dockerCalls().map((c) => c.join(' '))).toContain('run --rm --network none --entrypoint id --user user filebrowser/filebrowser -u');
    expect(sudoCalls()).toContain(`SUDO -n chown 1000:1000 ${sp(dir)}`);
    expect(r.steps.join('\n')).toContain(`Created the host folder ${dir} for user 1000:1000`);

    // a settings user name is used instead of the image's
    fs.rmSync(path.join(root, 'appdata'), { recursive: true, force: true });
    fs.writeFileSync(sudoFile(), '');
    fs.writeFileSync(log, '');
    fake(ownerDocker('user', '1001', '1001'));
    r = parseScriptOutput(run('container_create.sh', { settings: settings('user=app'), allow_risky: 'false' }, notUnraidPriv()).stdout);
    expect(dockerCalls().map((c) => c.join(' '))).toContain('run --rm --network none --entrypoint id --user app filebrowser/filebrowser -u');
    expect(sudoCalls()).toContain(`SUDO -n chown 1001:1001 ${sp(dir)}`);

    // a numeric Config.User is used as it is, without running anything
    fs.rmSync(path.join(root, 'appdata'), { recursive: true, force: true });
    fs.writeFileSync(sudoFile(), '');
    fs.writeFileSync(log, '');
    fake(ownerDocker('1000', '', ''));
    r = parseScriptOutput(run('container_create.sh', { settings: settings(), allow_risky: 'false' }, notUnraidPriv()).stdout);
    expect(dockerCalls().some((c) => c[0] === 'run')).toBe(false);
    expect(sudoCalls()).toContain(`SUDO -n chown 1000:1000 ${sp(dir)}`);

    // root changes nothing
    fs.rmSync(path.join(root, 'appdata'), { recursive: true, force: true });
    fs.writeFileSync(sudoFile(), '');
    fake(ownerDocker('0', '', ''));
    r = parseScriptOutput(run('container_create.sh', { settings: settings(), allow_risky: 'false' }, notUnraidPriv()).stdout);
    expect(sudoCalls().some((l) => l.includes('mkdir'))).toBe(false);
    expect(fs.existsSync(path.join(root, 'appdata'))).toBe(false);

    // a failed lookup leaves the folder to Docker, with one step line
    fs.writeFileSync(sudoFile(), '');
    fake(ownerDocker('user', '', '', true));
    r = parseScriptOutput(run('container_create.sh', { settings: settings(), allow_risky: 'false' }, notUnraidPriv()).stdout);
    expect(r.done).toBe('created web');
    expect(sudoCalls().some((l) => l.includes('mkdir'))).toBe(false);
    expect(fs.existsSync(path.join(root, 'appdata'))).toBe(false);
    expect(r.steps.join('\n')).toContain(`Could not find the user the container runs as; the host folder ${dir} stays root:root`);
  });

  it.skipIf(!hasSh)('leaves an existing folder alone on Linux, and creates nothing for a name-only user', () => {
    fakeSudo();
    fake(unraidDocker());
    fs.writeFileSync(path.join(bin, 'chown'), '#!/bin/sh\nexit 0\n', { mode: 0o755 });
    const root = fs.mkdtempSync(path.join(home, 'linux-'));
    const dir = path.join(root, 'app', 'data');
    const missing = path.join(root, 'app', 'new');
    fs.mkdirSync(dir, { recursive: true });
    fs.chmodSync(dir, 0o755);
    const r = parseScriptOutput(run('container_create.sh', {
      settings: [`name=${NAME}`, 'image=nginx:1', 'user=app', `volume=${sp(dir)}:/data`, `volume=${sp(missing)}:/new`].join('\n'),
      allow_risky: 'false',
    }, notUnraidPriv()).stdout);
    expect(r.done).toBe('created web');
    expect(sudoCalls().some((l) => l.includes('chown'))).toBe(false);
    expect(sudoCalls().some((l) => l.includes('mkdir'))).toBe(false);
    expect(fs.statSync(dir).mode & 0o777).toBe(0o755);
    expect(fs.existsSync(missing)).toBe(false);
  });

  it.skipIf(!hasSh)('makes only the parent of a Linux file source, never a folder with the file name', () => {
    fakeSudo();
    fake(unraidDocker());
    fs.writeFileSync(path.join(bin, 'chown'), '#!/bin/sh\nexit 0\n', { mode: 0o755 });
    const root = fs.mkdtempSync(path.join(home, 'linux-'));
    const file = path.join(root, 'app', 'config.json');
    const r = parseScriptOutput(run('container_create.sh', {
      settings: [`name=${NAME}`, 'image=nginx:1', 'user=99:100', `volume=${sp(file)}:/config.json`].join('\n'),
      allow_risky: 'false',
    }, notUnraidPriv()).stdout);
    expect(r.done).toBe('created web');
    expect(fs.existsSync(path.join(root, 'app'))).toBe(true);
    expect(fs.existsSync(file)).toBe(false);
    expect(sudoCalls()).toContain(`SUDO -n chown 99:100 ${sp(path.join(root, 'app'))}`);
    expect(r.steps.join('\n')).toContain(`host file ${file} does not exist; the container may fail to start`);
  });

  it.skipIf(!hasSh)('does not create host folders off Unraid', () => {
    fakeSudo();
    fake(unraidDocker());
    const mnt = fs.mkdtempSync(path.join(home, 'mnt-'));
    fs.mkdirSync(path.join(mnt, 'mnt/user'), { recursive: true });
    run('container_create.sh', { settings: `name=${NAME}\nimage=nginx:1\nvolume=/mnt/user/appdata/web:/data`, allow_risky: 'false' },
      { ...notUnraid(), BOSUN_UNRAID_MNT_ROOT: sp(mnt) });
    expect(sudoCalls().some((l) => l.includes('mkdir'))).toBe(false);
    expect(fs.existsSync(path.join(mnt, 'mnt/user/appdata/web'))).toBe(false);
  });

  it.skipIf(!hasSh)('writes a Community Apps style template with its registry, support, overview, category and row names', () => {
    const labels = [
      'bosun.webui=http://[IP]:[PORT:3001]/', 'bosun.icon=https://x/i.png',
      'bosun.registry=https://hub.docker.com/r/louislam/uptime-kuma',
      'bosun.support=https://github.com/louislam/uptime-kuma',
      'bosun.overview=A fancy monitoring tool.',
      'bosun.category=Tools: Monitoring',
      'bosun.template.url=https://raw.githubusercontent.com/x/uptime-kuma.xml',
      'bosun.port.3001.name=WebUI Port', 'bosun.port.3001.default=3001', 'bosun.port.3001.desc=The web interface.',
      'bosun.path./app/data.name=Appdata', 'bosun.path./app/data.default=/mnt/user/appdata/uptimekuma',
      'bosun.env.UPTIME_KUMA_PORT.name=WebUI Port', 'bosun.env.UPTIME_KUMA_PORT.default=3001',
    ];
    const labelRows = labels.map((l) => `L|${l.replace('=', '|')}`).join('\n');
    fake(`
case "$*" in
  'image inspect --format {{.Id}} '*) exit 0 ;;
  'create '*) echo ${ID} ;;
  'inspect --format {{.Name}} '*) echo /${NAME} ;;
  *'RestartPolicy.Name'*) echo unless-stopped ;;
  *'.Config.Image'*) printf 'louislam/uptime-kuma:1\\nbridge\\nfalse\\nsha256:img\\n' ;;
  *'PortBindings'*) printf 'P|3001/tcp|3001\\nM|/app/data|rw|/mnt/user/appdata/uptimekuma\\nE|UPTIME_KUMA_PORT=3001\\nE|TZ=Europe/Berlin\\nE|HOST_OS=Unraid\\nE|HOST_HOSTNAME=tower\\nE|HOST_CONTAINERNAME=web\\n${labelRows}\\n' ;;
  'image inspect --format {{range .Config.Env}}'*) printf 'E|PATH=/usr/bin\\n' ;;
esac`);
    run('container_create.sh', { settings: `name=${NAME}\nimage=louislam/uptime-kuma:1\nport=3001:3001\nvolume=/mnt/user/appdata/uptimekuma:/app/data`, allow_risky: 'false' },
      { ...ur.env, BOSUN_UNRAID_HOSTNAME: 'tower', BOSUN_UNRAID_TZ: 'Europe/Berlin' });
    const xml = fs.readFileSync(tpl(), 'utf8');
    expect(xml).toContain('<Registry>https://hub.docker.com/r/louislam/uptime-kuma</Registry>');
    expect(xml).toContain('<Support>https://github.com/louislam/uptime-kuma</Support>');
    expect(xml).toContain('<Overview>A fancy monitoring tool.</Overview>');
    expect(xml).toContain('<Category>Tools: Monitoring:</Category>');
    expect(xml).toContain('<TemplateURL>https://raw.githubusercontent.com/x/uptime-kuma.xml</TemplateURL>');
    expect(xml).toContain('<Config Name="WebUI Port" Target="3001" Default="3001" Mode="tcp" Description="The web interface." Type="Port" Display="always" Required="false" Mask="false">3001</Config>');
    expect(xml).toContain('<Config Name="Appdata" Target="/app/data" Default="/mnt/user/appdata/uptimekuma" Mode="rw" Description="" Type="Path" Display="always" Required="false" Mask="false">/mnt/user/appdata/uptimekuma</Config>');
    expect(xml).toContain('<Config Name="WebUI Port" Target="UPTIME_KUMA_PORT" Default="3001" Mode="" Description="" Type="Variable" Display="always" Required="false" Mask="false">3001</Config>');
    expect(xml).toContain('Type="Label" Display="advanced-hide" Required="false" Mask="false">A fancy monitoring tool.</Config>');
    expect(xml).not.toMatch(/Type="Label" Display="always"[^>]*>https:\/\/github\.com\/louislam/);
    // Unraid's own injected variables stay in the advanced view; the app's metadata labels are hidden even there
    expect(xml).toContain('<Config Name="TZ" Target="TZ" Default="" Mode="" Description="" Type="Variable" Display="advanced"');
    expect(xml).toContain('<Config Name="HOST_OS" Target="HOST_OS"');
    expect(xml).not.toContain('net.unraid.docker.managed');
  });

  it.skipIf(!hasSh)('writes PUID/PGID/UMASK and the identity labels into the Unraid template', () => {
    fake(unraidDocker('', 'E|PUID=99\\nE|PGID=100\\nE|UMASK=002\\nL|bosun.identity.uid|99\\nL|bosun.identity.gid|100\\nL|bosun.identity.umask|002\\nL|bosun.identity.mode|env\\nL|bosun.identity.preset|unraid\\n'));
    run('container_create.sh', { settings: `name=${NAME}\nimage=nginx:1\nidentity_preset=unraid`, allow_risky: 'false' }, ur.env);
    const xml = fs.readFileSync(tpl(), 'utf8');
    for (const [k, v] of [['PUID', '99'], ['PGID', '100'], ['UMASK', '002'], ['bosun.identity.uid', '99'], ['bosun.identity.preset', 'unraid']]) {
      expect(xml).toContain(`Target="${k}"`);
      expect(xml).toContain(`>${v}</Config>`);
    }
  });

  it.skipIf(!hasSh)('never overwrites a template Unraid or the user made, but refreshes its own', () => {
    fake(unraidDocker());
    fs.writeFileSync(tpl(), '<Container><Name>web</Name><!-- by hand --></Container>');
    const r = parseScriptOutput(run('container_create.sh', { settings: `name=${NAME}\nimage=nginx:1`, allow_risky: 'false' }, ur.env).stdout);
    expect(r.done).toBe('created web');
    expect(fs.readFileSync(tpl(), 'utf8')).toContain('by hand');
    fs.writeFileSync(tpl(), '<!-- bosun-managed template --><Container><Name>web</Name><Repository>old</Repository></Container>');
    run('container_create.sh', { settings: `name=${NAME}\nimage=nginx:1`, allow_risky: 'false' }, ur.env);
    expect(fs.readFileSync(tpl(), 'utf8')).toContain('<Repository>nginx:1</Repository>');
  });

  it.skipIf(!hasSh)('removes only the template it wrote when the container is removed', () => {
    const gone = `case "$*" in 'inspect --type container '*) exit 1 ;; *) exit 0 ;; esac`;
    fake(gone);
    fs.writeFileSync(tpl(), '<!-- bosun-managed template -->');
    run('container_remove.sh', { name: NAME, volumes: 'false' }, ur.env);
    expect(fs.existsSync(tpl())).toBe(false);
    // Unraid's own Docker tab rewrote the template (no marker): the file is still the one Bosun made for this name.
    fs.writeFileSync(tpl(), '<Container/>');
    run('container_remove.sh', { name: NAME, volumes: 'false' }, ur.env);
    expect(fs.existsSync(tpl())).toBe(false);
    // Another container's template is never touched.
    const other = path.join(ur.templates, 'my-other.xml');
    fs.writeFileSync(other, '<Container/>');
    run('container_remove.sh', { name: NAME, volumes: 'false' }, ur.env);
    expect(fs.existsSync(other)).toBe(true);
    fs.unlinkSync(other);
  });

  it.skipIf(!hasSh)('tells Unraid the new digest after an update, and only on Unraid', () => {
    fakeCmd('php', 'exit 0');
    const body = `
case "$*" in
  'inspect --type container --format {{.Config.Image}} web') echo nginx:1 ;;
  'inspect --type container --format {{.Image}} web') echo sha256:old ;;
  'inspect --type container --format {{.State.Running}} web') echo true ;;
  'image inspect --format {{.Id}} nginx:1') echo sha256:old ;;
  'image inspect --format {{range .RepoDigests}}'*) echo 'nginx@sha256:abc123' ;;
esac`;
    fake(body);
    const r = parseScriptOutput(run('container_update.sh', { name: NAME, health_timeout: '0' }, ur.env).stdout);
    expect(r.done).toBe('already up to date: web');
    const php = calls().find((c) => c[0] === 'php') ?? [];
    expect(php.slice(-3)).toEqual([sp(path.join(ur.dm, 'include', 'DockerClient.php')), 'nginx:1', 'sha256:abc123']);

    fs.writeFileSync(log, '');
    fake(body);
    run('container_update.sh', { name: NAME, health_timeout: '0' }, notUnraid());
    expect(calls().some((c) => c[0] === 'php')).toBe(false);
  });

  // The service account has no read access to /boot or /var/lib/docker/unraid-*, so every privileged step runs through
  // `sudo -n`. A stub `sudo` first on the PATH records each call and runs it, which shows the elevated path on a host where
  // the tests run as root (CI) as well as one where they do not.
  const sudoFile = () => path.join(bin, 'sudo.log');
  const fakeSudo = (fail = false) => {
    fs.writeFileSync(sudoFile(), '');
    fs.writeFileSync(path.join(bin, 'sudo'), `#!/bin/sh
{ printf 'SUDO'; for a in "$@"; do printf ' %s' "$a"; done; printf '\\n'; } >> "${sp(sudoFile())}"
${fail ? 'exit 1' : `[ "$1" = "-n" ] && shift
exec "$@"`}
`, { mode: 0o755 });
  };
  const sudoCalls = () => fs.readFileSync(sudoFile(), 'utf8').split('\n').filter((l) => l && l !== 'SUDO -n true');
  /** The service-account environment: BOSUN_UNRAID_PRIV takes the sudo path even when the tests themselves run as root. */
  const priv = (extra: Record<string, string> = {}) => {
    const e: Record<string, string> = { ...ur.env, BOSUN_UNRAID_PRIV: '1', ...extra };
    delete e.BOSUN_UNRAID_NOSUDO;
    return e;
  };

  it.skipIf(!hasSh)('writes the template and the autostart entry through sudo, keeping the list\'s owner and mode', () => {
    fakeSudo();
    fake(unraidDocker());
    const auto = path.join(home, 'unraid-autostart');
    fs.writeFileSync(auto, 'other 30\n');
    fs.chmodSync(auto, 0o640);
    const before = fs.statSync(auto);
    const r = parseScriptOutput(run('container_create.sh', { settings: `name=${NAME}\nimage=nginx:1\nport=8080:80`, allow_risky: 'false' }, priv({ FAKE_POLICY: 'unless-stopped' })).stdout);
    expect(r.done).toBe('created web');
    expect(createArgs()).toContain('--label=net.unraid.docker.managed=dockerman');
    // the template: written to a temporary file in its own directory, then renamed, both by root
    const lines = sudoCalls();
    expect(lines).toContain(`SUDO -n test -f ${sp(tpl())}`);
    expect(lines.some((l) => l.startsWith('SUDO -n cp ') && l.endsWith(`${sp(tpl())}.tmp`))).toBe(true);
    expect(lines).toContain(`SUDO -n mv ${sp(tpl())}.tmp ${sp(tpl())}`);
    expect(fs.readFileSync(tpl(), 'utf8')).toContain('<Name>web</Name>');
    // the autostart list: rewritten in place through `sh -c`, so its owner and mode stay
    expect(lines).toContain(`SUDO -n sh -c cat > "$1" sh ${sp(auto)}`);
    const after = fs.statSync(auto);
    expect(fs.readFileSync(auto, 'utf8')).toBe('other 30\nweb\n');
    expect(after.ino).toBe(before.ino);
    expect(after.mode & 0o777).toBe(0o640);
    expect([after.uid, after.gid]).toEqual([before.uid, before.gid]);
  });

  it.skipIf(!hasSh)('removes the template and the autostart entry through sudo, in place', () => {
    fakeSudo();
    fake(`case "$*" in 'inspect --type container '*) exit 1 ;; *) exit 0 ;; esac`);
    fs.writeFileSync(tpl(), '<!-- bosun-managed template -->');
    const auto = path.join(home, 'unraid-autostart');
    fs.writeFileSync(auto, `other\n${NAME} 5\n`);
    fs.chmodSync(auto, 0o600);
    const before = fs.statSync(auto);
    run('container_remove.sh', { name: NAME, volumes: 'false' }, priv());
    expect(fs.existsSync(tpl())).toBe(false);
    expect(fs.readFileSync(auto, 'utf8')).toBe('other\n');
    expect(fs.statSync(auto).ino).toBe(before.ino);
    expect(fs.statSync(auto).mode & 0o777).toBe(0o600);
    const lines = sudoCalls();
    expect(lines).toContain(`SUDO -n test -f ${sp(tpl())}`);
    expect(lines).toContain(`SUDO -n rm -f ${sp(tpl())}`);
    expect(lines).toContain(`SUDO -n sh -c cat > "$1" sh ${sp(auto)}`);
  });

  it.skipIf(!hasSh)('tells Unraid the new digest through sudo, with the plugin\'s include path', () => {
    fakeSudo();
    fakeCmd('php', 'exit 0');
    fake(`
case "$*" in
  'inspect --type container --format {{.Config.Image}} web') echo nginx:1 ;;
  'inspect --type container --format {{.Image}} web') echo sha256:old ;;
  'inspect --type container --format {{.State.Running}} web') echo true ;;
  'image inspect --format {{.Id}} nginx:1') echo sha256:old ;;
  'image inspect --format {{range .RepoDigests}}'*) echo 'nginx@sha256:abc123' ;;
esac`);
    const r = parseScriptOutput(run('container_update.sh', { name: NAME, health_timeout: '0' }, priv()).stdout);
    expect(r.done).toBe('already up to date: web');
    const inc = sp(path.join(ur.dm, 'include', 'DockerClient.php'));
    const php = sudoCalls().find((l) => l.startsWith('SUDO -n php -r '));
    expect(php).toBeTruthy();
    expect(php!.endsWith(`${inc} nginx:1 sha256:abc123`)).toBe(true);
    expect(sudoCalls()).toContain(`SUDO -n test -r ${inc}`);
  });

  it.skipIf(!hasSh)('without passwordless sudo the action still succeeds, says so once, and writes nothing', () => {
    fakeSudo(true);   // sudo -n answers like a password prompt: it fails
    fake(unraidDocker());
    const auto = path.join(home, 'unraid-autostart');
    const r = parseScriptOutput(run('container_create.sh', { settings: `name=${NAME}\nimage=nginx:1\nport=8080:80`, allow_risky: 'false' }, priv({ FAKE_POLICY: 'unless-stopped' })).stdout);
    expect(r.done).toBe('created web');
    expect(createArgs()).toContain('--label=net.unraid.docker.managed=dockerman');
    expect(r.steps.filter((s) => s.includes('Unraid integration skipped: the service account needs passwordless sudo'))).toHaveLength(1);
    expect(fs.existsSync(tpl())).toBe(false);
    expect(fs.existsSync(auto)).toBe(false);
  });

  it.skipIf(!hasSh)('keeps the stack folders on the flash and runs their file steps through sudo', () => {
    fakeSudo();
    fake(`case "$1 $2" in "compose version") echo v2 ;; esac
case "$*" in *' config --format json'*) echo '{"services":{"web":{"image":"nginx"}}}' ;; esac
exit 0`);
    const boot = path.join(home, 'flash');
    fs.mkdirSync(path.join(boot, 'config', 'plugins'), { recursive: true });
    const env = priv({ BOSUN_UNRAID_BOOT: sp(boot) });
    const dir = path.join(boot, 'config', 'plugins', 'compose.manager', 'projects', 'demo');
    const deploy = () => parseScriptOutput(run('stack_deploy.sh', { name: 'demo', source: 'editor', yaml: 'services:\n  web:\n    image: nginx\n', env: 'FOO=bar', repo: '-', branch: '-', file: '-', pull: 'false', allow_risky: 'false' }, env).stdout);

    const r = deploy();
    expect(r.error).toBeNull();
    expect(r.done).toBe('deployed demo');
    expect(fs.readFileSync(path.join(dir, 'compose.yaml'), 'utf8')).toBe('services:\n  web:\n    image: nginx\n');
    expect(fs.readFileSync(path.join(dir, 'bosun.meta'), 'utf8')).toMatch(/^source=editor\n/);
    const lines = sudoCalls();
    expect(lines).toContain(`SUDO -n mkdir -p ${sp(dir)}`);
    expect(lines).toContain(`SUDO -n sh -c umask 077; cat > "$1" sh ${sp(path.join(dir, 'compose.yaml.new'))}`);
    expect(lines).toContain(`SUDO -n mv -f ${sp(path.join(dir, 'compose.yaml.new'))} ${sp(path.join(dir, 'compose.yaml'))}`);
    // compose runs as root too: the client has to read the files on the flash
    expect(lines.some((l) => l.startsWith('SUDO -n docker compose ') && l.endsWith('up -d --remove-orphans'))).toBe(true);

    // the datasets and the actions read the same folder, through sudo
    expect(JSON.parse(run('stacks.sh', {}, env).stdout).map((s: { name: string }) => s.name)).toEqual(['demo']);
    expect(JSON.parse(run('stack_get.sh', { name: 'demo' }, env).stdout).yaml).toBe('services:\n  web:\n    image: nginx\n');
    fs.writeFileSync(log, '');
    run('stack_action.sh', { name: 'demo', op: 'down' }, env);
    expect(sudoCalls().some((l) => l.startsWith('SUDO -n docker compose -p demo ') && l.endsWith(' down'))).toBe(true);

    run('stack_remove.sh', { name: 'demo', volumes: 'false' }, env);
    expect(fs.existsSync(dir)).toBe(false);
    expect(sudoCalls()).toContain(`SUDO -n rm -rf ${sp(dir)}`);
  });

  it.skipIf(!hasSh)('stack_get on the flash still splits the stored override into identity and the other lines', () => {
    fakeSudo();
    fake(`case "$*" in "compose version --short") echo 2.33.0; exit 0 ;; "compose version") echo v2; exit 0 ;; esac
case "$*" in *' config --services'*) echo web ;; esac
case "$*" in *' config --format json'*) echo '{"services":{"web":{"image":"nginx"}}}' ;; esac
exit 0`);
    const boot = path.join(home, 'flash');
    fs.mkdirSync(path.join(boot, 'config', 'plugins'), { recursive: true });
    const env = priv({ BOSUN_UNRAID_BOOT: sp(boot) });
    const dir = path.join(boot, 'config', 'plugins', 'compose.manager', 'projects', 'demo');
    const r = parseScriptOutput(run('stack_deploy.sh', { name: 'demo', source: 'editor', yaml: 'services:\n  web:\n    image: nginx\n', env: '', repo: '-', branch: '-', file: '-', pull: 'false', credential: '-', override: 'svc.web.port=8080:80', identity: 'identity.preset=unraid\nidentity.mode=env' }, env));
    expect(r.error).toBeNull();
    expect(fs.readFileSync(path.join(dir, 'bosun.override'), 'utf8')).toContain('identity.preset=unraid');
    fs.writeFileSync(log, '');
    const j = JSON.parse(run('stack_get.sh', { name: 'demo' }, env).stdout);
    expect(j.identity).toBe('identity.preset=unraid\nidentity.mode=env\n');
    expect(j.overrides).toBe('svc.web.port=8080:80\n');
  });

});

describe('file identity: container_create', () => {
  const createFake = (facts = 'U|\n') => fake(`case "$*" in
  'create '*) echo ${ID} ;;
  'image inspect --format {{.Id}} '*) echo sha256:img ;;
  'image inspect --format U|'*) printf '%s' "${facts}" ;;
esac`);
  const create = (settings: string, allow = 'false') => out('container_create.sh', { settings, allow_risky: allow });
  const args = () => dockerCalls().find((c) => c[0] === 'create') ?? [];

  it.skipIf(!hasSh)('applies the unraid preset as PUID/PGID/UMASK and writes the labels', () => {
    createFake();
    const r = create(`name=web\nimage=nginx:1\nidentity_preset=unraid`);
    expect(r.error).toBeNull();
    expect(args()).toEqual(expect.arrayContaining([
      '--env=PUID=99', '--env=PGID=100', '--env=UMASK=002',
      '--label=bosun.identity.uid=99', '--label=bosun.identity.gid=100', '--label=bosun.identity.umask=002',
      '--label=bosun.identity.mode=env', '--label=bosun.identity.preset=unraid',
    ]));
    expect(args().some((a) => a.startsWith('--user='))).toBe(false);
    expect(args().some((a) => a.startsWith('--group-add='))).toBe(false);
  });

  it.skipIf(!hasSh)('the unraid-open preset opens the umask; custom user mode sets --user', () => {
    createFake();
    create(`name=web\nimage=nginx:1\nidentity_preset=unraid-open`);
    expect(args()).toContain('--env=UMASK=000');
    fs.writeFileSync(log, '');
    create(`name=web\nimage=nginx:1\nidentity_preset=custom\nidentity_uid=1000\nidentity_gid=1000\nidentity_mode=user`);
    const a = args();
    expect(a).toContain('--user=1000:1000');
    expect(a.some((x) => x.startsWith('--env=PUID='))).toBe(false);
    expect(a).toEqual(expect.arrayContaining([
      '--label=bosun.identity.uid=1000', '--label=bosun.identity.gid=1000', '--label=bosun.identity.mode=user', '--label=bosun.identity.preset=custom',
    ]));
  });

  it.skipIf(!hasSh)('env+user does both and adds the extra groups; groups mode only adds groups', () => {
    createFake();
    create(`name=web\nimage=nginx:1\nidentity_preset=custom\nidentity_uid=1000\nidentity_gid=1000\nidentity_mode=env+user\nidentity_groups=44,1000`);
    const a = args();
    expect(a).toEqual(expect.arrayContaining(['--env=PUID=1000', '--env=PGID=1000', '--user=1000:1000', '--group-add=44', '--group-add=1000', '--label=bosun.identity.groups=44,1000']));
    expect(a).not.toContain('--env=UMASK=002');
    fs.writeFileSync(log, '');
    create(`name=web\nimage=nginx:1\nidentity_preset=custom\nidentity_gid=100\nidentity_groups=44\nidentity_mode=groups`);
    const g = args();
    expect(g).toEqual(expect.arrayContaining(['--group-add=100', '--group-add=44', '--label=bosun.identity.gid=100', '--label=bosun.identity.groups=44', '--label=bosun.identity.mode=groups']));
    expect(g.some((x) => x.startsWith('--env='))).toBe(false);
    expect(g.some((x) => x.startsWith('--user='))).toBe(false);
    expect(g.some((x) => x === '--label=bosun.identity.uid=100')).toBe(false);
  });

  it.skipIf(!hasSh)('the identity wins over a plain PUID/PGID/UMASK env line and says so', () => {
    createFake();
    const r = create(`name=web\nimage=nginx:1\nidentity_preset=unraid\nenv=PUID=1234\nenv=PGID=1234\nenv=UMASK=022\nenv=KEEP=1`);
    expect(r.error).toBeNull();
    const a = args();
    expect(a).toContain('--env=KEEP=1');
    expect(a).toContain('--env=PUID=99');
    expect(a).not.toContain('--env=PUID=1234');
    expect(a).not.toContain('--env=UMASK=022');
    expect(r.steps.join('\n')).toContain('The file identity replaces the plain PUID, PGID, UMASK environment variable(s)');
  });

  it.skipIf(!hasSh)('preset none ignores a stale identity value', () => {
    createFake();
    const r = create(`name=web\nimage=nginx:1\nidentity_preset=none\nidentity_uid=0\nidentity_umask=999`);
    expect(r.error).toBeNull();
    const a = args();
    expect(a.some((x) => x.startsWith('--env=PUID='))).toBe(false);
    expect(a.some((x) => x.startsWith('--label=bosun.identity.'))).toBe(false);
  });

  it.skipIf(!hasSh)('refuses uid/gid 0, a bad umask, a plain user in user mode, an empty groups mode and a bad group', () => {
    createFake();
    expect(create(`name=web\nimage=nginx:1\nidentity_preset=custom\nidentity_uid=0`).error).toContain('root cannot be a file identity');
    expect(create(`name=web\nimage=nginx:1\nidentity_preset=custom\nidentity_uid=1000\nidentity_gid=0`).error).toContain('root cannot be a file identity');
    expect(create(`name=web\nimage=nginx:1\nidentity_preset=custom\nidentity_uid=1000\nidentity_gid=1000\nidentity_umask=999`).error).toContain('3 or 4 octal digits');
    expect(create(`name=web\nimage=nginx:1\nidentity_preset=custom\nidentity_uid=1000\nidentity_gid=1000\nidentity_mode=user\nuser=1000`).error).toContain('the file identity already sets the user');
    expect(create(`name=web\nimage=nginx:1\nidentity_preset=custom\nidentity_mode=groups`).error).toContain('the groups mode needs identity_gid or identity_groups');
    expect(create(`name=web\nimage=nginx:1\ngroup_add=bad/name`).error).toContain('numeric group id or a group name');
    expect(create(`name=web\nimage=nginx:1\nidentity_preset=unraid\nidentity_uid=5`).error).toContain('only the custom preset uses the fields');
    expect(create(`name=web\nimage=nginx:1\nidentity_preset=custom\nidentity_uid=1000\nidentity_gid=1000\nidentity_groups=0,abc`).error).toContain('comma-separated numeric group ids');
  });

  it.skipIf(!hasSh)('a risky group needs the elevated action, like a capability; an ordinary group does not', () => {
    createFake();
    expect(create(`name=web\nimage=nginx:1\ngroup_add=docker`).error).toContain('needs elevated container options (group docker)');
    expect(create(`name=web\nimage=nginx:1\ngroup_add=docker`, 'true').error).toBeNull();
    fs.writeFileSync(log, '');
    expect(create(`name=web\nimage=nginx:1\ngroup_add=0`).error).toContain('group 0');
    expect(create(`name=web\nimage=nginx:1\nidentity_preset=custom\nidentity_uid=1000\nidentity_gid=1000\nidentity_groups=0`).error).toContain('group 0');
    expect(create(`name=web\nimage=nginx:1\ngroup_add=44`).error).toBeNull();
  });

  it.skipIf(!hasSh)('the compatibility notes are printed after the image is there, and never block', () => {
    createFake('U|\nE|PUID=99\nE|PGID=100\n');
    const r = create(`name=web\nimage=nginx:1\nidentity_preset=unraid`);
    expect(r.error).toBeNull();
    expect(r.steps.join('\n')).toContain('File identity: the image already has PUID and PGID in its environment');
    expect(r.steps.join('\n')).toContain('the suggested mode is env');
  });
});

describe('file identity: inspect and recreate', () => {
  const identityFacts = [
    `ID "${ID}"`, 'NAME "web"', 'IMAGE "nginx:1"', 'IMGID sha256:1', 'STATE "running"',
    'ENV "PUID=99"', 'ENV "PGID=100"', 'ENV "UMASK=002"', 'ENV "TZ=UTC"', 'USER "99:100"',
    'LABEL "bosun.identity.uid=99"', 'LABEL "bosun.identity.gid=100"', 'LABEL "bosun.identity.umask=002"',
    'LABEL "bosun.identity.groups=44"', 'LABEL "bosun.identity.mode=env+user"', 'LABEL "bosun.identity.preset=unraid"', 'LABEL "mine=1"',
    'PRES "--group-add=44"', 'PRES "--group-add=100"', 'NETMODE "bridge"', 'RP ""', 'RPN 0', 'HEALTHJ null',
  ].join('\n');
  const imageFacts = ['ENV "PATH=/usr/bin"', 'USER ""', 'HEALTHJ null'].join('\n');
  const fakeInspect = () => {
    fs.writeFileSync(path.join(bin, 'c.txt'), identityFacts + '\n');
    fs.writeFileSync(path.join(bin, 'i.txt'), imageFacts + '\n');
    fake(`case "$1" in inspect) cat "${path.join(bin, 'c.txt')}" ;; image) cat "${path.join(bin, 'i.txt')}" ;; esac`);
  };
  const settingsOf = (j: { settings: Record<string, unknown> }) => Object.entries(j.settings).flatMap(([k, v]) => (
    Array.isArray(v) ? v.map((x) => `${k}=${x}`) : v === '' ? [] : [`${k}=${v}`]
  )).join('\n');

  it.skipIf(!hasSh)('inspect rebuilds the identity from the labels and hides the derived env, user and groups', () => {
    fakeInspect();
    const j = JSON.parse(run('inspect.sh', { name: 'web' }).stdout);
    expect(j.settings).toMatchObject({
      identity_preset: 'unraid', identity_mode: 'env+user', identity_groups: '44',
      env: ['TZ=UTC'], user: '', group_add: ['100'], label: ['mine=1'],
    });
  });

  it.skipIf(!hasSh)('inspect rebuilds a groups-mode identity that has no uid', () => {
    const groupsFacts = [
      `ID ${ID}`, 'NAME "web"', 'IMAGE "nginx:1"', 'IMGID sha256:1', 'STATE "running"',
      'ENV "TZ=UTC"', 'LABEL "bosun.identity.gid=100"', 'LABEL "bosun.identity.groups=44"',
      'LABEL "bosun.identity.mode=groups"', 'LABEL "bosun.identity.preset=custom"',
      'PRES "--group-add=100"', 'PRES "--group-add=44"', 'NETMODE "bridge"', 'RP ""', 'RPN 0', 'HEALTHJ null',
    ].join('\n');
    fs.writeFileSync(path.join(bin, 'c.txt'), groupsFacts + '\n');
    fs.writeFileSync(path.join(bin, 'i.txt'), imageFacts + '\n');
    fake(`case "$1" in inspect) cat "${path.join(bin, 'c.txt')}" ;; image) cat "${path.join(bin, 'i.txt')}" ;; esac`);
    const j = JSON.parse(run('inspect.sh', { name: 'web' }).stdout);
    expect(j.settings).toMatchObject({
      identity_preset: 'custom', identity_mode: 'groups', identity_gid: '100', identity_groups: '44',
      env: ['TZ=UTC'], user: '', group_add: [],
    });
    expect(j.settings).not.toHaveProperty('identity_uid');
  });

  it.skipIf(!hasSh)('a recreate from that settings keeps the labels once and does not duplicate PUID/PGID/UMASK', () => {
    fakeInspect();
    const j = JSON.parse(run('inspect.sh', { name: 'web' }).stdout);
    const settings = settingsOf(j);
    const old = [
      `ID ${ID}`, 'RUN true', 'IMG nginx:1', 'LBL com.docker.compose.project=shop',
      'LBL bosun.identity.uid=99', 'LBL bosun.identity.gid=100', 'LBL bosun.identity.umask=002',
      'LBL bosun.identity.groups=44', 'LBL bosun.identity.mode=env', 'LBL bosun.identity.preset=unraid',
      'ENV PUID=99', 'ENV PGID=100', 'ENV UMASK=002', 'GRP 44', 'GRP 100',
    ];
    fs.writeFileSync(path.join(bin, 'facts.txt'), old.join('\n') + '\n');
    fake(`tok=$(printf '%s' "$5" | sed -n 's/.*{{$T := "\\([^"]*\\)"}}.*/\\1/p')
case "$*" in
  *'$T :='*) sed "s/^/$tok /" "${sp(path.join(bin, 'facts.txt'))}" ;;
  *'State.Running'*) echo 'true false' ;;
  'inspect --type container --format {{.Id}}'*) exit 1 ;;
  'image inspect --format {{.Id}}'*) echo sha256:1 ;;
  'create '*) echo ${NEW} ;;
esac`);
    const r = out('container_recreate.sh', { name: 'web', settings });
    expect(r.error).toBeNull();
    expect(r.done).toBe('recreated web');
    const a = dockerCalls().find((c) => c[0] === 'create') ?? [];
    expect(a.filter((x) => x === '--env=PUID=99')).toHaveLength(1);
    expect(a.filter((x) => x === '--env=PGID=100')).toHaveLength(1);
    expect(a.filter((x) => x === '--env=UMASK=002')).toHaveLength(1);
    expect(a.filter((x) => x === '--group-add=44')).toHaveLength(1);
    expect(a.filter((x) => x === '--group-add=100')).toHaveLength(1);
    expect(a.filter((x) => x.startsWith('--label=bosun.identity.'))).toHaveLength(6);
    expect(a.filter((x) => x === '--user=99:100')).toHaveLength(1);
  });
});

describe('file identity: identity_check', () => {
  const check = (idOk: boolean, facts: string) => {
    fake(`case "$*" in
  *'--format {{.Id}}'*) ${idOk ? 'echo sha256:img' : 'exit 1'} ;;
  *'--format U|'*) printf '%s' "${facts}" ;;
esac`);
    return JSON.parse(run('identity_check.sh', { image: 'nginx:1' }).stdout);
  };
  it.skipIf(!hasSh)('a LinuxServer image reads PUID/PGID: env mode', () => {
    const j = check(true, 'U|\nE|PUID=99\nE|PGID=100\nL|org.opencontainers.image.vendor|linuxserver.io\n');
    expect(j).toMatchObject({ local: true, image: 'nginx:1', user: '', runsAsRoot: true, honorsPuid: 'yes', vendor: 'linuxserver.io', suggestedMode: 'env' });
    expect(j.reasons.join(' ')).toContain('LinuxServer');
  });
  it.skipIf(!hasSh)('a non-root numeric user suggests user mode', () => {
    const j = check(true, 'U|1000:1000\n');
    expect(j).toMatchObject({ local: true, user: '1000:1000', runsAsRoot: false, honorsPuid: 'no', suggestedMode: 'user' });
  });
  it.skipIf(!hasSh)('a root image without PUID suggests only group access', () => {
    const j = check(true, 'U|\nE|PATH=/usr/bin\n');
    expect(j).toMatchObject({ local: true, runsAsRoot: true, honorsPuid: 'no', suggestedMode: 'groups' });
    expect(j.reasons.join(' ')).toContain('starts as root');
  });
  it.skipIf(!hasSh)('an image that is not on the host says so and suggests nothing', () => {
    const j = check(false, '');
    expect(j).toMatchObject({ local: false, runsAsRoot: false, honorsPuid: 'unknown', suggestedMode: 'unknown' });
    expect(j.reasons.join(' ')).toContain('not on this host');
  });
});

describe('file identity: stacks', () => {
  const stackDir = (n: string) => path.join(home, 'bosun-stacks', n);
  const base = `{
  "name": "demo",
  "services": {
    "web": {
      "image": "nginx",
      "environment": {
        "PUID": "1234",
        "A": "1"
      }
    },
    "db": {
      "image": "postgres"
    }
  }
}`;
  const composeFake = (cfg = base) => {
    fs.writeFileSync(path.join(bin, 'cfg.json'), cfg);
    fake(`case "$1 $2" in "compose version") echo v2.24.0 ;; esac
case "$*" in
  *' config --services') printf 'web\\ndb\\n' ;;
  *' config --format json') cat "${path.join(bin, 'cfg.json')}" ;;
  *' config --networks') : ;;
esac
exit 0`);
  };
  const deploy = (identity: string, allow = 'false', overrideText = '') => out('stack_deploy.sh', {
    name: 'demo', source: 'editor', yaml: 'services:\n  web:\n    image: nginx\n  db:\n    image: postgres\n', env: '', repo: '-', branch: '-', file: '-', pull: 'false', allow_risky: allow, identity, override: overrideText,
  });
  const override = () => fs.readFileSync(path.join(stackDir('demo'), 'compose.override.yaml'), 'utf8');
  const overrideType = new Type('!override', { kind: 'sequence', construct: (data: unknown) => data });
  const loadOverride = (text: string) => load(text, { schema: DEFAULT_SCHEMA.extend([overrideType]) }) as {
    services: Record<string, Record<string, unknown>>;
    networks?: Record<string, unknown>;
  };
  const one = (text: string, line: string) => (text.match(new RegExp(`^${line}$`, 'gm')) ?? []).length;

  it.skipIf(!hasSh)('expands the env mode to every service with plain-merge entries and reports an overridden value', () => {
    composeFake();
    const r = deploy('identity.preset=unraid');
    expect(r.error).toBeNull();
    const y = override();
    expect(y).toContain('  "web":');
    expect(y).toContain('  "db":');
    expect(y).toContain('      PUID: "99"');
    expect(y).toContain('      PGID: "100"');
    expect(y).toContain('      UMASK: "002"');
    expect(y).toContain('      bosun.identity.preset: "unraid"');
    expect(y).not.toContain('!override');
    expect(y).not.toContain('    user:');
    expect(r.steps.join('\n')).toContain("Overridden by the stack's file identity: web (PUID)");
  });

  const liveBase = `{
  "name": "demo",
  "services": {
    "web": {
      "image": "alpine:latest",
      "environment": {
        "PUID": "5",
        "KEEP": "1"
      }
    },
    "db": {
      "image": "alpine:latest",
      "group_add": [
        "2000"
      ]
    }
  }
}`;

  it.skipIf(!hasSh)('writes one services document and one block per service when only the identity is given', () => {
    composeFake(liveBase);
    const r = deploy('identity.preset=unraid\nidentity.mode=env+user\nidentity.user=web\nidentity.groups=1000');
    expect(r.error).toBeNull();
    const text = override();
    expect(one(text, 'services:')).toBe(1);
    expect(one(text, '  "web":')).toBe(1);
    expect(one(text, '  "db":')).toBe(1);
    const doc = loadOverride(text);
    expect(Object.keys(doc)).toEqual(['services']);
    expect(Object.keys(doc.services).sort()).toEqual(['db', 'web']);
    expect(doc.services.web.environment).toEqual({ PUID: '99', PGID: '100', UMASK: '002' });
    expect(doc.services.web.group_add).toEqual(['1000']);
    expect(doc.services.web.user).toBe('99:100');
    expect(doc.services.web.labels).toMatchObject({ 'bosun.identity.preset': 'unraid', 'bosun.identity.mode': 'env+user' });
    expect(doc.services.db.environment).toEqual({ PUID: '99', PGID: '100', UMASK: '002' });
    expect(doc.services.db.group_add).toEqual(['1000']);
    expect(doc.services.db.user).toBeUndefined();
  });

  it.skipIf(!hasSh)('writes one services document when only svc.* overrides are given, and keeps the networks block', () => {
    composeFake();
    const r = deploy('', 'false', 'svc.web.port=8080:80\nsvc.web.volume=/data:/data\nsvc.web.network=ainet\nsvc.web.container_name=web-x');
    expect(r.error).toBeNull();
    const text = override();
    expect(one(text, 'services:')).toBe(1);
    expect(one(text, '  "web":')).toBe(1);
    expect(one(text, 'networks:')).toBe(1);
    const doc = loadOverride(text);
    expect(Object.keys(doc).sort()).toEqual(['networks', 'services']);
    expect(Object.keys(doc.services)).toEqual(['web']);
    expect(doc.services.web.container_name).toBe('web-x');
    expect(doc.services.web.ports).toEqual(['8080:80']);
    expect(doc.services.web.volumes).toEqual(['/data:/data']);
    expect(doc.services.web.networks).toEqual(['ainet']);
    expect(doc.networks).toEqual({ ainet: { external: true } });
  });

  it.skipIf(!hasSh)('merges svc.* and identity entries into one block per service', () => {
    composeFake(liveBase);
    const r = deploy('identity.preset=unraid\nidentity.mode=env+user\nidentity.user=web\nidentity.groups=1000', 'false', 'svc.web.port=8080:80');
    expect(r.error).toBeNull();
    const text = override();
    expect(one(text, 'services:')).toBe(1);
    expect(one(text, '  "web":')).toBe(1);
    expect(one(text, '  "db":')).toBe(1);
    expect(text).not.toContain('networks:');
    const doc = loadOverride(text);
    expect(Object.keys(doc)).toEqual(['services']);
    expect(doc.services.web.ports).toEqual(['8080:80']);
    expect(doc.services.web.environment).toEqual({ PUID: '99', PGID: '100', UMASK: '002' });
    expect(doc.services.web.user).toBe('99:100');
    expect(doc.services.web.labels).toMatchObject({ 'bosun.identity.preset': 'unraid' });
    expect(doc.services.db.environment).toEqual({ PUID: '99', PGID: '100', UMASK: '002' });
    expect(doc.services.db.user).toBeUndefined();
  });

  it.skipIf(!hasSh)('does not duplicate identity lines when the stored override is fed back', () => {
    composeFake(liveBase);
    const identity = 'identity.preset=unraid\nidentity.mode=env+user\nidentity.user=web\nidentity.groups=1000';
    const first = deploy(identity, 'false', 'svc.web.port=8080:80');
    expect(first.error).toBeNull();
    const stored1 = fs.readFileSync(path.join(stackDir('demo'), 'bosun.override'), 'utf8');
    expect((stored1.match(/^identity\.preset=/gm) ?? [])).toHaveLength(1);
    const got = JSON.parse(run('stack_get.sh', { name: 'demo' }).stdout);
    expect(got.identity).toBe(identity + '\n');
    expect(got.overrides).toBe('svc.web.port=8080:80\n');
    expect(got.override).toBe('svc.web.port=8080:80\n' + identity + '\n');
    const second = deploy('', 'false', got.override);
    expect(second.error).toBeNull();
    const stored2 = fs.readFileSync(path.join(stackDir('demo'), 'bosun.override'), 'utf8');
    expect((stored2.match(/^identity\.preset=/gm) ?? [])).toHaveLength(1);
    const got2 = JSON.parse(run('stack_get.sh', { name: 'demo' }).stdout);
    const third = deploy(got2.identity, 'false', got2.overrides);
    expect(third.error).toBeNull();
    const stored3 = fs.readFileSync(path.join(stackDir('demo'), 'bosun.override'), 'utf8');
    expect((stored3.match(/^identity\.preset=/gm) ?? [])).toHaveLength(1);
    const doc = loadOverride(override());
    expect(doc.services.web.ports).toEqual(['8080:80']);
    expect(doc.services.web.environment).toEqual({ PUID: '99', PGID: '100', UMASK: '002' });
  });

  it.skipIf(!hasSh)('restart and update use the stored override of an identity stack', () => {
    composeFake(liveBase);
    const r = deploy('identity.preset=unraid\nidentity.mode=env+user\nidentity.user=web\nidentity.groups=1000');
    expect(r.error).toBeNull();
    for (const op of ['restart', 'update']) {
      fs.writeFileSync(log, '');
      const a = out('stack_action.sh', { name: 'demo', op });
      expect(a.error, op).toBeNull();
      expect(a.done, op).toBe(`${op}: demo`);
      expect(dockerCalls().some((c) => c.join(' ').includes('compose.override.yaml')), op).toBe(true);
    }
  });

  it.skipIf(!hasSh)('user mode sets user only for the named services', () => {
    composeFake();
    const r = deploy('identity.preset=custom\nidentity.uid=1000\nidentity.gid=1000\nidentity.mode=user\nidentity.user=web');
    expect(r.error).toBeNull();
    const y = override();
    expect(y).toContain('    user: "1000:1000"');
    expect(y.match(/^    user:/gm)).toHaveLength(1);
    expect(y).not.toContain('environment:');
    const both = deploy('identity.preset=custom\nidentity.uid=1000\nidentity.gid=1000\nidentity.mode=user\nidentity.user=web,db');
    expect(both.error).toBeNull();
    expect(override().match(/^    user:/gm)).toHaveLength(2);
  });

  it.skipIf(!hasSh)('groups mode adds only the groups and labels', () => {
    composeFake();
    const r = deploy('identity.preset=custom\nidentity.gid=100\nidentity.groups=44\nidentity.mode=groups');
    expect(r.error).toBeNull();
    const y = override();
    expect(y).toContain('      - "100"');
    expect(y).toContain('      - "44"');
    expect(y).not.toContain('environment:');
    expect(y).not.toContain('    user:');
  });

  it.skipIf(!hasSh)('refuses user mode without a service list, an unknown service, uid 0 and a bad umask', () => {
    composeFake();
    expect(deploy('identity.preset=custom\nidentity.uid=1000\nidentity.gid=1000\nidentity.mode=user').error)
      .toContain('name the services that should run as that user (identity.user=svc1,svc2)');
    expect(deploy('identity.preset=unraid\nidentity.user=nope').error).toContain('identity.user: the service nope is not in the compose file');
    expect(deploy('identity.preset=custom\nidentity.uid=0').error).toContain('root cannot be a file identity');
    expect(deploy('identity.preset=custom\nidentity.uid=1000\nidentity.gid=1000\nidentity.umask=999').error).toContain('3 or 4 octal digits');
  });

  it.skipIf(!hasSh)('a group that gives host access in the merged configuration needs the elevated action', () => {
    composeFake(base.replace('"environment": {', '"group_add": [\n        "docker"\n      ],\n      "environment": {'));
    expect(deploy('identity.preset=unraid').error).toContain('needs elevated container options (group docker)');
    expect(deploy('identity.preset=unraid', 'true').error).toBeNull();
    composeFake(base.replace('"environment": {', '"group_add": [\n        "0"\n      ],\n      "environment": {'));
    expect(deploy('identity.preset=custom\nidentity.gid=100\nidentity.groups=0\nidentity.mode=groups').error)
      .toContain('needs elevated container options (group 0)');
  });

  it.skipIf(!hasSh)('stack_get splits the stored override into identity lines and the rest', () => {
    fs.mkdirSync(stackDir('web'), { recursive: true });
    fs.writeFileSync(path.join(stackDir('web'), 'compose.yaml'), 'services: {}\n');
    fs.writeFileSync(path.join(stackDir('web'), 'bosun.override'), 'svc.web.port=8080:80\nidentity.preset=unraid\nsvc.web.volume=/data:/data\n');
    fs.writeFileSync(path.join(stackDir('web'), 'bosun.meta'), 'source=editor\nrepo=\nbranch=\nfile=\nupdated=x\n');
    fake('exit 0');
    const j = JSON.parse(run('stack_get.sh', { name: 'web' }).stdout);
    expect(j.identity).toBe('identity.preset=unraid\n');
    expect(j.overrides).toBe('svc.web.port=8080:80\nsvc.web.volume=/data:/data\n');
    expect(j.override).toBe('svc.web.port=8080:80\nidentity.preset=unraid\nsvc.web.volume=/data:/data\n');
  });
});
