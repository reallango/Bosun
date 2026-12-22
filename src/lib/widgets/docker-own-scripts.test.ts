import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { dockerScriptText } from '../../../test/docker-script-text';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { spawnSync } from 'child_process';
import { buildScriptInvocation, parseScriptOutput } from './runtime/script-run';

const hasSh = process.platform !== 'win32' && spawnSync('sh', ['-c', 'exit 0']).status === 0;
const script = dockerScriptText;

let bin = '';
let log = '';
beforeEach(() => {
  bin = fs.mkdtempSync(path.join(os.tmpdir(), 'bosun-own-'));
  log = path.join(bin, 'calls.log');
  fs.writeFileSync(log, '');
  describe('re-attach restore and the orphan sweep remover', () => {
    const restoreFake = (stack = 'proj') => {
      fs.writeFileSync(path.join(bin, 'labels.txt'), '');
      fs.writeFileSync(path.join(bin, 'facts.txt'), 'false|bridge||||0|0|0|0||\n');
      fake(`case "$*" in
  ps*) exit 0 ;;
  *'{$T :='*) tok=\${*#*:= \\"}; tok=\${tok%%\\"*}; printf '%s ID ${ID}\\n%s RUN false\\n%s IMG nginx:1\\n%s LBL com.docker.compose.project=${stack}\\n%s SHM 67108864\\n%s RPN no 0\\n' "$tok" "$tok" "$tok" "$tok" "$tok" "$tok" ;;
  *HostConfig.Privileged*) cat "${path.join(bin, 'facts.txt')}" ;;
  *'{{.State.Running}} {{.State.Restarting}}'*) echo 'true false' ;;
  *Config.Labels*|*'range $k'*) cat "${path.join(bin, 'labels.txt')}" ;;
  *Labels*) cat "${path.join(bin, 'labels.txt')}" ;;
  'inspect --type container --format {{.Id}} web-bosun-old') exit 1 ;;
  create*) echo ${NEW} ;;
  *) exit 0 ;;
esac`);
    };
    const restore = (over: Record<string, string> = {}) => run('container_recreate.sh', {
      name: 'web', settings: 'name=web\nimage=nginx:1\n', allow_risky: 'false',
      restore_id: '1'.repeat(32), restore_owner: OWN, restore_instance: 'inst1',
      restore_name: 'web', restore_image: 'nginx:1', restore_stack: 'proj', ...over,
    });

    it.skipIf(!hasSh)('restores the row labels on an unowned, non-risky candidate and keeps them', () => {
      restoreFake();
      const r = restore();
      expect(r.error).toBeNull();
      const args = calls().find((c) => c.startsWith('create '))!;
      expect(args).toContain(`--label=bosun.own.id=${'1'.repeat(32)}`);
      expect(args).toContain(`--label=bosun.own.owner=${OWN}`);
      expect(args).toContain('--label=bosun.own.instance=inst1');
    });

    it.skipIf(!hasSh)('refuses when the candidate no longer matches the row', () => {
      restoreFake('other');
      const r = restore();
      expect(r.error).toContain('no longer matches the suggestion');
      expect(calls().some((c) => c.startsWith('create '))).toBe(false);
    });

    it.skipIf(!hasSh)('removes one orphaned volume after checking its labels on the host', () => {
      fake(`case "$*" in
  'inspect --type volume --format '*) printf 'bosun.own.id=${'1'.repeat(32)}\\nbosun.own.owner=${OWN}\\n' ;;
  *) exit 0 ;;
esac`);
      const r = run('own_remove.sh', { kind: 'volume', name: 'data', owner: OWN, id: '1'.repeat(32) });
      expect(r.error).toBeNull();
      expect(calls()).toContain('volume rm data');
    });

    it.skipIf(!hasSh)('never removes a risky container for the orphan sweep', () => {
      fake(`case "$*" in
  'inspect --type container --format {{range $k'*) printf 'bosun.own.id=${'1'.repeat(32)}\\nbosun.own.owner=${OWN}\\n' ;;
  *HostConfig.Privileged*) echo 'true|host||||0|0|0|0||' ;;
  *) exit 0 ;;
esac`);
      const r = run('own_remove.sh', { kind: 'container', name: 'web', owner: OWN, id: '1'.repeat(32) });
      expect(r.error).toContain('privileged or risky');
      expect(calls().some((c) => c.startsWith('rm '))).toBe(false);
    });
  });

});
afterEach(() => { fs.rmSync(bin, { recursive: true, force: true }); });

const fake = (body: string) => fs.writeFileSync(path.join(bin, 'docker'), `#!/bin/sh\necho "$*" >> "$LOG"\n${body}\n`, { mode: 0o755 });
const calls = () => fs.readFileSync(log, 'utf8').split('\n').filter(Boolean);
const run = (file: string, params: Record<string, string> = {}, env: Record<string, string> = {}) => {
  const inv = buildScriptInvocation('linux', script(file), params);
  return parseScriptOutput(spawnSync('sh', ['-c', inv.command], {
    input: inv.stdin, encoding: 'utf8', env: { ...process.env, PATH: `${bin}:${process.env.PATH}`, LOG: log, ...env },
  }).stdout);
};

const ID = 'a'.repeat(64);
const NEW = 'b'.repeat(64);
const OWN = 'user:1';
const OTHER = 'user:2';
const OWNER_LABEL = `bosun.own.id=${'1'.repeat(32)}\nbosun.own.owner=${OWN}\nbosun.own.instance=inst1\n`;
const OTHER_LABEL = `bosun.own.id=${'2'.repeat(32)}\nbosun.own.owner=${OTHER}\nbosun.own.instance=\n`;
const RISKY = 'false|bridge||||0|0|0|0||';
const DENIED = 'That object does not exist, or it is not yours to change';
const RISKY_DENIED = 'Own mode does not act on privileged or risky objects';

/** A fake docker whose inspect answers with these labels (and these risky facts). */
const inspecting = (labels: string, facts = RISKY, extra = '') => {
  fs.writeFileSync(path.join(bin, 'labels.txt'), labels);
  fs.writeFileSync(path.join(bin, 'facts.txt'), `${facts}\n`);
  fake(`case "$*" in
  ps*) exit 0 ;;
  *'{$T :='*) tok=\${*#*:= \\"}; tok=\${tok%%\\"*}; printf '%s ID ${ID}\\n%s RUN false\\n%s IMG nginx:1\\n%s LBL bosun.own.id=${'1'.repeat(32)}\\n%s LBL bosun.own.owner=${OWN}\\n%s LBL bosun.own.instance=inst1\\n' "$tok" "$tok" "$tok" "$tok" "$tok" "$tok" ;;
  *HostConfig.Privileged*) cat "${path.join(bin, 'facts.txt')}" ;;
  'inspect --type container --format {{.Id}} web-bosun-old') exit 1 ;;
  *'{{.State.Running}} {{.State.Restarting}}'*) echo 'true false' ;;
  *'{{.Name}}'*) echo /web ;;
  image\\ inspect*) exit 0 ;;
  *Config.Labels*|*'range $k'*) cat "${path.join(bin, 'labels.txt')}" ;;
  *Labels*) cat "${path.join(bin, 'labels.txt')}" ;;
  create*) echo ${NEW} ;;
  ${extra}
  *) exit 0 ;;
esac`);
};
const missing = () => fake(`case "$*" in ps*) exit 0 ;; *) exit 1 ;; esac`);
const ownEnv = { BOSUN_OWN_PRINCIPAL: OWN, BOSUN_PRINCIPAL_ID: OWN };

describe('own mode in the Docker scripts', () => {
  describe('container control', () => {
    const control = (env: Record<string, string>) => run('control.sh', { op: 'start', name: 'web' }, env);

    it.skipIf(!hasSh)('lets the owner start its own container', () => {
      inspecting(OWNER_LABEL);
      const r = control(ownEnv);
      expect(r.error).toBeNull();
      expect(r.done).toBe('start: web');
      expect(calls()).toContain('start web');
    });

    it.skipIf(!hasSh)('denies another owner, an unlabelled container and a missing one with the same answer', () => {
      inspecting(OTHER_LABEL);
      expect(control(ownEnv).error).toBe(DENIED);
      inspecting('com.example.note=x\n');
      expect(control(ownEnv).error).toBe(DENIED);
      missing();
      expect(control(ownEnv).error).toBe(DENIED);
      expect(calls().some((c) => c.startsWith('start'))).toBe(false);
    });

    it.skipIf(!hasSh)('refuses a risky own container', () => {
      inspecting(OWNER_LABEL, 'true|host||||0|0|0|0||');
      expect(control(ownEnv).error).toBe(RISKY_DENIED);
      expect(calls().some((c) => c.startsWith('start'))).toBe(false);
    });

    it.skipIf(!hasSh)('leaves a caller with the full permission unchanged, also on an unlabelled container', () => {
      inspecting('com.example.note=x\n');
      const r = control({});
      expect(r.error).toBeNull();
      expect(calls()).toContain('start web');
    });
  });

  describe('volume and network removal', () => {
    it.skipIf(!hasSh)('lets the owner remove its own volume and network', () => {
      inspecting(OWNER_LABEL);
      expect(run('volume_remove.sh', { name: 'data' }, ownEnv).done).toBe('removed volume data');
      expect(run('network_remove.sh', { name: 'net1' }, ownEnv).done).toBe('removed network net1');
      expect(calls()).toContain('volume rm data');
      expect(calls()).toContain('network rm net1');
    });

    it.skipIf(!hasSh)('denies another owner, an unlabelled object and a missing one with the same answer', () => {
      inspecting(OTHER_LABEL);
      expect(run('volume_remove.sh', { name: 'data' }, ownEnv).error).toBe(DENIED);
      expect(run('network_remove.sh', { name: 'net1' }, ownEnv).error).toBe(DENIED);
      inspecting('');
      expect(run('volume_remove.sh', { name: 'data' }, ownEnv).error).toBe(DENIED);
      missing();
      expect(run('volume_remove.sh', { name: 'data' }, ownEnv).error).toBe(DENIED);
      expect(calls().some((c) => c.startsWith('volume rm') || c.startsWith('network rm'))).toBe(false);
    });
  });

  describe('creating a container', () => {
    const create = (settings: string, env: Record<string, string> = ownEnv, allow = 'false') =>
      run('container_create.sh', { settings, allow_risky: allow }, env);
    const base = 'name=web\nimage=nginx:1\n';

    it.skipIf(!hasSh)('stamps the caller id and the instance on a container it creates', () => {
      inspecting('');
      const r = create(`${base}`, { ...ownEnv, BOSUN_OWN_INSTANCE: 'inst1' });
      expect(r.error).toBeNull();
      const args = calls().find((c) => c.startsWith('create '))!;
      expect(args).toMatch(/--label=bosun\.own\.id=[0-9a-f]{32}/);
      expect(args).toContain(`--label=bosun.own.owner=${OWN}`);
      expect(args).toContain('--label=bosun.own.instance=inst1');
      // Bosun's labels come last, so a user label of the same key could never win.
      expect(args.lastIndexOf('--label=bosun.own.owner=')).toBeGreaterThan(args.indexOf('--label=bosun.identity.mode='));
    });

    it.skipIf(!hasSh)('rejects a reserved bosun.own.* label for every principal', () => {
      inspecting('');
      for (const env of [ownEnv, {}]) {
        const r = create(`${base}label=bosun.own.owner=${OTHER}\n`, env);
        expect(r.error).toContain('bosun.own.* prefix is reserved');
        expect(calls().some((c) => c.startsWith('create '))).toBe(false);
        fs.writeFileSync(log, '');
      }
    });

    it.skipIf(!hasSh)('refuses an image that carries bosun.own.* labels', () => {
      fake(`case "$*" in
  ps*) exit 0 ;;
  *Config.Labels*) printf 'bosun.own.id=${'1'.repeat(32)}\n' ;;
  *) exit 0 ;;
esac`);
      const r = create(base);
      expect(r.error).toContain('carries bosun.own.* labels');
      expect(calls().some((c) => c.startsWith('create '))).toBe(false);
    });

    it.skipIf(!hasSh)('refuses a risky container even when allow_risky is true', () => {
      inspecting('');
      const r = create(`${base}privileged=true\n`, ownEnv, 'true');
      expect(r.error).toBe(RISKY_DENIED);
      expect(calls().some((c) => c.startsWith('create '))).toBe(false);
    });

    it.skipIf(!hasSh)('refuses a host bind mount in own mode', () => {
      inspecting('');
      expect(create(`${base}volume=/srv/app:/app\n`).error).toContain('named volumes only');
    });

    it.skipIf(!hasSh)('refuses another owner\'s named volume and network', () => {
      inspecting(OTHER_LABEL, RISKY, `volume\\ inspect*) exit 0 ;;\n  network\\ inspect*) exit 0 ;;`);
      expect(create(`${base}volume=data:/data\n`).error).toBe(DENIED);
      expect(create(`${base}network=net1\n`).error).toBe(DENIED);
      expect(calls().some((c) => c.startsWith('create '))).toBe(false);
    });

    it.skipIf(!hasSh)('creates a missing named volume with the labels, never implicitly unlabelled', () => {
      inspecting('', RISKY, 'volume\\ inspect*) exit 1 ;;');
      const r = create(`${base}volume=newvol:/data\n`);
      expect(r.error).toBeNull();
      const made = calls().find((c) => c.startsWith('volume create '))!;
      expect(made).toMatch(/--label=bosun\.own\.id=[0-9a-f]{32}/);
      expect(made).toContain(`--label=bosun.own.owner=${OWN}`);
      expect(made).toContain('newvol');
    });

    it.skipIf(!hasSh)('allows bridge and none without a network inspect', () => {
      inspecting('');
      expect(create(`${base}network=bridge\n`).error).toBeNull();
      expect(create(`${base}network=none\n`).error).toBeNull();
    });
  });

  describe('recreating a container', () => {
    it.skipIf(!hasSh)('keeps the old id, owner and instance labels, never a fresh set', () => {
      inspecting(OWNER_LABEL);
      const r = run('container_recreate.sh', { name: 'web', settings: 'name=web\nimage=nginx:1\n', allow_risky: 'false' }, ownEnv);
      expect(r.error).toBeNull();
      const args = calls().find((c) => c.startsWith('create '))!;
      expect(args).toContain(`--label=bosun.own.id=${'1'.repeat(32)}`);
      expect(args).toContain(`--label=bosun.own.owner=${OWN}`);
      expect(args).toContain('--label=bosun.own.instance=inst1');
      expect(args).not.toMatch(new RegExp(`--label=bosun\\.own\\.id=(?!${'1'.repeat(32)})[0-9a-f]{32}`));
    });

    it.skipIf(!hasSh)('refuses another owner\'s container', () => {
      inspecting(OTHER_LABEL);
      const r = run('container_recreate.sh', { name: 'web', settings: 'name=web\nimage=nginx:1\n', allow_risky: 'false' }, ownEnv);
      expect(r.error).toBe(DENIED);
      expect(calls().some((c) => c.startsWith('create '))).toBe(false);
    });
  });

  describe('own cleanup', () => {
    const cleanupFake = () => {
      fs.writeFileSync(path.join(bin, 'own.txt'), OWNER_LABEL);
      fs.writeFileSync(path.join(bin, 'other.txt'), OTHER_LABEL);
      fake(`case "$*" in
  'ps -aq --filter label=bosun.own.instance=inst1') printf 'c1\\nc2\\n' ;;
  'network ls -q --filter label=bosun.own.instance=inst1') echo n1 ;;
  'volume ls -q --filter label=bosun.own.instance=inst1') echo v1 ;;
  *HostConfig.Privileged*c1) echo 'false|bridge||||0|0|0|0||' ;;
  *HostConfig.Privileged*c2) echo 'false|bridge||||0|0|0|0||' ;;
  'inspect --type container --format '*c1) cat "${path.join(bin, 'own.txt')}" ;;
  'inspect --type container --format '*c2) cat "${path.join(bin, 'other.txt')}" ;;
  'inspect --type network --format '*n1) cat "${path.join(bin, 'own.txt')}" ;;
  'inspect --type volume --format '*v1) cat "${path.join(bin, 'own.txt')}" ;;
  *) exit 0 ;;
esac`);
    };

    it.skipIf(!hasSh)('removes containers, then networks, then volumes, and skips another owner\'s object in own mode', () => {
      cleanupFake();
      const r = run('own_cleanup.sh', { instance: 'inst1', dry_run: 'false' }, ownEnv);
      expect(r.error).toBeNull();
      expect(r.done).toBe('removed 3 objects of inst1, skip 1');
      const order = calls().filter((c) => c.startsWith('rm -f ') || c.startsWith('network rm ') || c.startsWith('volume rm '));
      expect(order).toEqual(['rm -f c1', 'network rm n1', 'volume rm v1']);
    });

    it.skipIf(!hasSh)('removes everything with that instance for a docker.delete holder', () => {
      cleanupFake();
      const r = run('own_cleanup.sh', { instance: 'inst1', dry_run: 'false' }, {});
      expect(r.done).toBe('removed 4 objects of inst1, skip 0');
    });

    it.skipIf(!hasSh)('changes nothing on a dry run', () => {
      cleanupFake();
      const r = run('own_cleanup.sh', { instance: 'inst1', dry_run: 'true' }, ownEnv);
      expect(r.done).toBe('would remove 3 objects of inst1, skip 1');
      expect(calls().some((c) => c.startsWith('rm ') || c.startsWith('network rm ') || c.startsWith('volume rm '))).toBe(false);
    });
  });

  describe('stack YAML', () => {
    it.skipIf(!hasSh)('rejects a reserved bosun.own.* service label', () => {
      fake('case "$*" in ps*) exit 0 ;; *) exit 0 ;; esac');
      const yaml = 'services:\n  web:\n    image: nginx:1\n    labels:\n      bosun.own.owner: other\n';
      const r = run('stack_deploy.sh', { name: 'test', source: 'editor', yaml }, {});
      expect(r.error).toContain('bosun.own.* label prefix is reserved');
    });
  });

  describe('the ownership scan', () => {
    it.skipIf(!hasSh)('reports only Bosun\'s labels, the compose project, the image and the flags as JSON', () => {
      const sep = '\\037';
      fake(`case "$*" in
  'ps -a --format {{.ID}}'*) echo c1 ;;
  'ps'|'ps '*) exit 0 ;;
  'network ls --format {{.ID}}'*) echo n1 ;;
  'volume ls --format {{.Name}}'*) echo v1 ;;
  'inspect --type container --format '*) printf 'c1${sep}/web${sep}nginx:1${sep}false${sep}bridge${sep}${sep}${sep}${sep}0${sep}0${sep}0${sep}0${sep}${sep}${sep}${'1'.repeat(32)}${sep}${OWN}${sep}inst1${sep}proj\\n' ;;
  'network inspect --type network --format '*) printf 'n1${sep}net1${sep}${'2'.repeat(32)}${sep}${OTHER}${sep}${sep}\\n' ;;
  'volume inspect --type volume --format '*) printf 'v1${sep}${sep}${sep}${sep}\\n' ;;
  *) exit 0 ;;
esac`);
      const r = run('own_scan.sh');
      expect(r.error).toBeNull();
      const parsed = JSON.parse(r.lines.find((l) => l.trim().startsWith('{"objects"'))!) as { objects: Array<Record<string, unknown>> };
      expect(parsed.objects).toEqual(expect.arrayContaining([
        expect.objectContaining({ kind: 'container', name: 'web', label_id: '1'.repeat(32), owner: OWN, instance: 'inst1', stack: 'proj', privileged: false, risky: false }),
        expect.objectContaining({ kind: 'network', name: 'net1', label_id: '2'.repeat(32), owner: OTHER }),
        expect.objectContaining({ kind: 'volume', name: 'v1', label_id: '', owner: '' }),
      ]));
    });
  });
  describe('re-attach restore and the orphan sweep remover', () => {
    const restoreFake = (stack = 'proj') => {
      fs.writeFileSync(path.join(bin, 'labels.txt'), '');
      fs.writeFileSync(path.join(bin, 'facts.txt'), 'false|bridge||||0|0|0|0||\n');
      fake(`case "$*" in
  ps*) exit 0 ;;
  *'{$T :='*) tok=\${*#*:= \\"}; tok=\${tok%%\\"*}; printf '%s ID ${ID}\\n%s RUN false\\n%s IMG nginx:1\\n%s LBL com.docker.compose.project=${stack}\\n%s SHM 67108864\\n%s RPN no 0\\n' "$tok" "$tok" "$tok" "$tok" "$tok" "$tok" ;;
  *HostConfig.Privileged*) cat "${path.join(bin, 'facts.txt')}" ;;
  *'{{.State.Running}} {{.State.Restarting}}'*) echo 'true false' ;;
  *Config.Labels*|*'range $k'*) cat "${path.join(bin, 'labels.txt')}" ;;
  *Labels*) cat "${path.join(bin, 'labels.txt')}" ;;
  'inspect --type container --format {{.Id}} web-bosun-old') exit 1 ;;
  create*) echo ${NEW} ;;
  *) exit 0 ;;
esac`);
    };
    const restore = (over: Record<string, string> = {}) => run('container_recreate.sh', {
      name: 'web', settings: 'name=web\nimage=nginx:1\n', allow_risky: 'false',
      restore_id: '1'.repeat(32), restore_owner: OWN, restore_instance: 'inst1',
      restore_name: 'web', restore_image: 'nginx:1', restore_stack: 'proj', ...over,
    });

    it.skipIf(!hasSh)('restores the row labels on an unowned, non-risky candidate and keeps them', () => {
      restoreFake();
      const r = restore();
      expect(r.error).toBeNull();
      const args = calls().find((c) => c.startsWith('create '))!;
      expect(args).toContain(`--label=bosun.own.id=${'1'.repeat(32)}`);
      expect(args).toContain(`--label=bosun.own.owner=${OWN}`);
      expect(args).toContain('--label=bosun.own.instance=inst1');
    });

    it.skipIf(!hasSh)('refuses when the candidate no longer matches the row', () => {
      restoreFake('other');
      const r = restore();
      expect(r.error).toContain('no longer matches the suggestion');
      expect(calls().some((c) => c.startsWith('create '))).toBe(false);
    });

    it.skipIf(!hasSh)('removes one orphaned volume after checking its labels on the host', () => {
      fake(`case "$*" in
  'inspect --type volume --format '*) printf 'bosun.own.id=${'1'.repeat(32)}\\nbosun.own.owner=${OWN}\\n' ;;
  *) exit 0 ;;
esac`);
      const r = run('own_remove.sh', { kind: 'volume', name: 'data', owner: OWN, id: '1'.repeat(32) });
      expect(r.error).toBeNull();
      expect(calls()).toContain('volume rm data');
    });

    it.skipIf(!hasSh)('never removes a risky container for the orphan sweep', () => {
      fake(`case "$*" in
  'inspect --type container --format {{range $k'*) printf 'bosun.own.id=${'1'.repeat(32)}\\nbosun.own.owner=${OWN}\\n' ;;
  *HostConfig.Privileged*) echo 'true|host||||0|0|0|0||' ;;
  *) exit 0 ;;
esac`);
      const r = run('own_remove.sh', { kind: 'container', name: 'web', owner: OWN, id: '1'.repeat(32) });
      expect(r.error).toContain('privileged or risky');
      expect(calls().some((c) => c.startsWith('rm '))).toBe(false);
    });
  });

});
