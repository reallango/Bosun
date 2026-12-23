import { afterEach, describe, expect, it } from 'vitest';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { spawnSync } from 'child_process';
import { buildScriptInvocation } from './runtime/script-run';
import { composeScript } from './runtime/script-compose.js';

/**
 * The revert cleanup runs against a stateful fake libvirt/qemu-img that behaves like libvirt 12.2 on an Unraid host:
 * a revert rewrites the snapshot's own XML with multi-line <disk> elements and leaves <disk>.<epoch> and <iso>.<epoch>
 * overlays, a live change-media fails, and snapshot-create --redefine validates the document. Every step of the real
 * sequence is checked: every referenced file exists, the definition is startable, both snapshots still resolve, and
 * only truly orphaned files are gone.
 */
const vmDir = path.join(process.cwd(), 'widgets/vm');
const fake = path.join(process.cwd(), 'src/lib/widgets/__fixtures__/vm-fake-libvirt.js');
const UUID = 'b8b78ee2-50c9-49ec-ade2-82f76d0b16c9';
const manifest = JSON.parse(fs.readFileSync(path.join(vmDir, 'manifest.json'), 'utf8'));
const scriptSpec = (id: string) => manifest.widgets[0].spec.scripts[id];
const includesFor = (id: string) => scriptSpec(id).include?.linux ?? [];
const composed = (name: string) =>
  composeScript(
    fs.readFileSync(path.join(vmDir, 'scripts', name), 'utf8'),
    includesFor(name.replace(/\.sh$/, '').replace(/-/g, '_')).map((f: string) =>
      fs.readFileSync(path.join(vmDir, f), 'utf8')),
  );
const fragments = ['lib/common.sh', 'lib/libvirt_manage.sh', 'lib/snapshot.sh', 'lib/vmfiles.sh']
  .map(f => fs.readFileSync(path.join(vmDir, 'scripts', f), 'utf8')).join('\n');

const TOOLS = ['sh', 'sed', 'grep', 'cut', 'tr', 'date', 'head', 'tail', 'wc', 'cat', 'env', 'mktemp', 'rm',
  'awk', 'mkdir', 'rmdir', 'basename', 'dirname', 'find', 'sleep', 'chmod', 'id', 'stat', 'install', 'cp', 'mv', 'tee',
  'sort', 'cmp', 'ln', 'timeout', 'nohup', 'ps'];

interface World {
  root: string;
  bin: string;
  statePath: string;
  folder: string;
  isos: string;
  disk: string;
  iso: string;
  nvram: string;
  loader: string;
  uid: number;
  log: string;
  second?: { folder: string; disk: string; nvram: string; loader: string; uuid: string };
}

const worlds: string[] = [];
afterEach(() => {
  while (worlds.length) {
    const dir = worlds.pop()!;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

function baseDef(w: Omit<World, 'bin' | 'statePath' | 'log'>, cdrom = true) {
  const disks: Array<Record<string, unknown>> = [
    { target: 'vda', device: 'disk', source: w.disk, format: 'qcow2', backing: null },
  ];
  if (cdrom) disks.push({ target: 'sda', device: 'cdrom', source: w.iso, format: 'raw', backing: null });
  return { nvram: w.nvram, loader: w.loader, disks };
}

function makeWorld(opts: { running?: boolean; cdrom?: boolean; second?: boolean; name?: string } = {}): World {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'vm-flow-'));
  worlds.push(root);
  const bin = path.join(root, 'bin');
  const name = opts.name ?? 'vfix';
  const folder = path.join(root, 'var/lib/libvirt/images', name);
  const isos = path.join(root, 'isos');
  const nvramDir = path.join(root, 'etc/libvirt/qemu/nvram');
  const loaderDir = path.join(root, 'usr/share/qemu/ovmf-x64');
  for (const d of [bin, folder, isos, nvramDir, loaderDir, path.join(root, 'tmp')]) fs.mkdirSync(d, { recursive: true });
  const disk = path.join(folder, 'vdisk1');
  const iso = path.join(isos, 'alpine-virt.iso');
  const nvram = path.join(nvramDir, UUID + '_VARS-pure-efi.fd');
  const loader = path.join(loaderDir, 'OVMF_CODE-pure-efi.fd');
  for (const f of [disk, iso, nvram, loader]) fs.writeFileSync(f, '');
  for (const tool of TOOLS) {
    const found = spawnSync('sh', ['-c', `command -v ${tool}`], { encoding: 'utf8' }).stdout.trim();
    if (found) fs.symlinkSync(found, path.join(bin, tool));
  }
  for (const tool of ['virsh', 'qemu-img']) {
    fs.writeFileSync(path.join(bin, tool), `#!/bin/sh\nexec "${process.execPath}" "${fake}" ${tool} "$@"\n`, { mode: 0o755 });
  }
  const w: World = {
    root, bin, statePath: path.join(root, 'state.json'), folder, isos, disk, iso, nvram, loader,
    uid: typeof process.getuid === 'function' ? process.getuid() : 0, log: path.join(root, 'calls.log'),
  };
  const def = baseDef(w, opts.cdrom !== false);
  let second: World['second'];
  const state: Record<string, unknown> = {
    uuid: UUID,
    name,
    state: opts.running ? 'running' : 'shut off',
    clock: 0,
    domains: { [name]: { live: def, inactive: JSON.parse(JSON.stringify(def)), snapshots: {}, current: null as string | null } },
    files: { [disk]: { format: 'qcow2', backing: null }, [iso]: { format: 'raw', backing: null } },
  };
  if (opts.second) {
    const otherUuid = 'c9c89ff3-61da-4afd-bef3-93a87e1c27da';
    const otherFolder = path.join(root, 'var/lib/libvirt/images/vother');
    const otherDisk = path.join(otherFolder, 'vdisk2.qcow2');
    const otherNvram = path.join(nvramDir, otherUuid + '_VARS-pure-efi.fd');
    const otherLoader = path.join(loaderDir, 'OVMF_CODE-pure-efi.fd');
    for (const d of [otherFolder]) fs.mkdirSync(d, { recursive: true });
    for (const f of [otherDisk, otherNvram, otherLoader]) fs.writeFileSync(f, '');
    const otherDef = {
      nvram: otherNvram,
      loader: otherLoader,
      disks: [
        { target: 'vda', device: 'disk', source: otherDisk, format: 'qcow2', backing: null },
        { target: 'sda', device: 'cdrom', source: iso, format: 'raw', backing: null },
      ],
    };
    (state.domains as Record<string, unknown>).vother = {
      uuid: otherUuid, state: 'shut off', live: otherDef, inactive: JSON.parse(JSON.stringify(otherDef)),
      snapshots: {}, current: null,
    };
    (state.files as Record<string, unknown>)[otherDisk] = { format: 'qcow2', backing: null };
    second = { folder: otherFolder, disk: otherDisk, nvram: otherNvram, loader: otherLoader, uuid: otherUuid };
  }
  fs.writeFileSync(w.statePath, JSON.stringify(state, null, 2));
  return { ...w, second };
}

function env(w: World): NodeJS.ProcessEnv {
  return {
    ...process.env,
    PATH: w.bin,
    HOME: w.root,
    TMPDIR: path.join(w.root, 'tmp'),
    BOSUN_TEST_ROOT: w.root,
    VM_FAKE_STATE: w.statePath,
    VM_FAKE_WORLD: w.root,
    VM_FAKE_LOG: w.log,
    VMF_ROOT_UID: String(w.uid),
  };
}

function runVm(w: World, name: string, params: Record<string, string>) {
  const inv = buildScriptInvocation('linux', composed(name), params);
  return spawnSync('sh', ['-c', inv.command], { input: inv.stdin, encoding: 'utf8', timeout: 120_000, env: env(w) });
}

function shell(w: World, body: string) {
  const script = `${fragments}\nvirsh_cmd='virsh -c qemu:///system'\nS=''\n${body}\n`;
  return spawnSync('sh', ['-c', script], { encoding: 'utf8', timeout: 120_000, env: env(w) });
}

const stateOf = (w: World) => JSON.parse(fs.readFileSync(w.statePath, 'utf8'));

/** Every source in a snapshot's <disks> list. */
function snapshotDisks(xml: string): string[] {
  const out: string[] = [];
  const re = /<disk\b[^>]*\bname=['"]([^'"]*)['"][^>]*>([\s\S]*?)<\/disk>/g;
  let m: RegExpExecArray | null;
  while ((m = re.exec(xml))) {
    const src = m[2].match(/<source\b[^>]*\bfile=['"]([^'"]*)['"]/);
    if (src) out.push(src[1]);
  }
  return out;
}

/** Every source in an embedded <domain>/<inactiveDomain> block of a snapshot. */
function embeddedSources(xml: string): string[] {
  const out: string[] = [];
  for (const block of [xml.match(/<domain\b[\s\S]*?<\/domain>/)?.[0] ?? '', xml.match(/<inactiveDomain\b[\s\S]*?<\/inactiveDomain>/)?.[0] ?? '']) {
    const re = /<source\b[^>]*\bfile=['"]([^'"]+)['"]/g;
    let m: RegExpExecArray | null;
    while ((m = re.exec(block))) out.push(m[1]);
  }
  return out;
}

function assertStep(w: World, allowOrphan: (p: string) => boolean = () => false) {
  const s = stateOf(w);
  const def = s.domains.vfix.inactive;
  for (const disk of def.disks) {
    if (disk.source) expect(fs.existsSync(disk.source), `the ${disk.target} source ${disk.source} is missing`).toBe(true);
  }
  expect(fs.existsSync(def.loader), 'the loader is missing').toBe(true);
  expect(fs.existsSync(def.nvram), 'the nvram is missing').toBe(true);
  for (const [name, snap] of Object.entries(s.domains.vfix.snapshots) as [string, { xml: string }][]) {
    for (const src of embeddedSources(snap.xml)) {
      expect(fs.existsSync(src), `snapshot ${name} names the missing file ${src}`).toBe(true);
    }
  }
  const inv = shell(w, `vmf_referenced '${UUID}' "$TMPDIR/refs" "$TMPDIR/errs" && vmf_invariant "$TMPDIR/refs" "$TMPDIR/errs"`);
  expect(inv.status, `invariant failed: ${inv.stdout}${inv.stderr}`).toBe(0);
  const plan = shell(w, `vmf_referenced '${UUID}' "$TMPDIR/refs" "$TMPDIR/errs" && vmf_other_refs '${UUID}' "$TMPDIR/others" && vmf_plan '${UUID}' '${w.folder}' "$TMPDIR/refs" "$TMPDIR/others" "$TMPDIR/plan" && cat "$TMPDIR/plan"`);
  expect(plan.status, plan.stderr).toBe(0);
  const orphans = plan.stdout.split('\n').filter(l => l.startsWith('orphan|')).filter(l => !allowOrphan(l.split('|')[1]));
  expect(orphans, 'an orphan file was left behind').toEqual([]);
}

describe('the full snapshot sequence on libvirt 12.2', () => {
  it('keeps every referenced file and removes only the stray overlays, then deletes the VM safely', () => {
    const w = makeWorld({ running: true });
    assertStep(w);

    let r = runVm(w, 'snapshot-create.sh', { backend: 'libvirt', id: UUID, name: 's1', description: '', memory: 'true', keep_last: '', media: 'keep', access: '' });
    expect(r.status, r.stdout + r.stderr).toBe(0);
    expect(r.stdout).toMatch(/^DONE Snapshot s1 created/);
    assertStep(w);

    r = runVm(w, 'snapshot-revert.sh', { backend: 'libvirt', id: UUID, snapshot: 's1', start_after: 'as-taken', media: 'keep', access: '' });
    expect(r.status, r.stdout + r.stderr).toBe(0);
    expect(r.stdout).toContain('The CD-ROM stays on an overlay until the VM is powered off.');
    assertStep(w);

    r = runVm(w, 'snapshot-create.sh', { backend: 'libvirt', id: UUID, name: 's2', description: '', memory: 'true', keep_last: '', media: 'keep', access: '' });
    expect(r.status, r.stdout + r.stderr).toBe(0);
    assertStep(w);

    r = runVm(w, 'snapshot-revert.sh', { backend: 'libvirt', id: UUID, snapshot: 's1', start_after: 'running', media: 'keep', access: '' });
    expect(r.status, r.stdout + r.stderr).toBe(0);
    assertStep(w);

    // Reverting to s2 off makes libvirt rewrite s2's own disk list and leaves the previous cdrom overlay behind.
    r = runVm(w, 'snapshot-revert.sh', { backend: 'libvirt', id: UUID, snapshot: 's2', start_after: 'off', media: 'keep', access: '' });
    expect(r.status, r.stdout + r.stderr).toBe(0);
    expect(r.stdout).toContain('The VM was powered off.');
    expect(r.stdout).toMatch(/Removed 1 stray overlay file:/);
    expect(r.stdout).toContain('Kept 3 overlay files that a snapshot still names.');
    // The fake keeps the ISO overlay the s2 creation left; it is not named, and the delete removes it below.
    assertStep(w, (p) => p.endsWith('/alpine-virt.1700000002'));
    expect(stateOf(w).state).toBe('shut off');

    // The cdrom overlay a snapshot still names is removed with the VM, but the shared ISO is not.
    const s2xml = stateOf(w).domains.vfix.snapshots.s2.xml;
    const namedIsoOverlay = (s2xml.match(/<source\b[^>]*\bfile=['"]([^'"]*alpine-virt\.[0-9]+)['"]/) || [])[1];
    expect(namedIsoOverlay).toBeTruthy();
    r = runVm(w, 'delete-vm.sh', { backend: 'libvirt', id: UUID, name: 'vfix', typed_name: 'vfix', force: 'true', delete_disks: 'true', access: '' });
    expect(r.status, r.stdout + r.stderr).toBe(0);
    expect(r.stdout).toContain('Kept ' + w.iso);
    expect(fs.existsSync(w.iso), 'the shared ISO was deleted').toBe(true);
    expect(fs.existsSync(namedIsoOverlay), 'the cdrom overlay was kept').toBe(false);
    // The revert to the current snapshot left a hard link of a file the definition still uses; the delete keeps it.
    expect(fs.existsSync(w.folder), 'the VM folder was removed although it holds a hard link').toBe(true);
    expect(fs.readdirSync(w.folder)).toEqual(['vdisk1.s1.qcow2']);
    expect(r.stdout).toContain('hard link of a file this VM still uses');
  });
});

describe('the orphan rule', () => {
  it('deletes nothing when a file the VM needs is missing', () => {
    const w = makeWorld({ running: true });
    let r = runVm(w, 'snapshot-create.sh', { backend: 'libvirt', id: UUID, name: 's1', description: '', memory: 'true', keep_last: '', media: 'keep', access: '' });
    expect(r.status, r.stdout + r.stderr).toBe(0);
    const s = stateOf(w);
    // A snapshot whose embedded definition names a file that is gone (the damaged fixture 06 state).
    s.domains.vfix.snapshots.s1.xml = s.domains.vfix.snapshots.s1.xml.replace(
      /(<inactiveDomain[\s\S]*?<source\b[^>]*\bfile=['"])[^'"]*/,
      '$1/mnt/user/domains/vfix/gone.qcow2',
    );
    fs.writeFileSync(w.statePath, JSON.stringify(s, null, 2));
    // A real orphan that the failed check must leave alone.
    const orphan = path.join(w.folder, 'vdisk1.999999');
    fs.writeFileSync(orphan, '');
    s.files[orphan] = { format: 'qcow2', backing: w.disk };
    fs.writeFileSync(w.statePath, JSON.stringify(s, null, 2));

    r = runVm(w, 'snapshot-revert.sh', { backend: 'libvirt', id: UUID, snapshot: 's1', start_after: 'off', media: 'keep', access: '' });
    expect(r.status).not.toBe(0);
    expect(r.stdout).toMatch(/^ERROR: Reverted vfix to s1, but these files are missing:/);
    expect(r.stdout).toContain('gone.qcow2');
    expect(fs.existsSync(orphan), 'an orphan was deleted although the invariant failed').toBe(true);
    expect(fs.existsSync(path.join(w.folder, '.bosun-trash'))).toBe(false);
  });

  it('keeps a file another virtual machine references', () => {
    const w = makeWorld({ running: true });
    const orphan = path.join(w.folder, 'vdisk1.999999');
    fs.writeFileSync(orphan, '');
    const s = stateOf(w);
    s.files[orphan] = { format: 'qcow2', backing: w.disk };
    fs.writeFileSync(w.statePath, JSON.stringify(s, null, 2));
    const others = path.join(w.root, 'others');
    fs.writeFileSync(others, orphan + '|def\n');
    const r = shell(w, `vmf_referenced '${UUID}' "$TMPDIR/refs" "$TMPDIR/errs" && vmf_plan '${UUID}' '${w.folder}' "$TMPDIR/refs" '${others}' "$TMPDIR/plan" && cat "$TMPDIR/plan"`);
    expect(r.status, r.stderr).toBe(0);
    expect(r.stdout).toContain(`keep|${orphan}|is used by another virtual machine`);
    expect(r.stdout).not.toContain(`orphan|${orphan}`);
  });

  it('keeps a hard link whose twin is referenced', () => {
    const w = makeWorld({ running: true });
    let r = runVm(w, 'snapshot-create.sh', { backend: 'libvirt', id: UUID, name: 's1', description: '', memory: 'true', keep_last: '', media: 'keep', access: '' });
    expect(r.status, r.stdout + r.stderr).toBe(0);
    const s = stateOf(w);
    const live = s.domains.vfix.live.disks.find((d: { target: string }) => d.target === 'vda');
    const twin = path.join(w.folder, 'vdisk1.888888');
    fs.linkSync(live.source, twin);
    s.files[twin] = { format: 'qcow2', backing: w.disk };
    fs.writeFileSync(w.statePath, JSON.stringify(s, null, 2));
    r = shell(w, `vmf_referenced '${UUID}' "$TMPDIR/refs" "$TMPDIR/errs" && vmf_other_refs '${UUID}' "$TMPDIR/others" && vmf_plan '${UUID}' '${w.folder}' "$TMPDIR/refs" "$TMPDIR/others" "$TMPDIR/plan" && cat "$TMPDIR/plan"`);
    expect(r.status, r.stderr).toBe(0);
    expect(r.stdout).not.toContain(`orphan|${twin}`);
  });

  it('removes no overlay when qemu-img is missing', () => {
    const w = makeWorld({ running: true });
    let r = runVm(w, 'snapshot-create.sh', { backend: 'libvirt', id: UUID, name: 's1', description: '', memory: 'true', keep_last: '', media: 'keep', access: '' });
    expect(r.status, r.stdout + r.stderr).toBe(0);
    const s = stateOf(w);
    const orphan = path.join(w.folder, 'vdisk1.999999');
    fs.writeFileSync(orphan, '');
    s.files[orphan] = { format: 'qcow2', backing: w.disk };
    fs.writeFileSync(w.statePath, JSON.stringify(s, null, 2));
    fs.rmSync(path.join(w.bin, 'qemu-img'));
    r = runVm(w, 'snapshot-revert.sh', { backend: 'libvirt', id: UUID, snapshot: 's1', start_after: 'as-taken', media: 'keep', access: '' });
    expect(r.status, r.stdout + r.stderr).toBe(0);
    expect(r.stdout).toContain('qemu-img is not installed, so no overlay file was removed.');
    expect(fs.existsSync(orphan)).toBe(true);
  });

  it('leaves the snapshot as it is when the redefine fails', () => {
    const w = makeWorld({ running: true });
    let r = runVm(w, 'snapshot-create.sh', { backend: 'libvirt', id: UUID, name: 's1', description: '', memory: 'true', keep_last: '', media: 'keep', access: '' });
    expect(r.status, r.stdout + r.stderr).toBe(0);
    const s = stateOf(w);
    const original = s.domains.vfix.snapshots.s1.xml
      .replace("<disk name='sda' snapshot='no'/>",
        "<disk name='sda' snapshot='external' type='file'>\n      <driver type='qcow2'/>\n      <source file='/missing/iso-overlay'/>\n    </disk>")
      .replace('<description>', '<description>BOSUN_FAKE_REDEFINE_FAIL ');
    s.domains.vfix.snapshots.s1.xml = original;
    fs.writeFileSync(w.statePath, JSON.stringify(s, null, 2));
    r = shell(w, `vmf_snapshot_repair '${UUID}' s1`);
    expect(r.status).not.toBe(0);
    expect(r.stdout).toContain('cannot redefine this snapshot');
    expect(stateOf(w).domains.vfix.snapshots.s1.xml).toContain('/missing/iso-overlay');
  });
});

describe('the experimental media trial', () => {
  const create = (w: World, name: string, media: string, confirm: string) =>
    runVm(w, 'snapshot-create.sh', {
      backend: 'libvirt', id: UUID, name, description: '', memory: 'true', keep_last: '', media, confirm_eject: confirm, access: '',
    });
  const revert = (w: World, snapshot: string, media: string, confirm: string) =>
    runVm(w, 'snapshot-revert.sh', {
      backend: 'libvirt', id: UUID, snapshot, start_after: 'as-taken', media, confirm_eject: confirm, access: '',
    });
  const log = (w: World) => fs.readFileSync(w.log, 'utf8');
  const mutations = (w: World) => log(w).split('\n').filter(l => / (snapshot-revert|snapshot-create|snapshot-create-as|change-media|destroy|undefine|snapshot-delete)\b/.test(l));

  it('refuses media=eject without confirm_eject and changes nothing', () => {
    const w = makeWorld({ running: true });
    let r = create(w, 's1', 'keep', 'no');
    expect(r.status, r.stdout + r.stderr).toBe(0);
    fs.writeFileSync(w.log, '');
    r = revert(w, 's1', 'eject', 'no');
    expect(r.status).not.toBe(0);
    expect(r.stdout).toContain('EJECT THE CD-ROM');
    expect(r.stdout).toContain('LOSE THE DISC');
    expect(r.stdout).toContain('Run again with confirm_eject=yes');
    expect(mutations(w)).toEqual([]);
    expect(stateOf(w).domains.vfix.current).toBe('s1');
    expect(fs.existsSync(path.join(w.folder, '.bosun-media-eject'))).toBe(false);

    fs.writeFileSync(w.log, '');
    r = create(w, 's2', 'eject', 'no');
    expect(r.status).not.toBe(0);
    expect(r.stdout).toContain('EJECT THE CD-ROM');
    expect(r.stdout).toContain('LOSE THE DISC');
    expect(mutations(w)).toEqual([]);
    expect(Object.keys(stateOf(w).domains.vfix.snapshots)).toEqual(['s1']);
  });

  it('ejects and puts the disc back with confirm_eject=yes', () => {
    const w = makeWorld({ running: true });
    let r = create(w, 's1', 'keep', 'no');
    expect(r.status, r.stdout + r.stderr).toBe(0);
    fs.writeFileSync(w.log, '');
    r = revert(w, 's1', 'eject', 'yes');
    expect(r.status, r.stdout + r.stderr).toBe(0);
    expect(r.stdout).toContain('Ejected the CD-ROM ' + w.iso);
    expect(r.stdout).toContain('Put the CD-ROM ' + w.iso + ' back.');
    // The revert left the drive on a fresh overlay, so the insert failed and the media was updated.
    expect(r.stdout).toContain('the media was updated');
    expect(r.stdout).toContain('the insert failed');
    expect(r.stdout).toContain('the tray is not empty');
    // The eject trap replaces the revert trap; the temporary pre-live folders must still be gone.
    expect(fs.readdirSync(w.folder).filter(n => n.startsWith('.bosun-prelive-'))).toEqual([]);
    expect(fs.readdirSync(w.isos).filter(n => n.startsWith('.bosun-prelive-'))).toEqual([]);
    expect(log(w)).toMatch(/change-media .*--eject/);
    expect(log(w)).toMatch(/change-media .*--insert/);
    expect(log(w)).toMatch(/change-media .*--update --force --live --config/);
    expect(stateOf(w).domains.vfix.live.disks.find((d: { device: string }) => d.device === 'cdrom').source).toBe(w.iso);

    fs.writeFileSync(w.log, '');
    r = create(w, 's2', 'eject', 'yes');
    expect(r.status, r.stdout + r.stderr).toBe(0);
    expect(r.stdout).toContain('Ejected the CD-ROM ' + w.iso);
    expect(r.stdout).toContain('Put the CD-ROM ' + w.iso + ' back.');
    expect(r.stdout).not.toContain('the media was updated');
    expect(log(w)).toMatch(/change-media .*--eject/);
    expect(log(w)).toMatch(/change-media .*--insert/);
    expect(log(w)).not.toMatch(/--update/);
  });

  it('proceeds and says nothing was ejected when no CD-ROM is attached', () => {
    const w = makeWorld({ running: true, cdrom: false });
    let r = create(w, 's1', 'eject', 'no');
    expect(r.status, r.stdout + r.stderr).toBe(0);
    expect(r.stdout).toContain('No CD-ROM was attached, so nothing was ejected.');
    expect(log(w)).not.toContain('change-media');
    fs.writeFileSync(w.log, '');
    r = revert(w, 's1', 'eject', 'no');
    expect(r.status, r.stdout + r.stderr).toBe(0);
    expect(r.stdout).toContain('No CD-ROM was attached, so nothing was ejected.');
    expect(log(w)).not.toContain('change-media');
  });

  it('never ejects with media=keep, whatever confirm_eject says', () => {
    const w = makeWorld({ running: true });
    for (const confirm of ['yes', 'no']) {
      fs.writeFileSync(w.log, '');
      const r = create(w, 'keep-' + confirm, 'keep', confirm);
      expect(r.status, r.stdout + r.stderr).toBe(0);
      expect(r.stdout).not.toContain('Ejected the CD-ROM');
      expect(log(w)).not.toContain('change-media');
    }
    fs.writeFileSync(w.log, '');
    const r = revert(w, 'keep-yes', 'keep', 'yes');
    expect(r.status, r.stdout + r.stderr).toBe(0);
    expect(r.stdout).not.toContain('Ejected the CD-ROM');
    expect(log(w)).not.toContain('change-media');
  });

  it('writes and removes the media state through sudo in a root-owned VM folder', (ctx) => {
    const sudo = (args: string[]) => spawnSync('sudo', ['-n', ...args], { encoding: 'utf8' });
    if (sudo(['true']).status !== 0) return ctx.skip();
    const w = makeWorld({ running: true });
    expect(sudo(['chown', '-R', 'root:root', w.folder]).status).toBe(0);
    expect(sudo(['chmod', '755', w.folder]).status).toBe(0);
    // A bare redirect into the folder fails as this account; the script must go through sudo.
    const bare = spawnSync('sh', ['-c', `: > "${w.folder}/.probe"`], { encoding: 'utf8' });
    if (process.getuid?.() !== 0) expect(bare.status).not.toBe(0);
    const sudoLog = path.join(w.root, 'sudo.log');
    fs.writeFileSync(path.join(w.bin, 'sudo'), `#!/bin/sh\n[ "$1" = -n ] && shift\nprintf '%s\\n' "$*" >> "${sudoLog}"\nexec /usr/bin/sudo -n env PATH="${w.bin}:/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin" VM_FAKE_STATE="$VM_FAKE_STATE" VM_FAKE_WORLD="$VM_FAKE_WORLD" BOSUN_TEST_ROOT="$BOSUN_TEST_ROOT" VMF_ROOT_UID="$VMF_ROOT_UID" "$@"\n`, { mode: 0o755 });
    fs.unlinkSync(path.join(w.bin, 'id'));
    fs.writeFileSync(path.join(w.bin, 'id'), '#!/bin/sh\nif [ "$1" = -u ]; then echo 10001; else exec /usr/bin/id "$@"; fi\n', { mode: 0o755 });
    try {
      const r = runVm(w, 'snapshot-create.sh', { backend: 'libvirt', id: UUID, name: 's1', description: '', memory: 'true', keep_last: '', media: 'eject', confirm_eject: 'yes', access: 'sudo' });
      expect(r.status, r.stdout + r.stderr).toBe(0);
      expect(r.stdout).toContain('Ejected the CD-ROM');
      expect(r.stdout).toContain('Put the CD-ROM');
      expect(fs.existsSync(path.join(w.folder, '.bosun-media-eject'))).toBe(false);
      const log = fs.readFileSync(sudoLog, 'utf8');
      expect(log).toMatch(/tee .*\.bosun-media-eject/);
      expect(log).toMatch(/cat .*\.bosun-media-eject/);
      expect(log).toMatch(/rm .*\.bosun-media-eject/);
    } finally {
      sudo(['chown', '-R', `${process.getuid!()}:${process.getgid!()}`, w.root]);
    }
  });

  it('puts the disc back when a later step fails after the eject', (ctx) => {
    const sudo = (args: string[]) => spawnSync('sudo', ['-n', ...args], { encoding: 'utf8' });
    if (sudo(['true']).status !== 0) return ctx.skip();
    const w = makeWorld({ running: true });
    expect(sudo(['chown', '-R', 'root:root', w.folder]).status).toBe(0);
    const sudoLog = path.join(w.root, 'sudo.log');
    fs.writeFileSync(path.join(w.bin, 'sudo'), `#!/bin/sh\n[ "$1" = -n ] && shift\nprintf '%s\\n' "$*" >> "${sudoLog}"\nexec /usr/bin/sudo -n env PATH="${w.bin}:/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin" VM_FAKE_STATE="$VM_FAKE_STATE" VM_FAKE_WORLD="$VM_FAKE_WORLD" BOSUN_TEST_ROOT="$BOSUN_TEST_ROOT" VMF_ROOT_UID="$VMF_ROOT_UID" "$@"\n`, { mode: 0o755 });
    fs.unlinkSync(path.join(w.bin, 'id'));
    fs.writeFileSync(path.join(w.bin, 'id'), '#!/bin/sh\nif [ "$1" = -u ]; then echo 10001; else exec /usr/bin/id "$@"; fi\n', { mode: 0o755 });
    const st = stateOf(w);
    st.failCreate = true;
    fs.writeFileSync(w.statePath, JSON.stringify(st, null, 2));
    try {
      const r = runVm(w, 'snapshot-create.sh', { backend: 'libvirt', id: UUID, name: 's1', description: '', memory: 'true', keep_last: '', media: 'eject', confirm_eject: 'yes', access: 'sudo' });
      expect(r.status, r.stdout + r.stderr).not.toBe(0);
      expect(fs.existsSync(path.join(w.folder, '.bosun-media-eject'))).toBe(false);
      const log = fs.readFileSync(sudoLog, 'utf8');
      expect(log).toMatch(/change-media .* --eject/);
      expect(log).toMatch(/change-media .* --insert/);
    } finally {
      sudo(['chown', '-R', `${process.getuid!()}:${process.getgid!()}`, w.root]);
    }
  });

  it('moves and restores orphans through sudo in a root-owned folder', (ctx) => {
    const sudo = (args: string[]) => spawnSync('sudo', ['-n', ...args], { encoding: 'utf8' });
    if (sudo(['true']).status !== 0) return ctx.skip();
    const w = makeWorld({ running: true });
    const orphan = path.join(w.folder, 'vdisk1.1700000009');
    fs.writeFileSync(orphan, '');
    expect(sudo(['chown', '-R', 'root:root', w.folder]).status).toBe(0);
    expect(sudo(['chmod', '755', w.folder]).status).toBe(0);
    const sudoLog = path.join(w.root, 'sudo.log');
    fs.writeFileSync(path.join(w.bin, 'sudo'), `#!/bin/sh\n[ "$1" = -n ] && shift\nprintf '%s\\n' "$*" >> "${sudoLog}"\nexec /usr/bin/sudo -n env PATH="${w.bin}:/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin" VM_FAKE_STATE="$VM_FAKE_STATE" VM_FAKE_WORLD="$VM_FAKE_WORLD" BOSUN_TEST_ROOT="$BOSUN_TEST_ROOT" VMF_ROOT_UID="$VMF_ROOT_UID" "$@"\n`, { mode: 0o755 });
    fs.unlinkSync(path.join(w.bin, 'id'));
    fs.writeFileSync(path.join(w.bin, 'id'), '#!/bin/sh\nif [ "$1" = -u ]; then echo 10001; else exec /usr/bin/id "$@"; fi\n', { mode: 0o755 });
    const planFile = path.join(w.root, 'trash-plan');
    fs.writeFileSync(planFile, `orphan|${orphan}|\n`);
    try {
      const r = shell(w, `S='sudo -n'; d=$(vmf_trash_begin '${w.folder}'); vmf_trash_move "$d" '${planFile}' && vmf_trash_restore "$d"`);
      expect(r.status, r.stdout + r.stderr).toBe(0);
      expect(fs.existsSync(orphan), 'the orphan was not put back').toBe(true);
      const log = fs.readFileSync(sudoLog, 'utf8');
      expect(log).toMatch(/tee .*manifest/);
      expect(log).toMatch(/cat .*manifest/);
      expect(log).toMatch(/mv .*vdisk1\.1700000009/);
    } finally {
      sudo(['chown', '-R', `${process.getuid!()}:${process.getgid!()}`, w.root]);
    }
  });

  it('keeps the pair the current snapshot names across a revert that discards it', () => {
    const w = makeWorld({ running: true });
    let r = create(w, 's1', 'keep', 'no');
    expect(r.status, r.stdout + r.stderr).toBe(0);
    r = create(w, 's2', 'keep', 'no');
    expect(r.status, r.stdout + r.stderr).toBe(0);
    // The revert to s2 off creates the pair T1 and rewrites s2's <disks> and embedded <domain> to it.
    r = runVm(w, 'snapshot-revert.sh', { backend: 'libvirt', id: UUID, snapshot: 's2', start_after: 'off', media: 'keep', access: '' });
    expect(r.status, r.stdout + r.stderr).toBe(0);
    expect(r.stdout).toContain('The VM was powered off.');
    const st = stateOf(w);
    const s2xml = st.domains.vfix.snapshots.s2.xml;
    const t1 = st.domains.vfix.live.disks.find((d: { target: string }) => d.target === 'vda').source as string;
    const t1iso = (s2xml.match(/<source\b[^>]*\bfile=['"]([^'"]*alpine-virt\.[0-9]+)['"]/) || [])[1];
    expect(t1, 'the live pair was not created').toBeTruthy();
    expect(t1iso, 'the ISO overlay was not created').toBeTruthy();
    expect(s2xml).toContain(t1);
    // An older pair nothing names: the cleanup may remove this one.
    const oldDisk = path.join(w.folder, 'vdisk1.1600000000');
    const oldIso = path.join(w.isos, 'alpine-virt.1600000000');
    fs.writeFileSync(oldDisk, '');
    fs.writeFileSync(oldIso, '');
    st.files[oldDisk] = { format: 'qcow2', backing: w.disk };
    st.files[oldIso] = { format: 'qcow2', backing: w.iso };
    fs.writeFileSync(w.statePath, JSON.stringify(st, null, 2));

    r = runVm(w, 'snapshot-revert.sh', { backend: 'libvirt', id: UUID, snapshot: 's1', start_after: 'running', media: 'keep', access: '' });
    expect(r.status, r.stdout + r.stderr).toBe(0);
    expect(fs.existsSync(t1), 'the disk s2 still names was deleted').toBe(true);
    expect(fs.existsSync(t1iso), 'the ISO overlay s2 still names was deleted').toBe(true);
    expect(fs.existsSync(oldDisk), 'the older unreferenced disk overlay was kept').toBe(false);
    expect(fs.existsSync(oldIso), 'the older unreferenced ISO overlay was kept').toBe(false);
    expect(stateOf(w).domains.vfix.snapshots.s2.xml).toContain(t1);
    const inv = shell(w, `vmf_referenced '${UUID}' "$TMPDIR/refs" "$TMPDIR/errs" && vmf_invariant "$TMPDIR/refs" "$TMPDIR/errs"`);
    expect(inv.status, inv.stdout + inv.stderr).toBe(0);

    // The "Kept N" count is the number of existing overlay files a snapshot actually names.
    const after = stateOf(w);
    const named = new Set<string>();
    for (const snap of Object.values(after.domains.vfix.snapshots) as { xml: string }[]) {
      for (const src of embeddedSources(snap.xml)) named.add(src);
      for (const src of snapshotDisks(snap.xml)) named.add(src);
    }
    let expected = 0;
    for (const p of Array.from(named)) {
      const f = after.files[p];
      if (fs.existsSync(p) && f && f.format === 'qcow2' && f.backing) expected++;
    }
    const m = r.stdout.match(/Kept (\d+) overlay files? that a snapshot still names/);
    expect(m, r.stdout).toBeTruthy();
    expect(Number(m![1])).toBe(expected);
  });

  it('keeps a pair a snapshot still names and removes only an older unreferenced pair', () => {
    const w = makeWorld({ running: true });
    let r = create(w, 's1', 'keep', 'no');
    expect(r.status, r.stdout + r.stderr).toBe(0);
    r = create(w, 's2', 'keep', 'no');
    expect(r.status, r.stdout + r.stderr).toBe(0);
    // A revert to the current snapshot makes s2's <disks> name the live overlay pair (libvirt 12.2).
    r = revert(w, 's2', 'keep', 'no');
    expect(r.status, r.stdout + r.stderr).toBe(0);
    let st = stateOf(w);
    const namedDisk = st.domains.vfix.live.disks.find((d: { target: string }) => d.target === 'vda').source as string;
    const namedIso = st.domains.vfix.live.disks.find((d: { device: string }) => d.device === 'cdrom').source as string;
    expect(st.domains.vfix.snapshots.s2.xml).toContain(namedDisk);
    // s3 takes a new live overlay, so the pair s2 names is no longer the live state.
    r = create(w, 's3', 'keep', 'no');
    expect(r.status, r.stdout + r.stderr).toBe(0);
    st = stateOf(w);
    expect(st.domains.vfix.live.disks.find((d: { target: string }) => d.target === 'vda').source).not.toBe(namedDisk);
    // An older pair that no XML names: the cleanup may remove this one.
    const oldDisk = path.join(w.folder, 'vdisk1.1600000000');
    const oldIso = path.join(w.isos, 'alpine-virt.1600000000');
    fs.writeFileSync(oldDisk, '');
    fs.writeFileSync(oldIso, '');
    st.files[oldDisk] = { format: 'qcow2', backing: w.disk };
    st.files[oldIso] = { format: 'qcow2', backing: w.iso };
    fs.writeFileSync(w.statePath, JSON.stringify(st, null, 2));

    r = revert(w, 's1', 'keep', 'no');
    expect(r.status, r.stdout + r.stderr).toBe(0);
    expect(fs.existsSync(namedDisk), 'the disk s2 still names was deleted').toBe(true);
    expect(fs.existsSync(namedIso), 'the ISO overlay s2 still names was deleted').toBe(true);
    expect(fs.existsSync(oldDisk), 'the older unreferenced disk overlay was kept').toBe(false);
    expect(fs.existsSync(oldIso), 'the older unreferenced ISO overlay was kept').toBe(false);
    expect(r.stdout).toContain('that a snapshot still names');
    expect(r.stdout).not.toContain('is missing');
    expect(stateOf(w).domains.vfix.snapshots.s2.xml).toContain(namedDisk);
  });
});

describe('the temporary pre-live folders', () => {
  const create = (w: World, name: string) =>
    runVm(w, 'snapshot-create.sh', {
      backend: 'libvirt', id: UUID, name, description: '', memory: 'true', keep_last: '', media: 'keep', confirm_eject: 'no', access: '',
    });
  // The pre-live folders are named .bosun-prelive-<pid>. A leftover one is a leak; one elsewhere is a wrong removal.
  const preliveDirs = (dir: string): string[] => {
    const out: string[] = [];
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      if (!entry.isDirectory()) continue;
      const child = path.join(dir, entry.name);
      if (entry.name.startsWith('.bosun-prelive-')) out.push(child);
      else out.push(...preliveDirs(child));
    }
    return out;
  };
  const imagesOf = (w: World) => path.dirname(w.folder);

  it('removes only its own folders when the VM folder has a space', () => {
    const w = makeWorld({ running: true, name: 'Windows 11' });
    const sibling = path.join(imagesOf(w), 'Windows');
    fs.mkdirSync(sibling, { recursive: true });
    fs.writeFileSync(path.join(sibling, 'keep.txt'), 'keep me');
    let r = create(w, 's1');
    expect(r.status, r.stdout + r.stderr).toBe(0);
    r = runVm(w, 'snapshot-revert.sh', { backend: 'libvirt', id: UUID, snapshot: 's1', start_after: 'as-taken', media: 'keep', access: '' });
    expect(r.status, r.stdout + r.stderr).toBe(0);
    expect(fs.existsSync(path.join(sibling, 'keep.txt')), 'the sibling folder was removed').toBe(true);
    expect(preliveDirs(imagesOf(w)), 'a pre-live folder was left behind').toEqual([]);
    expect(preliveDirs(w.isos), 'a pre-live folder was left behind').toEqual([]);
    expect(fs.readdirSync(w.folder).filter(n => n.startsWith('.bosun-prelive-'))).toEqual([]);
  });

  it('removes only its own folders when the VM folder name has glob characters', () => {
    const w = makeWorld({ running: true, name: 'disks[12] 2024' });
    const images = imagesOf(w);
    // The fake's domblklist column stops at a space; this literal folder keeps the path it reports resolvable so the
    // run reaches the cleanup (the reported column is a separate display quirk, not the removal tested here).
    fs.mkdirSync(path.join(images, 'disks[12]'), { recursive: true });
    const siblings = ['disks1', 'disks2'].map(n => path.join(images, n));
    for (const dir of siblings) {
      fs.mkdirSync(dir, { recursive: true });
      fs.writeFileSync(path.join(dir, 'keep.txt'), 'keep me');
    }
    let r = create(w, 's1');
    expect(r.status, r.stdout + r.stderr).toBe(0);
    r = runVm(w, 'snapshot-revert.sh', { backend: 'libvirt', id: UUID, snapshot: 's1', start_after: 'as-taken', media: 'keep', access: '' });
    expect(r.status, r.stdout + r.stderr).toBe(0);
    for (const dir of siblings) expect(fs.existsSync(path.join(dir, 'keep.txt')), `${dir} was removed`).toBe(true);
    expect(preliveDirs(images), 'a pre-live folder was left behind').toEqual([]);
    expect(preliveDirs(w.isos), 'a pre-live folder was left behind').toEqual([]);
  });
});

describe('delete_vm with delete_disks', () => {
  const snapshot = (w: World, name: string) =>
    runVm(w, 'snapshot-create.sh', {
      backend: 'libvirt', id: UUID, name, description: '', memory: 'true', keep_last: '', media: 'keep', confirm_eject: 'no', access: '',
    });
  const remove = (w: World) =>
    runVm(w, 'delete-vm.sh', {
      backend: 'libvirt', id: UUID, name: 'vfix', typed_name: 'vfix', force: 'true', delete_disks: 'true', access: '',
    });
  const filesOf = (w: World) => {
    const s = stateOf(w);
    const overlay = s.domains.vfix.live.disks.find((d: { target: string }) => d.target === 'vda').source as string;
    const mem = (s.domains.vfix.snapshots.s1.xml.match(/<memory[^>]*file=['"]([^'"]+)/) || [])[1] as string;
    return { overlay, mem };
  };

  it('removes the disk, the overlay, the memory file and the folder of a single VM', () => {
    const w = makeWorld({ running: true });
    let r = snapshot(w, 's1');
    expect(r.status, r.stdout + r.stderr).toBe(0);
    const { overlay, mem } = filesOf(w);
    expect(fs.existsSync(overlay), overlay).toBe(true);
    expect(fs.existsSync(mem), mem).toBe(true);
    r = remove(w);
    expect(r.status, r.stdout + r.stderr).toBe(0);
    expect(fs.existsSync(w.disk), 'the base disk was kept').toBe(false);
    expect(fs.existsSync(overlay), 'the overlay was kept').toBe(false);
    expect(fs.existsSync(mem), 'the memory file was kept').toBe(false);
    expect(fs.existsSync(w.folder), 'the VM folder was kept').toBe(false);
    expect(fs.existsSync(w.iso), 'the shared ISO was deleted').toBe(true);
    expect(r.stdout).toMatch(/Removed [1-9]/);
  });

  it('removes only the deleted VM, keeping the other VM, the shared ISO and the decoys', () => {
    const w = makeWorld({ running: true, second: true });
    let r = snapshot(w, 's1');
    expect(r.status, r.stdout + r.stderr).toBe(0);
    const { overlay, mem } = filesOf(w);
    const notes = path.join(w.folder, 'notes.txt');
    const random = path.join(w.folder, 'random.qcow2');
    fs.writeFileSync(notes, 'keep me');
    fs.writeFileSync(random, '');
    const s = stateOf(w);
    s.files[random] = { format: 'qcow2', backing: null };
    fs.writeFileSync(w.statePath, JSON.stringify(s, null, 2));

    r = remove(w);
    expect(r.status, r.stdout + r.stderr).toBe(0);
    expect(fs.existsSync(w.disk), 'the base disk was kept').toBe(false);
    expect(fs.existsSync(overlay), 'the overlay was kept').toBe(false);
    expect(fs.existsSync(mem), 'the memory file was kept').toBe(false);
    expect(fs.existsSync(w.iso), 'the shared ISO was deleted').toBe(true);
    expect(fs.existsSync(w.second!.disk), 'the other VM disk was deleted').toBe(true);
    expect(fs.existsSync(w.second!.nvram), 'the other VM nvram was deleted').toBe(true);
    expect(fs.existsSync(notes), 'notes.txt was deleted').toBe(true);
    expect(fs.existsSync(random), 'the unreferenced qcow2 was deleted').toBe(true);
    expect(fs.existsSync(w.folder), 'the VM folder was deleted although it holds decoys').toBe(true);
    expect(fs.existsSync(w.second!.folder), 'the other VM folder was deleted').toBe(true);
    expect(r.stdout).toContain('Kept ' + w.iso);
    expect(r.stdout).toContain('used by another virtual machine');
  });
});
