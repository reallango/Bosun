import { afterEach, describe, expect, it } from 'vitest';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { spawnSync } from 'child_process';
import { buildScriptInvocation } from './runtime/script-run';
import { composeScript } from './runtime/script-compose.js';

/**
 * Replays the real libvirt 12.2 output captured in test/fixtures/libvirt-12.2-revert (Unraid 7.4.1, UEFI/pflash, an
 * Alpine ISO on a cdrom) through the real shell fragments. The fixture paths are moved under a temporary root and the
 * files are made with the same device:inode and hard-link layout the fixture recorded, so the referenced set and the
 * orphan rule are exercised on the exact XML, qemu-img chains and file lists of the host.
 *
 * The fixture is a capture of the sequence create, start, s1 (RAM), revert s1 as-taken, s2 (RAM), revert s1 running,
 * revert s2 off. The last folder is the damaged state the old cleanup left: the definition names `vdisk1.s1.qcow2`,
 * which no longer exists, and the invariant must refuse to delete anything.
 */
const fixturesDir = path.join(process.cwd(), 'test/fixtures/libvirt-12.2-revert');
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
const TOOLS = ['sh', 'sed', 'grep', 'cut', 'tr', 'date', 'head', 'tail', 'wc', 'cat', 'mktemp', 'rm', 'awk',
  'mkdir', 'rmdir', 'basename', 'dirname', 'find', 'id', 'stat', 'cp', 'mv', 'sort', 'cmp', 'ln', 'timeout'];

interface Replay {
  root: string;
  bin: string;
  folder: string;
  isos: string;
  statePath: string;
  translate: (p: string) => string;
}

const roots: string[] = [];
afterEach(() => {
  while (roots.length) fs.rmSync(roots.pop()!, { recursive: true, force: true });
});

function translateWith(root: string) {
  return (p: string) => p
    .replace(/\/mnt\/user\//g, path.join(root, 'mnt/user') + '/')
    .replace(/\/etc\/libvirt\//g, path.join(root, 'etc/libvirt') + '/')
    .replace(/\/usr\/share\/qemu\//g, path.join(root, 'usr/share/qemu') + '/');
}

function replay(step: string): Replay {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'vm-replay-'));
  roots.push(root);
  const bin = path.join(root, 'bin');
  for (const d of [bin, path.join(root, 'mnt/user/domains/vfix'), path.join(root, 'mnt/user/isos'),
    path.join(root, 'etc/libvirt/qemu/nvram'), path.join(root, 'usr/share/qemu/ovmf-x64'), path.join(root, 'tmp')]) {
    fs.mkdirSync(d, { recursive: true });
  }
  const translate = translateWith(root);
  const stepDir = path.join(fixturesDir, step);
  const read = (name: string) => fs.readFileSync(path.join(stepDir, name), 'utf8');
  // The XML and the block list, with the fixture's absolute paths moved under the temporary root.
  const xml = (name: string) => translate(read(name));
  fs.writeFileSync(path.join(root, 'dumpxml.inactive.xml'), xml('dumpxml.inactive.xml'));
  fs.writeFileSync(path.join(root, 'dumpxml.live.xml'), xml('dumpxml.live.xml'));
  fs.writeFileSync(path.join(root, 'domblklist.txt'), translate(read('domblklist.txt')));
  // The names come from the per-snapshot XML files: snapshot-list.txt holds the tree and the --name output together.
  const snapshots = fs.readdirSync(stepDir)
    .filter(f => f.startsWith('snapshot-dumpxml.') && f.endsWith('.xml'))
    .map(f => f.slice('snapshot-dumpxml.'.length, -'.xml'.length));
  fs.writeFileSync(path.join(root, 'snapshots.txt'), snapshots.join('\n') + '\n');
  for (const name of snapshots) {
    const file = `snapshot-dumpxml.${name}.xml`;
    if (fs.existsSync(path.join(stepDir, file))) fs.writeFileSync(path.join(root, file), xml(file));
  }
  // The files, with the recorded inode links: a second name with the same inode is a hard link.
  const seen = new Map<string, string>();
  for (const line of read('files.txt').split('\n')) {
    const m = line.match(/^(\S+) (\d+):(\d+) (\d+) (\d+) (\d+)$/);
    if (!m) continue;
    const file = translate(m[1]);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    const inode = m[5];
    if (seen.has(inode)) fs.linkSync(seen.get(inode)!, file);
    else { fs.writeFileSync(file, ''); seen.set(inode, file); }
  }
  // The two firmware files are not part of the capture; the VM needs them, so the replay provides them.
  for (const f of [path.join(root, 'etc/libvirt/qemu/nvram/b8b78ee2-50c9-49ec-ade2-82f76d0b16c9_VARS-pure-efi.fd'),
    path.join(root, 'usr/share/qemu/ovmf-x64/OVMF_CODE-pure-efi.fd')]) fs.writeFileSync(f, '');
  // qemu-img chains: what the capture recorded, then the same chain for every hard link of those files, then the
  // libvirt naming rule for an overlay the capture did not ask qemu-img about.
  const files: Record<string, { format: string; backing: string | null }> = {};
  let current = '';
  for (const line of read('qemu-img.txt').split('\n')) {
    const top = line.match(/^== (.+)$/);
    if (top) { current = translate(top[1]); files[current] = { format: 'qcow2', backing: null }; continue; }
    const back = line.match(/"full-backing-filename": "([^"]+)"/);
    if (back && current) files[current].backing = translate(back[1]);
  }
  const inodeOf = new Map<string, string>();
  seen.forEach((file, inode) => inodeOf.set(file, inode));
  const diskBase = translate('/mnt/user/domains/vfix/vdisk1.qcow2');
  const isoBase = translate('/mnt/user/isos/alpine-virt.iso');
  seen.forEach(file => {
    if (files[file]) return;
    if (file.endsWith('.mem')) { files[file] = { format: 'raw', backing: null }; return; }
    if (file === diskBase) { files[file] = { format: 'qcow2', backing: null }; return; }
    if (file === isoBase) { files[file] = { format: 'raw', backing: null }; return; }
    const twin = Object.keys(files).find(f => inodeOf.get(f) === inodeOf.get(file) && files[f]);
    if (twin) { files[file] = Object.assign({}, files[twin]); return; }
    files[file] = {
      format: 'qcow2',
      backing: path.dirname(file) === path.dirname(isoBase) ? isoBase : diskBase,
    };
  });
  const statePath = path.join(root, 'qemu-state.json');
  fs.writeFileSync(statePath, JSON.stringify({ files }, null, 2));
  for (const tool of TOOLS) {
    const found = spawnSync('sh', ['-c', `command -v ${tool}`], { encoding: 'utf8' }).stdout.trim();
    if (found) fs.symlinkSync(found, path.join(bin, tool));
  }
  fs.writeFileSync(path.join(bin, 'qemu-img'), `#!/bin/sh\nexec "${process.execPath}" "${fake}" qemu-img "$@"\n`, { mode: 0o755 });
  fs.writeFileSync(path.join(bin, 'virsh'), `#!/bin/sh
shift 2
cmd=$1; shift
W="${root}"
case "$cmd" in
  domname) case "$1" in b8b78ee2-50c9-49ec-ade2-82f76d0b16c9|7) echo vfix ;; *) echo "error: failed to get domain '$1'" >&2; exit 1 ;; esac ;;
  list) echo vfix ;;
  dumpxml) if [ "$1" = --inactive ]; then cat "$W/dumpxml.inactive.xml"; else cat "$W/dumpxml.live.xml"; fi ;;
  snapshot-list) cat "$W/snapshots.txt" ;;
  snapshot-dumpxml) cat "$W/snapshot-dumpxml.$2.xml" ;;
  domblklist) cat "$W/domblklist.txt" ;;
esac
exit 0
`, { mode: 0o755 });
  return {
    root, bin, statePath, translate,
    folder: path.join(root, 'mnt/user/domains/vfix'),
    isos: path.join(root, 'mnt/user/isos'),
  };
}

function env(w: Replay): NodeJS.ProcessEnv {
  return {
    ...process.env,
    PATH: w.bin,
    HOME: w.root,
    TMPDIR: path.join(w.root, 'tmp'),
    BOSUN_TEST_ROOT: w.root,
    VM_FAKE_STATE: w.statePath,
    VM_FAKE_WORLD: w.root,
    VMF_ROOT_UID: String(typeof process.getuid === 'function' ? process.getuid() : 0),
  };
}

function shell(w: Replay, body: string) {
  const script = `${fragments}\nvirsh_cmd='virsh -c qemu:///system'\nS=''\n${body}\n`;
  return spawnSync('sh', ['-c', script], { encoding: 'utf8', timeout: 120_000, env: env(w) });
}

/** The same fragments with the real PATH, for the pure XML functions that call no host tool. */
function shellPlain(body: string) {
  const script = `${fragments}\nvirsh_cmd='virsh -c qemu:///system'\nS=''\n${body}\n`;
  return spawnSync('sh', ['-c', script], { encoding: 'utf8', timeout: 120_000, env: { ...process.env } });
}

function referenced(w: Replay) {
  const r = shell(w, `vmf_referenced '${UUID}' "$TMPDIR/refs" "$TMPDIR/errs" && cat "$TMPDIR/refs"`);
  expect(r.status, r.stderr).toBe(0);
  const paths = r.stdout.split('\n').filter(Boolean).map(l => l.split('|')[0]);
  return { paths: new Set(paths), lines: r.stdout.trim().split('\n').filter(Boolean) };
}

function plan(w: Replay) {
  const r = shell(w, `vmf_referenced '${UUID}' "$TMPDIR/refs" "$TMPDIR/errs" && : > "$TMPDIR/others" && vmf_plan '${UUID}' '${w.folder}' "$TMPDIR/refs" "$TMPDIR/others" "$TMPDIR/plan" && cat "$TMPDIR/plan"`);
  expect(r.status, r.stderr).toBe(0);
  return r.stdout.split('\n').filter(Boolean);
}

function invariant(w: Replay) {
  return shell(w, `vmf_referenced '${UUID}' "$TMPDIR/refs" "$TMPDIR/errs" && vmf_invariant "$TMPDIR/refs" "$TMPDIR/errs"`);
}

const orphansOf = (lines: string[]) => lines.filter(l => l.startsWith('orphan|')).map(l => l.split('|')[1]).sort();

describe('the libvirt 12.2 fixtures, replayed', () => {
  it('step 01: the base disk and the ISO are referenced, nothing is an orphan', () => {
    const w = replay('01-created');
    const refs = referenced(w);
    expect(refs.paths).toEqual(new Set([w.translate('/mnt/user/domains/vfix/vdisk1.qcow2'),
      w.translate('/mnt/user/isos/alpine-virt.iso'),
      path.join(w.root, 'etc/libvirt/qemu/nvram/b8b78ee2-50c9-49ec-ade2-82f76d0b16c9_VARS-pure-efi.fd'),
      path.join(w.root, 'usr/share/qemu/ovmf-x64/OVMF_CODE-pure-efi.fd')]));
    expect(orphansOf(plan(w))).toEqual([]);
    expect(invariant(w).status).toBe(0);
  });

  it('step 02: the s1 overlay and its memory file are referenced, nothing is an orphan', () => {
    const w = replay('02-after-s1-live');
    const refs = referenced(w);
    expect(refs.paths.has(w.translate('/mnt/user/domains/vfix/vdisk1.s1.qcow2'))).toBe(true);
    expect(refs.paths.has(w.translate('/mnt/user/domains/vfix/vdisk1.s1.mem'))).toBe(true);
    expect(orphansOf(plan(w))).toEqual([]);
    expect(invariant(w).status).toBe(0);
  });

  it('step 03: the epoch disk and the epoch cdrom overlay the revert made are both referenced', () => {
    const w = replay('03-after-revert-s1-as-taken');
    const refs = referenced(w);
    expect(refs.paths.has(w.translate('/mnt/user/domains/vfix/vdisk1.1797516155'))).toBe(true);
    expect(refs.paths.has(w.translate('/mnt/user/isos/alpine-virt.1797516155'))).toBe(true);
    expect(refs.paths.has(w.translate('/mnt/user/domains/vfix/vdisk1.s1.qcow2'))).toBe(true);
    expect(orphansOf(plan(w))).toEqual([]);
    expect(invariant(w).status).toBe(0);
  });

  it('step 04: the s2 overlay, its memory file and the s1 epoch disk are referenced', () => {
    const w = replay('04-after-s2-live');
    const refs = referenced(w);
    for (const p of ['/mnt/user/domains/vfix/vdisk1.s1.s2.qcow2', '/mnt/user/domains/vfix/vdisk1.s1.s2.mem',
      '/mnt/user/domains/vfix/vdisk1.1797516155', '/mnt/user/isos/alpine-virt.1797516155']) {
      expect(refs.paths.has(w.translate(p)), p).toBe(true);
    }
    expect(orphansOf(plan(w))).toEqual([]);
    expect(invariant(w).status).toBe(0);
  });

  it('step 05: every epoch file is still referenced; the overlay libvirt discarded is soft-missing, not a failure', () => {
    const w = replay('05-after-revert-s1-running');
    const refs = referenced(w);
    for (const p of ['/mnt/user/domains/vfix/vdisk1.1797516155', '/mnt/user/domains/vfix/vdisk1.1797516232',
      '/mnt/user/isos/alpine-virt.1797516155', '/mnt/user/isos/alpine-virt.1797516232',
      '/mnt/user/domains/vfix/vdisk1.s1.qcow2', '/mnt/user/domains/vfix/vdisk1.s1.2.qcow2']) {
      expect(refs.paths.has(w.translate(p)), p).toBe(true);
    }
    // s2's own <disks> overlay was discarded by the revert; it is referenced (so never deleted) but need not exist.
    expect(refs.paths.has(w.translate('/mnt/user/domains/vfix/vdisk1.s1.s2.qcow2'))).toBe(true);
    expect(fs.existsSync(w.translate('/mnt/user/domains/vfix/vdisk1.s1.s2.qcow2'))).toBe(false);
    expect(orphansOf(plan(w))).toEqual([]);
    expect(invariant(w).status).toBe(0);
  });

  it('delete: the VM is not in its own other-domain set, and its files are removable while the base ISO is kept', () => {
    const w = replay('04-after-s2-live');
    const others = shell(w, `vmf_other_refs '${UUID}' "$TMPDIR/others" && cat "$TMPDIR/others"`);
    expect(others.status, others.stderr).toBe(0);
    expect(others.stdout.trim()).toBe('');
    const r = shell(w, `
vmf_referenced '${UUID}' "$TMPDIR/refs" "$TMPDIR/errs" || exit 1
vmf_other_refs '${UUID}' "$TMPDIR/others" || exit 1
vmf_media_sources '${UUID}' "$TMPDIR/media"
vmf_stems "$TMPDIR/refs" > "$TMPDIR/stems"
vmf_snapshot_names '${UUID}' > "$TMPDIR/snaps"
while IFS='|' read -r p c; do
  case "$c" in fw) continue ;; esac
  [ -e "$p" ] || continue
  case "$p" in
    '${w.folder}'/*) echo "delete|$p" ;;
    *)
      if [ "$(stat -c %u "$p" 2>/dev/null)" = "$(vmf_root_uid)" ] &&
        vmf_media_overlay "$p" "$TMPDIR/media" &&
        vmf_overlay_name "$(basename "$p")" "$TMPDIR/stems" "$TMPDIR/snaps"; then
        echo "delete|$p"
      else
        echo "keep|$p"
      fi ;;
  esac
done < "$TMPDIR/refs"
`);
    expect(r.status, r.stderr).toBe(0);
    const lines = r.stdout.split('\n').filter(Boolean);
    expect(lines).toContain('delete|' + w.translate('/mnt/user/domains/vfix/vdisk1.qcow2'));
    expect(lines).toContain('delete|' + w.translate('/mnt/user/domains/vfix/vdisk1.s1.qcow2'));
    expect(lines).toContain('delete|' + w.translate('/mnt/user/domains/vfix/vdisk1.s1.s2.qcow2'));
    expect(lines).toContain('delete|' + w.translate('/mnt/user/domains/vfix/vdisk1.s1.s2.mem'));
    expect(lines).toContain('delete|' + w.translate('/mnt/user/isos/alpine-virt.1797516155'));
    expect(lines).toContain('keep|' + w.translate('/mnt/user/isos/alpine-virt.iso'));
  });

  it('step 06: the definition names a missing disk, so the invariant fails and the three stray files stay put', () => {
    const w = replay('06-after-revert-s2-off');
    const refs = referenced(w);
    for (const p of ['/mnt/user/domains/vfix/vdisk1.1797516155', '/mnt/user/domains/vfix/vdisk1.1797516273',
      '/mnt/user/isos/alpine-virt.1797516155']) {
      expect(refs.paths.has(w.translate(p)), p).toBe(true);
    }
    expect(refs.paths.has(w.translate('/mnt/user/domains/vfix/vdisk1.s1.qcow2'))).toBe(true);
    const inv = invariant(w);
    expect(inv.status).not.toBe(0);
    expect(inv.stdout).toContain('vdisk1.s1.qcow2');
    const pl = plan(w);
    expect(orphansOf(pl)).toEqual([
      w.translate('/mnt/user/domains/vfix/vdisk1.1797516232'),
      w.translate('/mnt/user/isos/alpine-virt.1797516232'),
      w.translate('/mnt/user/isos/alpine-virt.1797516273'),
    ].sort());
    // The T3 disk is named only by s2's <disks> (soft); it is protected, not an orphan.
    expect(orphansOf(pl)).not.toContain(w.translate('/mnt/user/domains/vfix/vdisk1.1797516273'));
  });
});

describe('the multi-line <disk> repair, on the real XML', () => {
  const step06 = path.join(fixturesDir, '06-after-revert-s2-off/snapshot-dumpxml.s2.xml');

  function repair(input: string, targets: string, gone: string): string {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'vm-repair-'));
    roots.push(dir);
    fs.writeFileSync(path.join(dir, 'in.xml'), input);
    fs.writeFileSync(path.join(dir, 'targets'), targets);
    fs.writeFileSync(path.join(dir, 'gone'), gone);
    const r = shellPlain(
      `vmf_disks_repair_xml '${path.join(dir, 'in.xml')}' '${path.join(dir, 'out.xml')}' '${path.join(dir, 'targets')}' '${path.join(dir, 'gone')}'`);
    expect(r.status, r.stderr).toBe(0);
    return fs.readFileSync(path.join(dir, 'out.xml'), 'utf8');
  }

  it('turns a multi-line media entry whose overlay is gone back into snapshot=no, and keeps the data disk', () => {
    const real = fs.readFileSync(step06, 'utf8');
    const media = real.replace("<disk name='sda' snapshot='no'/>",
      "<disk name='sda' snapshot='external' type='file'>\n      <driver type='qcow2'/>\n      <source file='/missing/iso.1700'/>\n    </disk>");
    const out = repair(media, 'sda\n', '/missing/iso.1700\n');
    expect(out).toContain("<disk name='sda' snapshot='no'/>");
    expect(out).not.toContain('/missing/iso.1700');
    expect(out).toContain("<source file='/mnt/user/domains/vfix/vdisk1.1797516273'/>");
    expect(out).toContain("<disk name='vda' snapshot='external' type='file'>");
  });

  it('leaves a data disk whose overlay is gone to libvirt instead of guessing', () => {
    const real = fs.readFileSync(step06, 'utf8');
    const out = repair(real, 'sda\n', '/mnt/user/domains/vfix/vdisk1.1797516273\n');
    expect(out).toContain("<source file='/mnt/user/domains/vfix/vdisk1.1797516273'/>");
  });

  it('validates the real XML and rejects a broken rewrite', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'vm-validate-'));
    roots.push(dir);
    fs.writeFileSync(path.join(dir, 'ok.xml'), fs.readFileSync(step06));
    fs.writeFileSync(path.join(dir, 'bad.xml'), fs.readFileSync(step06, 'utf8').replace('</disk>', ''));
    const ok = shellPlain(`vmf_xml_well_formed '${path.join(dir, 'ok.xml')}'`);
    expect(ok.status, ok.stdout).toBe(0);
    const bad = shellPlain(`vmf_xml_well_formed '${path.join(dir, 'bad.xml')}'`);
    expect(bad.status).not.toBe(0);
  });
});

function deleteWithOther(w: Replay) {
  const iso = w.translate('/mnt/user/isos/alpine-virt.iso');
  fs.writeFileSync(path.join(w.root, 'vother.xml'), `<domain type='kvm'>
  <name>vother</name>
  <uuid>c9c89ff3-61da-4afd-bef3-93a87e1c27da</uuid>
  <devices>
    <disk type='file' device='cdrom'>
      <source file='${iso}'/>
      <target dev='sda' bus='sata'/>
    </disk>
  </devices>
</domain>
`);
  fs.writeFileSync(path.join(w.bin, 'virsh'), `#!/bin/sh
shift 2
cmd=$1; shift
W="${w.root}"
case "$cmd" in
  domname) case "$1" in b8b78ee2-50c9-49ec-ade2-82f76d0b16c9|7) echo vfix ;; *) echo "error: failed to get domain '$1'" >&2; exit 1 ;; esac ;;
  list) printf 'vfix\nvother\n' ;;
  dumpxml) if [ "$1" = vother ] || [ "$2" = vother ]; then cat "$W/vother.xml"; elif [ "$1" = --inactive ]; then cat "$W/dumpxml.inactive.xml"; else cat "$W/dumpxml.live.xml"; fi ;;
  snapshot-list) if [ "$2" = vother ]; then :; else cat "$W/snapshots.txt"; fi ;;
  snapshot-dumpxml) cat "$W/snapshot-dumpxml.$2.xml" ;;
  domblklist) cat "$W/domblklist.txt" ;;
  pool-list) echo default ;;
  pool-dumpxml) printf '<pool><target><path>%s</path></target></pool>\n' "${w.root}/mnt/user/domains" ;;
esac
exit 0
`, { mode: 0o755 });
  const inv = buildScriptInvocation('linux', composed('delete-vm.sh'), {
    backend: 'libvirt', id: UUID, name: 'vfix', typed_name: 'vfix', force: 'true', delete_disks: 'true', access: '',
  });
  const r = spawnSync('sh', ['-c', inv.command], { input: inv.stdin, encoding: 'utf8', timeout: 120_000, env: env(w) });
  return { r, iso };
}

describe('delete_vm after the damaged step 06', () => {
  it('removes this VM and its cdrom overlays but keeps the shared ISO another domain uses', () => {
    const w = replay('06-after-revert-s2-off');
    const { r, iso } = deleteWithOther(w);
    expect(r.status, r.stdout + r.stderr).toBe(0);
    expect(fs.existsSync(iso), 'the shared ISO was deleted').toBe(true);
    expect(fs.readdirSync(w.isos).sort()).toEqual(['alpine-virt.iso']);
    expect(fs.existsSync(w.folder), 'the VM folder was left behind').toBe(false);
  });

  it('removes the cdrom overlays when the live cdrom source is already an overlay', () => {
    const w = replay('06-after-revert-s2-off');
    // A revert leaves the live and inactive cdrom on the overlay, not on the base ISO.
    for (const f of ['dumpxml.live.xml', 'dumpxml.inactive.xml']) {
      const p = path.join(w.root, f);
      fs.writeFileSync(p, fs.readFileSync(p, 'utf8').replace(/alpine-virt\.iso/g, 'alpine-virt.1797516273'));
    }
    const { r, iso } = deleteWithOther(w);
    expect(r.status, r.stdout + r.stderr).toBe(0);
    expect(fs.existsSync(iso), 'the shared ISO was deleted').toBe(true);
    expect(fs.readdirSync(w.isos).sort()).toEqual(['alpine-virt.iso']);
    expect(fs.existsSync(w.folder), 'the VM folder was left behind').toBe(false);
  });
});
