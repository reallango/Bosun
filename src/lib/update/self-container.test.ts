import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { spawnSync } from 'child_process';
import { composeTag, createArgs, HEALTH_JS, replaceScript, restoreScript, settleCommand } from './self-container';
import { nodeWeb, waitProblem } from './rollout';

const hasSh = (process.platform !== 'win32' || !!process.env.BOSUN_TEST_SH) && spawnSync('sh', ['-c', 'exit 0']).status === 0;

/** The labels Docker Compose puts on a container it creates (the values `docker inspect` shows). */
const composeLabels = {
  'com.docker.compose.config-hash': '3f6a9c1d2e4b5a6c7d8e9f0a1b2c3d4e5f6a7b8c9d0e1f2a3b4c5d6e7f8a9b0c',
  'com.docker.compose.container-number': '1',
  'com.docker.compose.depends_on': '',
  'com.docker.compose.image': `sha256:${'c'.repeat(64)}`,
  'com.docker.compose.oneoff': 'False',
  'com.docker.compose.project': 'bosun',
  'com.docker.compose.project.config_files': '/opt/bosun/docker-compose.yaml',
  'com.docker.compose.project.environment_file': '/opt/bosun/.env',
  'com.docker.compose.project.working_dir': '/opt/bosun',
  'com.docker.compose.replace': 'd'.repeat(64),
  'com.docker.compose.service': 'bosun',
  'com.docker.compose.version': '2.29.1',
};

const raw = {
  Id: 'a'.repeat(64),
  Name: '/bosun',
  Config: {
    Image: 'ghcr.io/reallango/bosun:dev',
    Env: ['NODE_NAME=server-a', 'COOKIE_SECURE=false'],
    Labels: { ...composeLabels, mine: '1' },
    Entrypoint: ['/init'],
    Cmd: null,
    ExposedPorts: { '3042/tcp': {}, '4001/tcp': {}, '4002/tcp': {} },
    Healthcheck: { Test: ['CMD-SHELL', 'wget -q -O /dev/null http://127.0.0.1:3000/api/health'], Interval: 30_000_000_000, Timeout: 10_000_000_000, StartPeriod: 60_000_000_000, Retries: 3 },
  },
  HostConfig: {
    PortBindings: { '3042/tcp': [{ HostIp: '', HostPort: '3042' }], '4001/tcp': [{ HostIp: '127.0.0.1', HostPort: '4001' }] },
    RestartPolicy: { Name: 'unless-stopped', MaximumRetryCount: 0 },
    NetworkMode: 'bosun-net',
    LogConfig: { Type: 'json-file', Config: { 'max-size': '1m' } },
    ShmSize: 67_108_864,
    OomScoreAdj: 0,
  },
  Mounts: [
    { Type: 'volume', Name: 'bosun-data', Destination: '/data/rqlite', RW: true },
    { Type: 'bind', Source: '/etc/localtime', Destination: '/etc/localtime', RW: false },
  ],
  NetworkSettings: { Networks: { 'bosun-net': { Aliases: ['bosun', 'server-a'] } } },
  State: { Running: true },
};

describe('recreating Bosun from its Docker settings', () => {
  it('keeps the compose labels, environment, mounts, networks and published ports', () => {
    const args = createArgs(raw, 'ghcr.io/reallango/bosun:sha-abcdef1');
    expect(args).toEqual(expect.arrayContaining([
      '--name=bosun',
      '--env=NODE_NAME=server-a',
      '--env=COOKIE_SECURE=false',
      '--label=com.docker.compose.project=bosun',
      '--label=com.docker.compose.service=bosun',
      '--label=mine=1',
      '--volume=bosun-data:/data/rqlite',
      '--volume=/etc/localtime:/etc/localtime:ro',
      '--network=bosun-net',
      '--network-alias=bosun',
      '--network-alias=server-a',
      '--publish=3042:3042/tcp',
      '--publish=127.0.0.1:4001:4001/tcp',
      '--expose=4002/tcp',
      '--restart=unless-stopped',
      '--log-opt=max-size=1m',
      '--health-cmd=wget -q -O /dev/null http://127.0.0.1:3000/api/health',
      '--health-interval=30s',
      '--health-timeout=10s',
      '--health-start-period=60s',
      '--health-retries=3',
      '--entrypoint=/init',
    ]));
    expect(args[args.length - 1]).toBe('ghcr.io/reallango/bosun:sha-abcdef1');
    expect(args.filter(a => a.startsWith('--name='))).toHaveLength(1);
  });

  it('leaves out what came from the old image, so the new image supplies its own', () => {
    const image = {
      Env: ['PATH=/usr/local/bin:/usr/bin', 'NODE_ENV=production', 'BOSUN_COMMIT=0ldc0mm', 'BOSUN_CHANNEL=dev'],
      Labels: { 'org.opencontainers.image.revision': '0ldc0mm', 'org.opencontainers.image.source': 'https://github.com/reallango/Bosun' },
      Entrypoint: ['/init'],
      Cmd: null,
      WorkingDir: '/app',
      User: '',
      ExposedPorts: { '3042/tcp': {}, '4001/tcp': {}, '4002/tcp': {} },
      Healthcheck: raw.Config.Healthcheck,
    };
    const container = {
      ...raw,
      Config: {
        ...raw.Config,
        Env: [...image.Env, 'NODE_NAME=server-a', 'NODE_ENV=staging'],
        Labels: { ...raw.Config.Labels, ...image.Labels },
        WorkingDir: '/app',
      },
    };
    const args = createArgs(container, 'ghcr.io/reallango/bosun:sha-abcdef1', image);
    // The old build's identity and defaults are not pinned onto the new image.
    expect(args.some(a => a.includes('BOSUN_COMMIT'))).toBe(false);
    expect(args.some(a => a.includes('BOSUN_CHANNEL'))).toBe(false);
    expect(args.some(a => a.startsWith('--env=PATH='))).toBe(false);
    expect(args.some(a => a.includes('org.opencontainers.image'))).toBe(false);
    expect(args.some(a => a.startsWith('--entrypoint'))).toBe(false);
    expect(args.some(a => a.startsWith('--workdir'))).toBe(false);
    expect(args.some(a => a.startsWith('--health-'))).toBe(false);
    expect(args.some(a => a.startsWith('--expose'))).toBe(false);
    // What the person who created the container set is kept, including a changed image default.
    expect(args).toEqual(expect.arrayContaining([
      '--env=NODE_NAME=server-a', '--env=NODE_ENV=staging', '--label=com.docker.compose.project=bosun', '--label=mine=1',
      '--publish=3042:3042/tcp', '--publish=127.0.0.1:4001:4001/tcp',
    ]));
    expect(args[args.length - 1]).toBe('ghcr.io/reallango/bosun:sha-abcdef1');
  });

  it('keeps every compose label when the old image carries them too (an image built by docker compose build)', () => {
    // `docker compose build` labels the image with the project, the service and the compose version (see Compose's
    // getImageBuildLabels). The container has the same three, so they look like image defaults — but they name the
    // stack the container belongs to, and the image an update pulls is built in CI, not by Compose, so it cannot
    // supply them. Dropping them made the replaced container leave its stack (no project/service label).
    const image = {
      Env: ['PATH=/usr/local/bin:/usr/bin', 'BOSUN_COMMIT=0ldc0mm'],
      Labels: {
        'com.docker.compose.project': 'bosun',
        'com.docker.compose.service': 'bosun',
        'com.docker.compose.version': '2.29.1',
        'org.opencontainers.image.revision': '0ldc0mm',
        'org.opencontainers.image.source': 'https://github.com/reallango/Bosun',
      },
      Entrypoint: ['/init'],
      Cmd: null,
      WorkingDir: '/app',
      User: '',
      ExposedPorts: { '3042/tcp': {}, '4001/tcp': {}, '4002/tcp': {} },
      Healthcheck: raw.Config.Healthcheck,
    };
    const container = {
      ...raw,
      Config: {
        ...raw.Config,
        Env: [...image.Env, 'NODE_NAME=server-a'],
        Labels: { ...image.Labels, ...composeLabels, mine: '1' },
        WorkingDir: '/app',
      },
    };
    const args = createArgs(container, 'ghcr.io/reallango/bosun:sha-abcdef1', image);
    expect(args).toEqual(expect.arrayContaining(Object.entries(composeLabels).map(([k, v]) => `--label=${k}=${v}`)));
    // The image's own identity is still left to the new image.
    expect(args.some(a => a.includes('org.opencontainers.image'))).toBe(false);
    expect(args.some(a => a.includes('BOSUN_COMMIT'))).toBe(false);
  });

  it('keeps an entrypoint or command the container overrode', () => {
    const image = { Env: [], Labels: {}, Entrypoint: ['/init'], Cmd: null };
    const container = { ...raw, Config: { ...raw.Config, Entrypoint: ['/init'], Cmd: ['--debug'] } };
    expect(createArgs(container, 'bosun:next', image).slice(-2)).toEqual(['bosun:next', '--debug']);
    const other = { ...raw, Config: { ...raw.Config, Entrypoint: ['/bin/sh', '-c'], Cmd: ['run'] } };
    const args = createArgs(other, 'bosun:next', image);
    expect(args).toContain('--entrypoint=/bin/sh');
    expect(args.slice(-3)).toEqual(['bosun:next', '-c', 'run']);
  });

  it('puts the image and command after the options', () => {
    const withCmd = { ...raw, Config: { ...raw.Config, Cmd: ['--port', '3042'] } };
    const args = createArgs(withCmd, 'bosun:next');
    expect(args.slice(-3)).toEqual(['bosun:next', '--port', '3042']);
  });
});

let bin = '';
let log = '';
const NEW = 'b'.repeat(64);
const SELF_FULL = 'a'.repeat(64);

beforeEach(() => {
  bin = fs.mkdtempSync(path.join(os.tmpdir(), 'bosun-self-update-'));
  log = path.join(bin, 'calls.log');
  fs.writeFileSync(log, '');
});
// A detached worker may still be exiting (Windows then refuses to remove its folder for a moment).
afterEach(() => { try { fs.rmSync(bin, { recursive: true, force: true, maxRetries: 20, retryDelay: 100 }); } catch { /* temp folder */ } });

const fakeDocker = (body: string) => fs.writeFileSync(path.join(bin, 'docker'), `#!/bin/sh
[ "$1" = ps ] && [ $# -eq 1 ] && exit 0
{ echo "CALL"; for a in "$@"; do printf 'ARG %s\\n' "$a"; done; } >> "$LOG"
${body}
`, { mode: 0o755 });

const calls = (): string[][] => {
  const out: string[][] = [];
  for (const line of fs.readFileSync(log, 'utf8').split('\n')) {
    if (line === 'CALL') out.push([]);
    else if (line.startsWith('ARG ') && out.length) out[out.length - 1].push(line.slice(4));
  }
  return out;
};

const run = (script: string) => spawnSync('sh', ['-c', script], {
  encoding: 'utf8', cwd: bin,
  env: { ...process.env, PATH: `${bin}${path.delimiter}${process.env.PATH}`, LOG: log },
});

const script = (self = false) => replaceScript(createArgs(raw, 'ghcr.io/reallango/bosun:sha-abcdef1'), {
  self, healthTimeoutSec: 30, name: 'bosun', image: 'ghcr.io/reallango/bosun:sha-abcdef1', commit: 'abcdef1',
});

describe('the host script', () => {
  it.skipIf(!hasSh)('is valid POSIX shell', () => {
    for (const self of [false, true]) {
      const r = spawnSync('sh', ['-n'], { input: script(self), encoding: 'utf8' });
      expect(r.status, r.stderr).toBe(0);
    }
  });

  it.skipIf(!hasSh)('pulls, renames the old container, creates and starts the new one, and keeps the old one for a rollback', () => {
    fakeDocker(`case "$1" in
      pull) exit 0 ;;
      inspect) case "$5" in
        '{{.State.Running}}') echo true ;;
        '{{.Id}}') exit 1 ;;
        '{{.State.Status}}') echo running ;;
      esac ;;
      rename|stop|start|rm) exit 0 ;;
      create) echo ${NEW} ;;
    esac`);
    const r = run(script(false));
    expect(r.stdout).toContain('DONE replaced bosun with ghcr.io/reallango/bosun:sha-abcdef1');
    const verbs = calls().map(c => c[0]);
    expect(verbs).toEqual(expect.arrayContaining(['pull', 'rename', 'create', 'stop', 'start']));
    expect(verbs).not.toContain('rm');
    expect(calls().find(c => c[0] === 'rename')).toEqual(['rename', 'bosun', 'bosun-bosun-prev']);
    // The compose labels reach `docker create` intact (they keep the container in its stack).
    expect(calls().find(c => c[0] === 'create')).toEqual(expect.arrayContaining([
      '--label=com.docker.compose.project=bosun', '--label=com.docker.compose.service=bosun',
    ]));
  });

  it.skipIf(!hasSh)('moves the compose file tag to the new image, so a later compose up keeps it', () => {
    fakeDocker(`case "$1" in
      pull|tag) exit 0 ;;
      inspect) case "$5" in
        '{{.State.Running}}') echo true ;;
        '{{.Id}}') exit 1 ;;
        '{{.State.Status}}') echo running ;;
      esac ;;
      rename|stop|start|rm) exit 0 ;;
      create) echo ${NEW} ;;
    esac`);
    const withTag = replaceScript(createArgs(raw, 'ghcr.io/reallango/bosun:sha-abcdef1'), {
      self: false, healthTimeoutSec: 30, name: 'bosun', image: 'ghcr.io/reallango/bosun:sha-abcdef1', as: 'ghcr.io/reallango/bosun:dev',
    });
    expect(run(withTag).stdout).toContain('DONE replaced');
    expect(calls().find(c => c[0] === 'tag')).toEqual(['tag', 'ghcr.io/reallango/bosun:sha-abcdef1', 'ghcr.io/reallango/bosun:dev']);
  });

  it('remembers the compose file tag on the new container, and an update of an updated container keeps using it', () => {
    const args = createArgs(raw, 'ghcr.io/reallango/bosun:sha-abcdef1', {}, { 'io.bosun.compose-image': 'ghcr.io/reallango/bosun:dev' });
    expect(args).toContain('--label=io.bosun.compose-image=ghcr.io/reallango/bosun:dev');
    // The updated container runs :sha-abcdef1 and carries the label; recreating it again keeps the label.
    const updated = { ...raw, Config: { ...raw.Config, Image: 'ghcr.io/reallango/bosun:sha-abcdef1', Labels: { ...raw.Config.Labels, 'io.bosun.compose-image': 'ghcr.io/reallango/bosun:dev' } } };
    expect(createArgs(updated, 'ghcr.io/reallango/bosun:sha-1234567', {})).toContain('--label=io.bosun.compose-image=ghcr.io/reallango/bosun:dev');
  });

  it('only moves real tags', () => {
    expect(composeTag('ghcr.io/reallango/bosun:sha-46faab8')).toBe('');
    expect(composeTag('ghcr.io/reallango/bosun:sha-46faab82373cb54093c9f1085623fbbe792d2b61')).toBe('');
    expect(composeTag('ghcr.io/reallango/bosun:dev')).toBe('ghcr.io/reallango/bosun:dev');
    expect(composeTag('sha256:' + 'a'.repeat(64))).toBe('');
    expect(composeTag('ghcr.io/reallango/bosun@sha256:' + 'a'.repeat(64))).toBe('');
    expect(composeTag('bad tag; rm -rf /')).toBe('');
  });

  it.skipIf(!hasSh)('puts the old container back when creating the new one fails', () => {
    fakeDocker(`case "$1" in
      pull) exit 0 ;;
      inspect) case "$5" in
        '{{.State.Running}}') echo true ;;
        '{{.Id}}') exit 1 ;;
      esac ;;
      create) echo 'no such image' >&2; exit 1 ;;
      rename|stop|start|rm) exit 0 ;;
    esac`);
    const r = run(script(false));
    expect(r.stdout).toContain('ERROR: creating the new container failed');
    expect(r.stdout).toContain('the old container bosun was restored');
    const verbs = calls().map(c => c[0]);
    expect(verbs.filter(v => v === 'rename')).toHaveLength(2);
  });

  it.skipIf(!hasSh)('replaces a node with itself, waits on the host and removes the old container once healthy', async () => {
    fakeDocker(`case "$1" in
      pull) exit 0 ;;
      inspect) case "$5" in
        '{{.State.Running}}') echo true ;;
        '{{.Id}}') exit 1 ;;
        '{{.State.Status}}') echo running ;;
        '{{if .Config.Healthcheck}}yes{{else}}no{{end}}') echo yes ;;
        '{{.State.Status}} {{if .State.Health}}{{.State.Health.Status}}{{else}}none{{end}}') echo 'running healthy' ;;
      esac ;;
      exec) exit 0 ;;
      rename|stop|start|rm) exit 0 ;;
      create) echo ${NEW} ;;
    esac`);
    const r = run(script(true));
    expect(r.stdout).toContain('DONE started replacing bosun');
    for (let i = 0; i < 100 && !calls().some(c => c[0] === 'rm'); i++) await new Promise(r2 => setTimeout(r2, 20));
    const verbs = calls().map(c => c[0]);
    expect(verbs).toEqual(expect.arrayContaining(['pull', 'rename', 'create', 'start', 'exec', 'rm']));
  });

  it.skipIf(!hasSh)('checks the commit of the new container with real code: passes on the target, rolls back on another', async () => {
    // A fake "docker exec" that really runs the health check with node, against a mocked /api/health answer.
    const mock = path.join(bin, 'mock-fetch.cjs');
    fs.writeFileSync(mock, `globalThis.fetch = async () => ({ json: async () => ({ status: 'ok', version: { commit: process.env.FAKE_COMMIT } }) });`);
    const exec = (reported: string) => fakeDocker(`case "$1" in
      pull) exit 0 ;;
      inspect) case "$5" in
        '{{.State.Running}}') echo true ;;
        '{{.Id}}') exit 1 ;;
        '{{.State.Status}}') echo running ;;
        '{{if .Config.Healthcheck}}yes{{else}}no{{end}}') echo yes ;;
        '{{.State.Status}} {{if .State.Health}}{{.State.Health.Status}}{{else}}none{{end}}') echo 'running healthy' ;;
      esac ;;
      exec) shift; envs=''; while [ "$1" = -e ]; do envs="$envs $2"; shift 2; done; shift; shift; shift
        env $envs FAKE_COMMIT=${reported} node --require ${JSON.stringify(mock)} -e "$1" ;;
      rename|stop|start|rm) exit 0 ;;
      create) echo ${NEW} ;;
    esac`);
    const waitFor = async (pred: () => boolean) => { for (let i = 0; i < 1600 && !pred(); i++) await new Promise(r2 => setTimeout(r2, 25)); };

    exec('abcdef1234567890');
    expect(run(script(true)).stdout).toContain('DONE started replacing bosun');
    await waitFor(() => calls().some(c => c[0] === 'rm'));
    expect(calls().find(c => c[0] === 'rm')).toEqual(['rm', '-f', 'bosun-bosun-prev']);

    fs.writeFileSync(log, '');
    exec('0000000deadbeef');
    expect(run(script(true)).stdout).toContain('DONE started replacing bosun');
    const restored = () => calls().some(c => c[0] === 'rename' && c[1] === 'bosun-bosun-prev' && c[2] === 'bosun');
    await waitFor(restored);
    expect(restored()).toBe(true);
    expect(calls().some(c => c[0] === 'rm' && c[2] === 'bosun-bosun-prev')).toBe(false);
  }, 60_000);

  it('passes the commit to the health check as an environment variable, never inside the code', () => {
    const s = script(true);
    expect(s).toContain('-e BOSUN_EXPECT_COMMIT="$COMMIT"');
    expect(s).not.toContain('startsWith($COMMIT)');
    expect(HEALTH_JS).not.toContain('$');
  });

  it.skipIf(!hasSh)('does not touch anything when the pull fails', () => {
    fakeDocker(`case "$1" in pull) echo 'denied' >&2; exit 1 ;; esac`);
    const r = run(script(false));
    expect(r.stdout).toContain('ERROR: pulling the image failed');
    expect(calls().map(c => c[0])).toEqual(['pull']);
  });
});

describe('a node that did not come back (diagnostics)', () => {
  it.skipIf(!hasSh)('keeps the failed new container stopped and reports its state and last lines, then restores the old one', () => {
    fakeDocker(`case "$1" in
      inspect) case "$*" in
        *'{{.Name}}'*bosun-bosun-prev*) echo /bosun-bosun-prev ;;
        *'{{.State.Status}}'*) echo 'restarting, exit code 1, 7 restarts' ;;
        *'{{.Image}}'*) echo sha256:old ;;
        *) exit 0 ;;
      esac ;;
      logs) printf 'starting\nError: cannot open /data/rqlite: permission denied\n' ;;
      update|stop|rm|rename|start|tag) exit 0 ;;
    esac`);
    const r = run(restoreScript('bosun', 'bosun:latest', { schemaAttempts: 1, schemaSleepSec: 0 }));
    expect(r.stdout).toContain('FAILED_STATE restarting, exit code 1, 7 restarts');
    expect(r.stdout).toContain('FAILED_LOG Error: cannot open /data/rqlite: permission denied');
    expect(r.stdout).toContain('DONE restored bosun');
    const c = calls();
    const failedRename = c.findIndex(x => x[0] === 'rename' && x[1] === 'bosun' && x[2] === 'bosun-bosun-failed');
    const restoreRename = c.findIndex(x => x[0] === 'rename' && x[1] === 'bosun-bosun-prev' && x[2] === 'bosun');
    expect(failedRename).toBeGreaterThan(-1);
    expect(restoreRename).toBeGreaterThan(failedRename);
    expect(c.some(x => x[0] === 'update' && x.includes('--restart=no'))).toBe(true);
    // A rollback puts the old container back by renaming it, so its labels (the compose project and service among
    // them) are the ones it always had; nothing is recreated.
    expect(c.some(x => x[0] === 'create')).toBe(false);
  });

  it('says which check a replaced node failed', () => {
    const web = 'http://192.168.1.130:3042';
    expect(waitProblem(web, { healthy: false, commit: null }, true, 'abcdef1234')).toBe(`${web}/api/health did not answer`);
    expect(waitProblem(web, { healthy: true, commit: '25cbe2ad1cee' }, true, '1b40444abc')).toBe('it reports commit 25cbe2a, not 1b40444');
    expect(waitProblem(web, { healthy: true, commit: '1b40444abc' }, false, '1b40444abc')).toBe('its database node is not reachable from the cluster');
    expect(waitProblem(null, { healthy: false, commit: null }, false, 'x')).toContain('no web address');
  });
});

describe('a database newer than the previous build', () => {
  const IMG = 'ghcr.io/reallango/bosun:sha-abcdef1';
  const replaceWithSchema = (schemaVersion: number) => replaceScript(createArgs(raw, IMG), {
    self: false, healthTimeoutSec: 30, name: 'bosun', image: IMG, commit: 'abcdef1',
    schemaVersion, schemaAttempts: 1, schemaSleepSec: 0,
  });
  // The new container starts and then exits: every rollback path is taken.
  const failingNew = (exec: string) => fakeDocker(`case "$1" in
    pull) exit 0 ;;
    inspect) case "$5" in
      '{{.State.Running}}') echo true ;;
      '{{.Id}}') exit 1 ;;
      '{{.State.Status}}') echo exited ;;
    esac ;;
    exec) ${exec} ;;
    rename|stop|start|rm) exit 0 ;;
    create) echo ${NEW} ;;
  esac`);

  it.skipIf(!hasSh)('puts the previous container back when the database schema did not change', () => {
    failingNew('echo 48');
    const r = run(replaceWithSchema(48));
    expect(r.stdout).toContain('the old container bosun was restored');
    expect(calls().some(c => c[0] === 'rename' && c[1] === 'bosun-bosun-prev' && c[2] === 'bosun')).toBe(true);
  });

  it.skipIf(!hasSh)('puts the previous container back when the database version cannot be read', () => {
    failingNew('exit 1');
    const r = run(replaceWithSchema(48));
    expect(r.stdout).toContain('the old container bosun was restored');
  });

  it.skipIf(!hasSh)('keeps the new container, and says why, when the database is newer than the previous build supports', () => {
    failingNew('echo 49');
    const r = run(replaceWithSchema(48));
    expect(r.stdout).toContain('the previous container was not restored');
    expect(r.stdout).toContain('schema version 49');
    expect(r.stdout).toContain('only supports 48');
    expect(r.stdout).not.toContain('DONE replaced');
    const c = calls();
    expect(c.some(x => x[0] === 'rename' && x[1] === 'bosun-bosun-prev' && x[2] === 'bosun')).toBe(false);
    expect(c.some(x => x[0] === 'rm' && x.includes(NEW))).toBe(false);
  });

  // The new container crash-loops before it can report anything; the previous image's label says what it supports.
  const failedRestore = (label: string, db: string) => fakeDocker(`case "$1" in
    image) echo ${label} ;;
    exec) ${db === '' ? 'exit 1' : `echo ${db}`} ;;
    inspect) case "$*" in
      *'{{.Name}}'*bosun-bosun-prev*) echo /bosun-bosun-prev ;;
      *'{{.State.Status}}'*) echo 'restarting, exit code 1, 7 restarts' ;;
      *'{{.Image}}'*) echo sha256:old ;;
      *) exit 0 ;;
    esac ;;
    logs) printf 'starting\n' ;;
    update|stop|rm|rename|start|tag) exit 0 ;;
  esac`);
  const restore = () => run(restoreScript('bosun', 'bosun:latest', { schemaAttempts: 1, schemaSleepSec: 0 }));

  it.skipIf(!hasSh)('restores when the database schema did not change', () => {
    failedRestore('48', '48');
    expect(restore().stdout).toContain('DONE restored bosun');
  });

  it.skipIf(!hasSh)('restores when the previous image has no schema label', () => {
    failedRestore('', '49');
    expect(restore().stdout).toContain('DONE restored bosun');
  });

  it.skipIf(!hasSh)('restores when the database version cannot be read', () => {
    failedRestore('48', '');
    expect(restore().stdout).toContain('DONE restored bosun');
  });

  it.skipIf(!hasSh)('does not restore when the database is newer than the previous image supports', () => {
    failedRestore('48', '49');
    const r = restore();
    expect(r.stdout).toContain('REFUSED');
    expect(r.stdout).toContain('schema version 49');
    expect(r.stdout).toContain('only supports 48');
    const c = calls();
    expect(c.some(x => x[0] === 'rename' && x[1] === 'bosun-bosun-prev' && x[2] === 'bosun')).toBe(false);
    expect(c.some(x => x[0] === 'stop')).toBe(false);
  });
});

describe('watching a node that another node replaced', () => {
  it('keeps the web address read before the replacement while rqlite does not report one (AI-Laptop, 2026-11-28)', () => {
    const known = 'http://192.168.1.130:3042';
    // Right after the replacement the restarting node is unreachable, and rqlite gives no api_addr for it.
    expect(nodeWeb(null, 3042, known)).toBe(known);
    expect(nodeWeb('', 3042, known)).toBe(known);
    // Once it is back, its reported address wins.
    expect(nodeWeb('http://192.168.1.131:4001', 3042, known)).toBe('http://192.168.1.131:3042');
    expect(nodeWeb(null, 3042, null)).toBeNull();
  });
});


describe('checking whether the host script finished', () => {
  const inspect = (body: string, backup: 'none' | 'running' | 'stopped' = 'none') => fakeDocker(`case "$1" in
    inspect)
      case "$5" in
        '{{.Name}}|{{.State.Running}}|{{.Id}}') ${body} ;;
        '{{.State.Running}}') [ "$6" = "bosun-bosun-prev" ] || exit 1; ${backup === 'none' ? 'exit 1' : `echo ${backup === 'running' ? 'true' : 'false'}`} ;;
      esac ;;
  esac`);

  it.skipIf(!hasSh)('is ready only when this container is running and the backup is gone', () => {
    inspect(`echo "/bosun|true|${SELF_FULL}"`);
    const r = run(settleCommand(SELF_FULL));
    expect(r.status).toBe(0);
    expect(r.stdout.trim()).toBe(`${SELF_FULL}|bosun`);
  });

  it.skipIf(!hasSh)('is waiting while the stopped backup still exists', () => {
    inspect(`echo "/bosun|true|${SELF_FULL}"`, 'stopped');
    const r = run(settleCommand(SELF_FULL));
    expect(r.status).toBe(6);
    expect(r.stdout.trim()).toBe(`${SELF_FULL}|bosun`);
  });

  it.skipIf(!hasSh)('is waiting while the backup is running', () => {
    inspect(`echo "/bosun|true|${SELF_FULL}"`, 'running');
    expect(run(settleCommand(SELF_FULL)).status).toBe(5);
  });

  it.skipIf(!hasSh)('is waiting when the container is not running', () => {
    inspect(`echo "/bosun|false|${SELF_FULL}"`);
    expect(run(settleCommand(SELF_FULL)).status).toBe(4);
  });

  it.skipIf(!hasSh)('is unknown when the container cannot be read', () => {
    inspect('exit 1');
    expect(run(settleCommand(SELF_FULL)).status).toBe(3);
  });
});
