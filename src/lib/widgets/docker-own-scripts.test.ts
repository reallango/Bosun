import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { dockerScriptText } from '../../../test/docker-script-text';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { spawnSync } from 'child_process';
import { buildScriptInvocation, parseScriptOutput } from './runtime/script-run';

const hasSh = process.platform !== 'win32' && spawnSync('sh', ['-c', 'exit 0']).status === 0;
const script = dockerScriptText;

// The label fixtures live in one directory per object, one file per label key, so a value can contain a newline, a CR or a
// tab exactly like a forged Docker label. `labelq` answers the two inspect formats lib/own.sh uses: the key list and the
// three values separated by \037.
const LABELQ = `#!/bin/sh
d=$1; fmt=$2
case "$fmt" in
  *'range $k'*)
    [ -d "$d" ] || exit 0
    for f in "$d"/*; do [ -f "$f" ] && basename "$f"; done
    exit 0 ;;
  *'bosun.own.stack'*)
    [ -f "$d/bosun.own.stack" ] && cat "$d/bosun.own.stack" ;;
  *)
    s=""; o=""; i=""
    [ -f "$d/bosun.own.id" ] && s=$(cat "$d/bosun.own.id")
    [ -f "$d/bosun.own.owner" ] && o=$(cat "$d/bosun.own.owner")
    [ -f "$d/bosun.own.instance" ] && i=$(cat "$d/bosun.own.instance")
    printf '%s\\037%s\\037%s' "$s" "$o" "$i" ;;
esac`;
const LABEL_CASE = `  *Labels*)
    fmt=''; for a in "$@"; do case "$a" in *'{'*) fmt=$a ;; esac; done
    case "$*" in image\\ inspect*) ldir="$IMGDIR" ;; *) ldir="$LABELSDIR" ;; esac
    "$LABELQ" "$ldir" "$fmt" ;;
`;

let bin = '';
let log = '';
const labelsDir = () => path.join(bin, 'labels.d');
const imageLabelsDir = () => path.join(bin, 'image-labels.d');
/** Write `key=value` lines as one file per key (a key repeated keeps the last value, like Docker's label map). */
const writeLabels = (text: string, dir = labelsDir()) => {
  fs.rmSync(dir, { recursive: true, force: true });
  fs.mkdirSync(dir, { recursive: true });
  for (const line of String(text).split('\n')) {
    if (!line) continue;
    const i = line.indexOf('=');
    if (i < 0) continue;
    fs.writeFileSync(path.join(dir, line.slice(0, i)), line.slice(i + 1));
  }
};
const writeLabel = (key: string, value: string, dir = labelsDir()) => {
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, key), value);
};
beforeEach(() => {
  bin = fs.mkdtempSync(path.join(os.tmpdir(), 'bosun-own-'));
  log = path.join(bin, 'calls.log');
  fs.writeFileSync(log, '');
  fs.writeFileSync(path.join(bin, 'labelq'), LABELQ, { mode: 0o755 });
  fs.mkdirSync(labelsDir(), { recursive: true });
  fs.mkdirSync(imageLabelsDir(), { recursive: true });
});

describe('re-attach restore and the orphan sweep remover', () => {
    const restoreFake = (stack = 'proj') => {
      writeLabels('');
      writeLabels('', imageLabelsDir());
      fs.writeFileSync(path.join(bin, 'facts.txt'), 'false|bridge||||0|0|0|0||\n');
      fake(`case "$*" in
  ps*) exit 0 ;;
  *'{$T :='*) tok=\${*#*:= \\"}; tok=\${tok%%\\"*}; printf '%s ID ${ID}\\n%s RUN false\\n%s IMG nginx:1\\n%s LBL com.docker.compose.project=${stack}\\n%s SHM 67108864\\n%s RPN no 0\\n' "$tok" "$tok" "$tok" "$tok" "$tok" "$tok" ;;
  *HostConfig.Privileged*) cat "${path.join(bin, 'facts.txt')}" ;;
  *'{{.State.Running}} {{.State.Restarting}}'*) echo 'true false' ;;
  'inspect --type container --format {{.Image}}'*) echo image1 ;;
${LABEL_CASE}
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

    it.skipIf(!hasSh)('refuses an image with bosun.own.* labels in full-permission mode too', () => {
      restoreFake();
      writeLabels(`bosun.own.id=${'1'.repeat(32)}\n`, imageLabelsDir());
      const r = run('container_recreate.sh', { name: 'web', settings: 'name=web\nimage=nginx:1\n' }, { BOSUN_PRINCIPAL_ID: OWN });
      expect(r.error).toContain('carries bosun.own.* labels, which are reserved for Bosun');
      expect(calls().some((c) => c.startsWith('create ') || c.startsWith('rename '))).toBe(false);
    });

    it.skipIf(!hasSh)('refuses when the candidate no longer matches the row', () => {
      restoreFake('other');
      const r = restore();
      expect(r.error).toContain('no longer matches the suggestion');
      expect(calls().some((c) => c.startsWith('create '))).toBe(false);
    });

    it.skipIf(!hasSh)('removes one orphaned volume after checking its labels on the host', () => {
      writeLabels(`bosun.own.id=${'1'.repeat(32)}\nbosun.own.owner=${OWN}\n`);
      fake(`case "$*" in
  ps*) exit 0 ;;
${LABEL_CASE}
  *) exit 0 ;;
esac`);
      const r = run('own_remove.sh', { kind: 'volume', name: 'data', owner: OWN, id: '1'.repeat(32) });
      expect(r.error).toBeNull();
      expect(calls()).toContain('volume rm data');
    });

    it.skipIf(!hasSh)('never removes a risky container for the orphan sweep', () => {
      writeLabels(`bosun.own.id=${'1'.repeat(32)}\nbosun.own.owner=${OWN}\n`);
      fake(`case "$*" in
  ps*) exit 0 ;;
  *HostConfig.Privileged*) echo 'true|host||||0|0|0|0||' ;;
${LABEL_CASE}
  *) exit 0 ;;
esac`);
      const r = run('own_remove.sh', { kind: 'container', name: 'web', owner: OWN, id: '1'.repeat(32) });
      expect(r.error).toContain('privileged or risky');
      expect(calls().some((c) => c.startsWith('rm '))).toBe(false);
    });
});

afterEach(() => { fs.rmSync(bin, { recursive: true, force: true }); });

const fake = (body: string) => fs.writeFileSync(path.join(bin, 'docker'), `#!/bin/sh\necho "$*" >> "$LOG"\n${body}\n`, { mode: 0o755 });
const calls = () => fs.readFileSync(log, 'utf8').split('\n').filter(Boolean);
const run = (file: string, params: Record<string, string> = {}, env: Record<string, string> = {}) => {
  const inv = buildScriptInvocation('linux', script(file), params);
  const res = spawnSync('sh', ['-c', inv.command], {
    input: inv.stdin, encoding: 'utf8', env: {
      ...process.env, PATH: `${bin}:${process.env.PATH}`, LOG: log,
      LABELQ: path.join(bin, 'labelq'), LABELSDIR: labelsDir(), IMGDIR: imageLabelsDir(), ...env,
    },
  });
  const stdout = res.stdout || '';
  return { ...parseScriptOutput(stdout), stdout, stderr: res.stderr || '', status: res.status };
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
  writeLabels(labels);
  fs.writeFileSync(path.join(bin, 'facts.txt'), `${facts}\n`);
  fake(`case "$*" in
  ps*) exit 0 ;;
  *'{$T :='*) tok=\${*#*:= \\"}; tok=\${tok%%\\"*}; printf '%s ID ${ID}\\n%s RUN false\\n%s IMG nginx:1\\n%s LBL com.docker.compose.project=proj\\n%s SHM 67108864\\n%s RPN no 0\\n' "$tok" "$tok" "$tok" "$tok" "$tok" "$tok"
    for k in bosun.own.id bosun.own.owner bosun.own.instance; do
      [ -f "$LABELSDIR/$k" ] || continue
      printf '%s LBL %s=%s\\n' "$tok" "$k" "$(cat "$LABELSDIR/$k")"
    done ;;
  *HostConfig.Privileged*) cat "${path.join(bin, 'facts.txt')}" ;;
  *'{{.State.Running}} {{.State.Restarting}}'*) echo 'true false' ;;
  *'{{.Name}}'*) echo /web ;;
  'inspect --type container --format {{.Image}}'*) echo image1 ;;
  'inspect --type container --format {{.Id}} web-bosun-old') exit 1 ;;
${LABEL_CASE}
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
      writeLabels(`bosun.own.id=${'1'.repeat(32)}\n`, imageLabelsDir());
      fake(`case "$*" in
  ps*) exit 0 ;;
${LABEL_CASE}
  *) exit 0 ;;
esac`);
      const r = create(base);
      expect(r.error).toContain('carries bosun.own.* labels');
      expect(calls().some((c) => c.startsWith('create '))).toBe(false);
    });

    it.skipIf(!hasSh)('refuses an image with bosun.own.* labels in full-permission mode too', () => {
      writeLabels(`bosun.own.id=${'1'.repeat(32)}\n`, imageLabelsDir());
      fake(`case "$*" in
  ps*) exit 0 ;;
${LABEL_CASE}
  *) exit 0 ;;
esac`);
      const r = create(base, { BOSUN_PRINCIPAL_ID: OWN });
      expect(r.error).toContain('carries bosun.own.* labels, which are reserved for Bosun');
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
      writeLabels(OWNER_LABEL);
      writeLabels(OTHER_LABEL, path.join(bin, 'labels-other.d'));
      fake(`case "$*" in
  'ps -aq --filter label=bosun.own.instance=inst1') printf 'c1\\nc2\\n' ;;
  'network ls -q --filter label=bosun.own.instance=inst1') echo n1 ;;
  'volume ls -q --filter label=bosun.own.instance=inst1') echo v1 ;;
  *HostConfig.Privileged*) echo 'false|bridge||||0|0|0|0||' ;;
  'inspect --type container --format {{.Image}}'*) echo image1 ;;
  *Labels*)
    fmt=''; for a in "$@"; do case "$a" in *'{'*) fmt=$a ;; esac; done
    case "$*" in image\\ inspect*) ldir="$IMGDIR" ;; *c2) ldir="${path.join(bin, 'labels-other.d')}" ;; *) ldir="$LABELSDIR" ;; esac
    "$LABELQ" "$ldir" "$fmt" ;;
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

    for (const key of ['env_file', 'build', 'develop', 'provider', 'profiles', 'label_file', 'extends', 'include', 'configs', 'secrets']) {
      it.skipIf(!hasSh)(`rejects ${key} in the raw compose text under docker.own`, () => {
        fake('case "$*" in ps*) exit 0 ;; *) exit 0 ;; esac');
        const yaml = `services:\n  web:\n    image: nginx:1\n    ${key}: x\n`;
        const r = run('stack_deploy.sh', { name: 'test', source: 'editor', yaml }, ownEnv);
        expect(r.error).toContain(`the compose file uses ${key}`);
      });
    }

    for (const [label, yaml] of [
      ['YAML tags', 'services:\n  web:\n    image: !reset nginx\n'],
      ['merge keys', 'services:\n  web:\n    image: nginx\n    <<: *base\n'],
      ['${VAR}', 'services:\n  web:\n    image: nginx\n    environment:\n      A: ${HOME}\n'],
      ['$VAR', 'services:\n  web:\n    image: nginx\n    environment:\n      A: $HOME\n'],
    ] as const) {
      it.skipIf(!hasSh)(`rejects ${label} in the raw compose text under docker.own`, () => {
        fake('case "$*" in ps*) exit 0 ;; *) exit 0 ;; esac');
        const r = run('stack_deploy.sh', { name: 'test', source: 'editor', yaml }, ownEnv);
        expect(r.error).toMatch(/YAML tags|merge keys|host environment interpolation/);
      });
    }

    it.skipIf(!hasSh)('allows the $$ escape for a literal dollar', () => {
      fake('case "$*" in ps*) exit 0 ;; *) exit 0 ;; esac');
      const yaml = 'services:\n  web:\n    image: nginx:1\n    environment:\n      PRICE: $$5\n';
      const r = run('stack_deploy.sh', { name: 'test', source: 'editor', yaml }, ownEnv);
      expect(r.error).not.toMatch(/host environment interpolation/);
    });

    it.skipIf(!hasSh)('refuses a user-supplied .env file under docker.own', () => {
      fake('case "$*" in ps*) exit 0 ;; *) exit 0 ;; esac');
      const yaml = 'services:\n  web:\n    image: nginx:1\n';
      const r = run('stack_deploy.sh', { name: 'test', source: 'editor', yaml, env: 'A=1\n' }, ownEnv);
      expect(r.error).toContain('A .env file is not available under docker.own');
    });
  });

  describe('the ownership scan', () => {
    it.skipIf(!hasSh)('reports only Bosun\'s labels, the compose project, the image and the flags as JSON', () => {
      const sep = '\\037';
      writeLabels(`bosun.own.id=${'1'.repeat(32)}\nbosun.own.owner=${OWN}\nbosun.own.instance=inst1\n`);
      writeLabels(`bosun.own.id=${'2'.repeat(32)}\nbosun.own.owner=${OTHER}\n`, path.join(bin, 'labels-net.d'));
      writeLabels('', path.join(bin, 'labels-vol.d'));
      fake(`case "$1" in
  ps)
    case "$*" in *'--format {{.ID}}'*) printf 'c1\n' ;; esac
    exit 0 ;;
  network)
    if [ "$2" = inspect ]; then
      case "$*" in *'--type'*) echo 'unknown flag: --type' >&2; exit 1 ;; esac
      printf 'n1${sep}net1${sep}proj\n'
    else echo n1; fi
    exit 0 ;;
  volume)
    if [ "$2" = inspect ]; then
      case "$*" in *'--type'*) echo 'unknown flag: --type' >&2; exit 1 ;; esac
      printf 'v1${sep}proj\n'
    else echo v1; fi
    exit 0 ;;
  image) exit 0 ;;
  inspect)
    case "$*" in
      *'--type container --format {{.Image}}'*) echo image1 ;;
      *'--type container --format {{.Id}}'*) printf 'c1${sep}/web${sep}nginx:1${sep}image1${sep}false${sep}bridge${sep}${sep}${sep}${sep}0${sep}0${sep}0${sep}0${sep}${sep}${sep}proj\n' ;;
      *'--type network --format {{.Id}}'*) printf 'n1${sep}net1${sep}proj\n' ;;
      *'--type volume --format {{.Name}}'*) printf 'v1${sep}proj\n' ;;
      *Labels*)
        fmt=''; for a in "$@"; do case "$a" in *'{'*) fmt=$a ;; esac; done
        case "$*" in *n1) ldir="${path.join(bin, 'labels-net.d')}" ;; *v1) ldir="${path.join(bin, 'labels-vol.d')}" ;; *) ldir="$LABELSDIR" ;; esac
        "$LABELQ" "$ldir" "$fmt" ;;
    esac ;;
  *) exit 0 ;;
esac`);
      const r = run('own_scan.sh');
      expect(r.error).toBeNull();
      const parsed = JSON.parse(r.lines.find((l) => l.trim().startsWith('{"objects"'))!) as { objects: Array<Record<string, unknown>> };
      expect(parsed.objects).toEqual(expect.arrayContaining([
        expect.objectContaining({ kind: 'container', name: 'web', label_id: '1'.repeat(32), owner: OWN, instance: 'inst1', stack: 'proj', privileged: false, risky: false, tampered: false }),
        expect.objectContaining({ kind: 'network', name: 'net1', label_id: '2'.repeat(32), owner: OTHER, stack: 'proj', tampered: false }),
        expect.objectContaining({ kind: 'volume', name: 'v1', label_id: '', owner: '', stack: 'proj', tampered: false }),
      ]));
    });

    it.skipIf(!hasSh)('reports networks and volumes even when the docker stub rejects network/volume inspect --type like the real CLI', () => {
      const sep = '\\037';
      writeLabels(`bosun.own.id=${'1'.repeat(32)}\nbosun.own.owner=${OWN}\nbosun.own.instance=inst-c\n`);
      writeLabels(`bosun.own.id=${'2'.repeat(32)}\nbosun.own.owner=${OWN}\nbosun.own.instance=inst-net\n`, path.join(bin, 'labels-net-owned.d'));
      writeLabels('', path.join(bin, 'labels-net-unowned.d'));
      writeLabels(`bosun.own.id=${'3'.repeat(32)}\nbosun.own.owner=${OWN}\nbosun.own.instance=inst-net\n`, path.join(bin, 'labels-net-project.d'));
      writeLabels(`bosun.own.id=${'4'.repeat(32)}\nbosun.own.owner=${OWN}\nbosun.own.instance=inst-vol\n`, path.join(bin, 'labels-vol-owned.d'));
      writeLabels('', path.join(bin, 'labels-vol-unowned.d'));
      writeLabels(`bosun.own.id=${'5'.repeat(32)}\nbosun.own.owner=${OWN}\nbosun.own.instance=inst-vol\n`, path.join(bin, 'labels-vol-project.d'));
      fake(`case "$1" in
  ps)
    case "$*" in *'--format {{.ID}}'*) printf 'c1\\n' ;; esac
    exit 0 ;;
  network)
    case "$2" in
      ls) printf 'n1\\nn2\\nn3\\n' ;;
      inspect)
        case "$*" in *'--type'*) echo 'unknown flag: --type' >&2; exit 1 ;; esac
        case "$*" in
          *n1*) printf 'n1${sep}net-owned${sep}\\n' ;;
          *n2*) printf 'n2${sep}net-unowned${sep}\\n' ;;
          *n3*) printf 'n3${sep}net-project${sep}proj\\n' ;;
        esac ;;
    esac
    exit 0 ;;
  volume)
    case "$2" in
      ls) printf 'vol-owned\\nvol-unowned\\nvol-project\\n' ;;
      inspect)
        case "$*" in *'--type'*) echo 'unknown flag: --type' >&2; exit 1 ;; esac
        case "$*" in
          *vol-owned*) printf 'vol-owned${sep}\\n' ;;
          *vol-unowned*) printf 'vol-unowned${sep}\\n' ;;
          *vol-project*) printf 'vol-project${sep}proj\\n' ;;
        esac ;;
    esac
    exit 0 ;;
  image) exit 0 ;;
  inspect)
    case "$*" in
      *'--type container --format {{.Image}}'*) echo image1 ;;
      *'--type container --format {{.Id}}'*) printf 'c1${sep}/web${sep}nginx:1${sep}image1${sep}false${sep}bridge${sep}${sep}${sep}${sep}0${sep}0${sep}0${sep}0${sep}${sep}${sep}\\n' ;;
      *Labels*)
        fmt=''; for a in "$@"; do case "$a" in *'{'*) fmt=$a ;; esac; done
        case "$*" in
          *n1*) ldir="${path.join(bin, 'labels-net-owned.d')}" ;;
          *n2*) ldir="${path.join(bin, 'labels-net-unowned.d')}" ;;
          *n3*) ldir="${path.join(bin, 'labels-net-project.d')}" ;;
          *vol-owned*) ldir="${path.join(bin, 'labels-vol-owned.d')}" ;;
          *vol-unowned*) ldir="${path.join(bin, 'labels-vol-unowned.d')}" ;;
          *vol-project*) ldir="${path.join(bin, 'labels-vol-project.d')}" ;;
          *) ldir="$LABELSDIR" ;;
        esac
        "$LABELQ" "$ldir" "$fmt" ;;
    esac ;;
  *) exit 0 ;;
esac`);
      const r = run('own_scan.sh');
      expect(r.error).toBeNull();
      const parsed = JSON.parse(r.stdout.trim()) as { objects: Array<Record<string, unknown>> };
      expect(parsed.objects).toEqual(expect.arrayContaining([
        expect.objectContaining({ kind: 'container', name: 'web', label_id: '1'.repeat(32), owner: OWN }),
        expect.objectContaining({ kind: 'network', name: 'net-owned', label_id: '2'.repeat(32), owner: OWN, instance: 'inst-net', stack: '', tampered: false }),
        expect.objectContaining({ kind: 'network', name: 'net-unowned', label_id: '', owner: '', stack: '', tampered: false }),
        expect.objectContaining({ kind: 'network', name: 'net-project', label_id: '3'.repeat(32), owner: OWN, stack: 'proj' }),
        expect.objectContaining({ kind: 'volume', name: 'vol-owned', label_id: '4'.repeat(32), owner: OWN, instance: 'inst-vol', stack: '', tampered: false }),
        expect.objectContaining({ kind: 'volume', name: 'vol-unowned', label_id: '', owner: '', stack: '', tampered: false }),
        expect.objectContaining({ kind: 'volume', name: 'vol-project', label_id: '5'.repeat(32), owner: OWN, stack: 'proj' }),
      ]));
      expect(calls().some((c) => c.startsWith('network inspect --type'))).toBe(false);
      expect(calls().some((c) => c.startsWith('volume inspect --type'))).toBe(false);
    });

    it.skipIf(!hasSh)('fails the scan loudly when an inspect fails instead of dropping the object', () => {
      fake(`case "$1" in
  ps)
    case "$*" in *'--format {{.ID}}'*) exit 0 ;; esac
    exit 0 ;;
  network)
    case "$2" in
      ls) echo n1 ;;
      inspect) echo 'boom' >&2; exit 1 ;;
    esac
    exit 0 ;;
  volume) exit 0 ;;
  *) exit 0 ;;
esac`);
      const r = run('own_scan.sh');
      expect(r.status).not.toBe(0);
      expect(r.stderr).toContain('docker network inspect failed for network n1');
      expect(r.stdout).not.toContain('"objects"');
    });

    it.skipIf(!hasSh)('prints one JSON document and an empty stack for an object without a compose project', () => {
      const sep = '\\037';
      writeLabels(`bosun.own.id=${'1'.repeat(32)}\nbosun.own.owner=${OWN}\n`);
      fake(`case "$1" in
  ps)
    case "$*" in *'--format {{.ID}}'*) printf 'c1\n' ;; esac
    exit 0 ;;
  network|volume) exit 0 ;;
  image) exit 0 ;;
  inspect)
    case "$*" in
      *'inspect --type container --format {{.Image}}'*) echo image1 ;;
      *'inspect --type container --format {{.Id}}'*) printf 'c1${sep}/web${sep}nginx:1${sep}image1${sep}false${sep}bridge${sep}${sep}${sep}${sep}0${sep}0${sep}0${sep}0${sep}${sep}${sep}\n' ;;
      *Labels*)
        fmt=''; for a in "$@"; do case "$a" in *'{'*) fmt=$a ;; esac; done
        "$LABELQ" "$LABELSDIR" "$fmt" ;;
    esac ;;
  *) exit 0 ;;
esac`);
      const r = run('own_scan.sh');
      expect(r.error).toBeNull();
      expect(r.stdout).not.toMatch(/^\[step\]/m);
      expect(r.stdout).not.toContain('<no value>');
      expect(r.stdout.trim().startsWith('{')).toBe(true);
      const parsed = JSON.parse(r.stdout.trim()) as { objects: Array<Record<string, unknown>> };
      expect(parsed.objects[0]).toMatchObject({ kind: 'container', name: 'web', stack: '', owner: OWN });
    });

    it.skipIf(!hasSh)('reports a newline, CR, tab, over-long or duplicate-key label as tampered for every kind', () => {
      const sep = '\\037';
      writeLabels(`bosun.own.id=${'1'.repeat(32)}\nbosun.own.owner=zzz\nbosun.own.owner=apikey:attacker\n`);
      writeLabel('bosun.own.owner', `zzz\nbosun.own.owner=apikey:attacker`, path.join(bin, 'labels-c.d'));
      writeLabel('bosun.own.id', '1'.repeat(32), path.join(bin, 'labels-c.d'));
      writeLabel('bosun.own.owner', OWN, path.join(bin, 'labels-n.d'));
      writeLabel('bosun.own.extra', 'x', path.join(bin, 'labels-n.d'));
      writeLabel('bosun.own.id', '1'.repeat(32), path.join(bin, 'labels-v.d'));
      writeLabel('bosun.own.owner', `user:${'a'.repeat(200)}`, path.join(bin, 'labels-v.d'));
      writeLabel('bosun.own.instance', 'Bad_Instance', path.join(bin, 'labels-v.d'));
      fake(`case "$*" in
  'ps -a --format {{.ID}}'*) printf 'c1\n' ;;
  'ps'|'ps '*) exit 0 ;;
  'network ls --format {{.ID}}'*) echo n1 ;;
  'volume ls --format {{.Name}}'*) echo v1 ;;
  'inspect --type container --format {{.Image}}'*) echo image1 ;;
  'inspect --type container --format {{.Id}}'*) printf 'c1${sep}/web${sep}nginx:1${sep}image1${sep}false${sep}bridge${sep}${sep}${sep}${sep}0${sep}0${sep}0${sep}0${sep}${sep}${sep}\n' ;;
  'network inspect --format {{.Id}}'*) printf 'n1${sep}net1${sep}\n' ;;
  'volume inspect --format {{.Name}}'*) printf 'v1${sep}\n' ;;
  *Labels*)
    fmt=''; for a in "$@"; do case "$a" in *'{'*) fmt=$a ;; esac; done
    case "$*" in image\\ inspect*) ldir="$IMGDIR" ;; *c1) ldir="${path.join(bin, 'labels-c.d')}" ;; *n1) ldir="${path.join(bin, 'labels-n.d')}" ;; *v1) ldir="${path.join(bin, 'labels-v.d')}" ;; *) ldir="$LABELSDIR" ;; esac
    "$LABELQ" "$ldir" "$fmt" ;;
  *) exit 0 ;;
esac`);
      const r = run('own_scan.sh');
      expect(r.error).toBeNull();
      const parsed = JSON.parse(r.lines.find((l) => l.trim().startsWith('{"objects"'))!) as { objects: Array<Record<string, unknown>> };
      for (const kind of ['container', 'network', 'volume']) {
        expect(parsed.objects.find((o) => o.kind === kind)).toMatchObject({ tampered: true, label_id: '', owner: '' });
      }
    });
  });
  describe('re-attach restore and the orphan sweep remover', () => {
    const restoreFake = (stack = 'proj') => {
      writeLabels('');
      writeLabels('', imageLabelsDir());
      fs.writeFileSync(path.join(bin, 'facts.txt'), 'false|bridge||||0|0|0|0||\n');
      fake(`case "$*" in
  ps*) exit 0 ;;
  *'{$T :='*) tok=\${*#*:= \\"}; tok=\${tok%%\\"*}; printf '%s ID ${ID}\\n%s RUN false\\n%s IMG nginx:1\\n%s LBL com.docker.compose.project=${stack}\\n%s SHM 67108864\\n%s RPN no 0\\n' "$tok" "$tok" "$tok" "$tok" "$tok" "$tok" ;;
  *HostConfig.Privileged*) cat "${path.join(bin, 'facts.txt')}" ;;
  *'{{.State.Running}} {{.State.Restarting}}'*) echo 'true false' ;;
  'inspect --type container --format {{.Image}}'*) echo image1 ;;
${LABEL_CASE}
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
      writeLabels(`bosun.own.id=${'1'.repeat(32)}\nbosun.own.owner=${OWN}\n`);
      fake(`case "$*" in
  ps*) exit 0 ;;
${LABEL_CASE}
  *) exit 0 ;;
esac`);
      const r = run('own_remove.sh', { kind: 'volume', name: 'data', owner: OWN, id: '1'.repeat(32) });
      expect(r.error).toBeNull();
      expect(calls()).toContain('volume rm data');
    });

    it.skipIf(!hasSh)('never removes a risky container for the orphan sweep', () => {
      writeLabels(`bosun.own.id=${'1'.repeat(32)}\nbosun.own.owner=${OWN}\n`);
      fake(`case "$*" in
  ps*) exit 0 ;;
  *HostConfig.Privileged*) echo 'true|host||||0|0|0|0||' ;;
${LABEL_CASE}
  *) exit 0 ;;
esac`);
      const r = run('own_remove.sh', { kind: 'container', name: 'web', owner: OWN, id: '1'.repeat(32) });
      expect(r.error).toContain('privileged or risky');
      expect(calls().some((c) => c.startsWith('rm '))).toBe(false);
    });
  });

});
