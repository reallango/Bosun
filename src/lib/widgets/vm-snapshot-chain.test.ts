import { describe, expect, it } from 'vitest';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { spawnSync } from 'child_process';

/**
 * libvirt 10.0 saves only one level of backing file in a VM's definition after an external snapshot. A cloud VM
 * (overlay -> VM disk -> shared base image) then loses its base image from the definition, and AppArmor refuses the
 * next start ("Could not open .../ubuntu-24.04.qcow2: Permission denied"). These tests run the real shell fragments
 * against stubbed virsh and qemu-img.
 */
const scripts = path.join(process.cwd(), 'widgets/vm/scripts');
const fragments = ['lib/common.sh', 'lib/libvirt_manage.sh', 'lib/snapshot.sh'].map(f => fs.readFileSync(path.join(scripts, f), 'utf8')).join('\n');

const TOP = '/var/lib/libvirt/images/vm1/vm1.qcow2.s1.qcow2';
const MID = '/var/lib/libvirt/images/vm1/vm1.qcow2';
const BASE = '/var/lib/libvirt/images/bosun-cloud/ubuntu-24.04.qcow2';
// What libvirt 10.0 stores after the snapshot: the overlay and one backing level, indented as virsh prints it.
const XML_AFTER_SNAPSHOT = `<domain type='kvm'>
  <devices>
    <disk type='file' device='disk'>
      <driver name='qemu' type='qcow2'/>
      <source file='${TOP}'/>
      <backingStore type='file'>
        <format type='qcow2'/>
        <source file='${MID}'/>
      </backingStore>
      <target dev='vda' bus='virtio'/>
    </disk>
    <disk type='file' device='cdrom'>
      <driver name='qemu' type='raw'/>
      <target dev='sda' bus='sata'/>
      <readonly/>
    </disk>
  </devices>
</domain>
`;
const QEMU_IMG = `#!/bin/sh
printf 'image: ${TOP}\\nfile format: qcow2\\nbacking file: ${MID}\\n\\nimage: ${MID}\\nfile format: qcow2\\nbacking file: ${BASE}\\n\\nimage: ${BASE}\\nfile format: qcow2\\n'
`;

function env(dir: string) {
  return { ...process.env, PATH: `${dir}/bin:${process.env.PATH}`, DIR: dir };
}
function harness(body: string, virsh: string, xml = XML_AFTER_SNAPSHOT) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'vm-chain-'));
  fs.mkdirSync(path.join(dir, 'bin'));
  fs.writeFileSync(path.join(dir, 'bin/virsh'), virsh, { mode: 0o755 });
  fs.writeFileSync(path.join(dir, 'bin/qemu-img'), QEMU_IMG, { mode: 0o755 });
  fs.writeFileSync(path.join(dir, 'dump.xml'), xml);
  const r = spawnSync('sh', ['-c', `${fragments}\nvirsh_cmd=virsh\nS=''\n${body}\n`], { encoding: 'utf8', env: env(dir) });
  return { dir, out: r.stdout, err: r.stderr };
}
const sourcesOf = (xml: string) => [...xml.matchAll(/<source file='([^']+)'/g)].map(m => m[1]);

const VIRSH_DEFINE = `#!/bin/sh
case "$*" in
  *"dumpxml --inactive"*) cat "$DIR/dump.xml" ;;
  *define*) cp "$2" "$DIR/defined.xml" ;;
esac
exit 0
`;

describe('snapshot disk chain', () => {
  it('snap_disks reports the disk itself, not a backing file', () => {
    expect(harness('snap_disks vm1', VIRSH_DEFINE).out.trim()).toBe(`vda|${TOP}|qcow2`);
  });

  it('snap_pin_chain writes the whole backing chain, base image included, into the saved definition', () => {
    const r = harness('snap_pin_chain vm1; echo "rc=$?"', VIRSH_DEFINE);
    expect(r.out.trim()).toBe('rc=0');
    const xml = fs.readFileSync(path.join(r.dir, 'defined.xml'), 'utf8');
    expect(sourcesOf(xml)).toEqual([TOP, MID, BASE]);
    expect(xml).toContain('<backingStore/>'); // the chain is closed, so libvirt need not guess further
    expect(xml.match(/<backingStore type='file'>/g)).toHaveLength(2);
    expect(xml).toContain("<target dev='sda' bus='sata'/>"); // the CD-ROM is untouched
  });

  it('snap_pin_chain gives the same result when run again on its own output', () => {
    const first = harness('snap_pin_chain vm1', VIRSH_DEFINE);
    const once = fs.readFileSync(path.join(first.dir, 'defined.xml'), 'utf8');
    const second = harness('snap_pin_chain vm1', VIRSH_DEFINE, once);
    const twice = fs.readFileSync(path.join(second.dir, 'defined.xml'), 'utf8');
    expect(sourcesOf(twice)).toEqual([TOP, MID, BASE]);
    expect(twice.match(/<backingStore/g)).toHaveLength(once.match(/<backingStore/g)!.length);
  });

  it('snap_pin_chain reports a failed define instead of hiding it', () => {
    const failing = `#!/bin/sh\ncase "$*" in\n  *"dumpxml --inactive"*) cat "$DIR/dump.xml" ;;\n  *define*) echo 'error: XML document failed to validate' >&2; exit 1 ;;\nesac\nexit 0\n`;
    const r = harness('msg=$(snap_pin_chain vm1); echo "rc=$? $msg"', failing);
    expect(r.out.trim()).toBe('rc=1 error: XML document failed to validate');
  });
});

describe('lv_undefine', () => {
  const recording = (extra: string) => `#!/bin/sh\necho "$*" >> "$DIR/calls"\n${extra}\nexit 0\n`;
  const calls = (dir: string) => fs.readFileSync(path.join(dir, 'calls'), 'utf8').trim().split('\n');

  it('drops snapshot metadata, so a VM that still has snapshots can be deleted', () => {
    const r = harness('lv_undefine vm1; echo "rc=$?"', recording(''));
    expect(r.out.trim()).toBe('rc=0');
    expect(calls(r.dir)).toEqual(['undefine vm1 --nvram --managed-save --snapshots-metadata --tpm']);
  });

  it('falls back to the options an older virsh knows', () => {
    const r = harness('lv_undefine vm1; echo "rc=$?"', recording(`case "$*" in *--tpm*) echo 'error: unknown option --tpm' >&2; exit 1 ;; esac`));
    expect(r.out.trim()).toBe('rc=0');
    expect(calls(r.dir)).toEqual([
      'undefine vm1 --nvram --managed-save --snapshots-metadata --tpm',
      'undefine vm1 --nvram --managed-save --snapshots-metadata',
    ]);
  });

  it("reports libvirt's reason when it refuses for another cause, without retrying", () => {
    const r = harness('msg=$(lv_undefine vm1); echo "rc=$? $msg"', recording(`echo 'error: Requested operation is not valid: domain is running' >&2; exit 1`));
    expect(r.out).toContain('rc=1');
    expect(r.out).toContain('domain is running');
    expect(calls(r.dir)).toHaveLength(1);
  });
});
