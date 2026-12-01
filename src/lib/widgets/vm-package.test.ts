import { describe, expect, it } from 'vitest';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { spawnSync } from 'child_process';
import { readBundledPackages } from './bundled';
import { buildScriptInvocation, validateParamValues } from './runtime/script-run';
import type { WidgetSpec } from './runtime/spec';

const root = path.join(process.cwd(), 'widgets');
const vmDir = path.join(root, 'vm');
const read = (name: string) => fs.readFileSync(path.join(vmDir, 'scripts', name), 'utf8');
const hasPwsh = spawnSync('pwsh', ['-NoProfile', '-Command', 'exit 0']).status === 0;

/** A PATH with the shell tools the scripts use and only the VM tools a test stubs, so the host's own tools never count. */
const BASE_TOOLS = ['sh', 'sed', 'grep', 'cut', 'tr', 'date', 'head', 'wc', 'ps', 'cat', 'env', 'mktemp', 'rm', 'awk'];
function fakePath(stubs: Record<string, string> = {}): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'vm-path-'));
  for (const tool of BASE_TOOLS) {
    const found = spawnSync('sh', ['-c', `command -v ${tool}`], { encoding: 'utf8' }).stdout.trim();
    if (found) fs.symlinkSync(found, path.join(dir, tool));
  }
  for (const [name, body] of Object.entries(stubs)) {
    const file = path.join(dir, name);
    // A stub may replace a base tool, which is a symlink to the real binary: remove the link first, or the write would
    // go through it and overwrite the host's own tool.
    fs.rmSync(file, { force: true });
    fs.writeFileSync(file, body, { mode: 0o755 });
  }
  return dir;
}

function runScript(name: string, params: Record<string, string> = {}, stubs: Record<string, string> = {}) {
  const inv = buildScriptInvocation('linux', read(name), params);
  return spawnSync('sh', ['-c', inv.command], {
    input: inv.stdin, encoding: 'utf8', timeout: 30_000,
    env: { ...process.env, PATH: fakePath(stubs), HOME: os.tmpdir() },
  });
}

const VIRSH_OK = `#!/bin/sh
case "$*" in
  *--version*) echo "10.0.0"; exit 0 ;;
  *"list --all"*) printf ' Id   Name\\n--------------------\\n 1    web\\n 2    db\\n'; exit 0 ;;
esac
exit 1
`;
const VIRSH_FAIL = `#!/bin/sh
case "$*" in
  *--version*) echo "10.0.0"; exit 0 ;;
esac
exit 1
`;
const QM_OK = `#!/bin/sh
case "$*" in
  list*) printf '      VMID NAME       STATUS     MEM(MB)    BOOTDISK(GB) PID\\n       100 web        running    2048              32.00 1\\n'; exit 0 ;;
esac
exit 1
`;
const PVEVERSION = `#!/bin/sh
echo "pve-manager/8.2.4/9e5b2c3d"
`;

// ---- the nested test VMs of the live bed (AI-Laptop), as libvirt 10.0 really prints them -------------------------
// `domstats --raw` has no UUID and no domain.* keys: the name is only in the header, the state is `state.state`
// (1 running, 3 paused, 5 shut off) and memory comes from `balloon.*` in KiB. UUIDs come from `list --all --uuid --name`.
const UUID_A = '6c1b0d8e-5a44-4b6f-9d2e-3f1a2b3c4d5e';
const UUID_B = 'a7f2c9d0-1e2f-4a3b-8c4d-5e6f7a8b9c0d';
const UUID_C = 'b8e3d0a1-2f30-4b4c-9d5e-6f7a8b9c0d1e';
const DOMSTATS = `Domain: 'test-nested-a'
  state.state=1
  state.reason=1
  balloon.current=131072
  balloon.maximum=131072
  balloon.rss=41892
  vcpu.current=1
  vcpu.maximum=1
  vcpu.0.state=1
  block.count=0

Domain: 'test-nested-b'
  state.state=5
  state.reason=0
  balloon.current=1048576
  balloon.maximum=1048576
  vcpu.current=1
  vcpu.maximum=2
  block.count=1
  block.0.name=vda
  block.0.path=/var/lib/libvirt/images/test-nested-b.qcow2
  block.0.capacity=10737418240
  block.0.allocation=2147483648

Domain: 'test-nested-c'
  state.state=3
  state.reason=1
  balloon.current=2097152
  balloon.maximum=2097152
  vcpu.current=4
  vcpu.maximum=4
  block.count=1
  block.0.name=vda
  block.0.capacity=0

`;
const UUID_NAMES = `${UUID_A} test-nested-a\n${UUID_B} test-nested-b\n${UUID_C} test-nested-c\n\n`;
const PS_OUT = `#!/bin/sh
printf '4321 /usr/bin/qemu-system-x86_64 -name guest=test-nested-a,debug-threads=on -uuid ${UUID_A} -m 128\\n'
printf '99 /usr/sbin/libvirtd\\n'
`;
const LIBVIRT_STUBS = { virsh: `#!/bin/sh
case "$*" in
  *domstats*) cat <<'STATS'
${DOMSTATS}STATS
    exit 0 ;;
  *"list --all --uuid --name"*) printf '${UUID_NAMES}'; exit 0 ;;
esac
exit 1
`, sudo: `#!/bin/sh
[ "$1" = -n ] && shift
exec "$@"
` };
// The domstats stub prints the fixture; the other calls are answered by a dispatcher that sees the same arguments.
const LIBVIRT_FULL = {
  ...LIBVIRT_STUBS,
  virsh: `#!/bin/sh
case "$*" in
  *domstats*) cat <<'STATS'
${DOMSTATS}STATS
    exit 0 ;;
  *"list --all --uuid --name"*) printf '${UUID_NAMES}'; exit 0 ;;
  *"list --all"*) printf ' Id   Name             State\n----------------------------------\n 1    test-nested-a    running\n -    test-nested-b    shut off\n 2    test-nested-c    paused\n'
    exit 0 ;;
  *dominfo*) case "$*" in
      *${UUID_A}*) printf 'Id:             1\\nName:           test-nested-a\\nState:          running\\nMax memory:     131072 KiB\\nPersistent:     yes\\nAutostart:      disable\\nManaged save:   no\\n' ;;
      *${UUID_B}*) printf 'Id:             -\\nName:           test-nested-b\\nState:          shut off\\nMax memory:     1048576 KiB\\nPersistent:     yes\\nAutostart:      enable\\nManaged save:   no\\n' ;;
      *${UUID_C}*) printf 'Id:             2\\nName:           test-nested-c\\nState:          paused\\nMax memory:     2097152 KiB\\nPersistent:     yes\\nAutostart:      disable\\nManaged save:   no\\n' ;;
    esac
    exit 0 ;;
  *dumpxml*) case "$*" in
      *${UUID_A}*) printf '<domain><metadata><libosinfo:os id="http://libosinfo.org/linux/org.ubuntu.ubuntu/24.04"/></metadata></domain>\\n' ;;
      *) printf '<domain/>\\n' ;;
    esac
    exit 0 ;;
esac
exit 1
`,
  ps: PS_OUT,
  sudo: `#!/bin/sh
[ "$1" = -n ] && shift
exec "$@"
`,
};

describe('the vm package manifest', () => {
  const { packages, errors } = readBundledPackages(root, ['vm']);
  const spec = packages[0]?.manifest.widgets[0].spec;
  const actions = spec?.actions ?? [];
  const action = (id: string) => actions.find(a => a.id === id);

  it('validates, is version 0.2.0 for widget API level 20, and declares its permissions', () => {
    expect(errors).toEqual([]);
    expect(packages).toHaveLength(1);
    const m = packages[0].manifest;
    expect(m.id).toBe('vm');
    expect(m.version).toBe('0.2.0');
    expect(m.requires?.api).toBe(20);
    expect(m.permissions.map(p => [p.id, p.defaultLevel])).toEqual([
      ['vm.view', 'viewer'], ['vm.scan', 'operator'], ['vm.control', 'operator'], ['vm.force', 'admin'],
    ]);
  });

  it('scans with a job that saves the result, including how libvirt is reached, into the settings', () => {
    const w = packages[0].manifest.widgets[0];
    expect(w.type).toBe('vm');
    expect(Number(w.columns.supports_linux)).toBe(1);
    expect(Number(w.columns.supports_windows)).toBe(1);
    const map = {
      'vm.scanned_at': 'scanned_at', 'vm.backends': 'backends', 'vm.usable': 'usable',
      'vm.usable_count': 'usable_count', 'vm.usable_csv': 'usable_csv', 'vm.access': 'access', 'vm.host': 'host',
    };
    for (const id of ['scan', 'rescan']) {
      const a = action(id);
      expect(a, id).toMatchObject({ kind: 'script', job: true, stores: 'config', permission: 'vm.scan' });
      expect(a?.configMap, id).toEqual(map);
    }
    expect(action('scan')?.label).toBe('Scan');
    expect(action('rescan')?.label).toBe('Rescan');
  });

  it('lists the VMs of the usable backends only, and nothing on a host where the scan found nothing', () => {
    const data = spec?.data as Extract<WidgetSpec['data'], { source: 'command' }> | undefined;
    expect(data?.script).toBe('vms');
    expect(data?.permission).toBe('vm.view');
    expect(data?.when).toEqual({ field: 'config.vm.usable_count', gt: 0 });
    expect(data?.args).toEqual({ backends: 'config.vm.usable_csv', access: 'config.vm.access' });
  });

  it('gives each power action its permission, its state condition and, when destructive, a confirmation', () => {
    const running = { field: 'state', equals: 'running' };
    const expected: Record<string, { permission: string; when: unknown; confirm: boolean }> = {
      start: { permission: 'vm.control', when: { field: 'state', in: ['shut off', 'saved', 'other'] }, confirm: false },
      shutdown: { permission: 'vm.control', when: running, confirm: true },
      reboot: { permission: 'vm.control', when: running, confirm: true },
      suspend: { permission: 'vm.control', when: running, confirm: false },
      resume: { permission: 'vm.control', when: { field: 'state', equals: 'paused' }, confirm: false },
      destroy: { permission: 'vm.force', when: { field: 'state', in: ['running', 'paused', 'saved', 'other'] }, confirm: true },
      reset: { permission: 'vm.force', when: running, confirm: true },
    };
    const declared = new Set(packages[0].manifest.permissions.map(p => p.id));
    for (const [id, want] of Object.entries(expected)) {
      const a = action(id);
      expect(a, id).toMatchObject({ kind: 'script', permission: want.permission, when: want.when, after: 'refresh' });
      expect(declared.has(want.permission), id).toBe(true);
      if (want.confirm) {
        expect(a?.confirm, id).toMatchObject({ destructive: true });
        expect(a?.confirm?.title, id).toContain('{name}');
      } else {
        expect(a?.confirm, id).toBeUndefined();
      }
    }
  });

  it('acts on one VM by its UUID, never by its name, with the backend from a fixed list', () => {
    for (const id of ['start', 'shutdown', 'reboot', 'suspend', 'resume', 'destroy', 'reset']) {
      const a = action(id)!;
      expect(a.target, id).toEqual({ kind: 'vm', param: 'id' });
      const params = a.params as Record<string, { pattern?: string; values?: string[]; from?: string }>;
      expect(params.backend.values, id).toEqual(['libvirt', 'hyperv']);
      expect(params.backend.from, id).toBe('backend');
      expect(params.id.from, id).toBe('id');
      expect(params.access.from, id).toBe('access');
      const pattern = new RegExp(params.id.pattern!);
      expect(pattern.test(UUID_A), id).toBe(true);
      expect(pattern.test('test-nested-a'), id).toBe(false);
      expect(pattern.test(`${UUID_A} destroy`), id).toBe(false);
      expect(a.variants?.[0]).toMatchObject({ script: 'control' });
      expect(a.variants?.[0].args.op).toBe(`literal:${id}`);
    }
  });

  it('keeps the scan reasons and a Rescan button reachable, and offers a table and a dashboard look', () => {
    const blocks = JSON.stringify(spec?.view);
    expect(blocks).toContain('Not scanned yet. Scan this server to find VM software.');
    expect(blocks).toContain('No usable VM software found.');
    expect(blocks).toContain('A usable backend stopped answering: {data.missing_text}. Rescan to look again.');
    expect(blocks).toContain('"actions":["rescan"]');
    expect(blocks).toContain('config.vm.backends');
    expect(blocks).toContain('{disk_gb} GB');
    expect(blocks).toContain('"rowActions":["start","shutdown","reboot","suspend","resume","destroy","reset"]');
    expect(spec?.looks).toEqual({ default: 'table', options: [{ id: 'table', label: 'Table' }, { id: 'dashboard', label: 'Dashboard' }] });
  });

  it('keeps every PowerShell script under the plain -EncodedCommand limit', () => {
    const windowsJs = fs.readFileSync(path.join(process.cwd(), 'src/lib/collect/windows.js'), 'utf8');
    const match = /MAX_ENCODED_COMMAND_CHARS = (\d+)/.exec(windowsJs);
    // Once core sends Windows scripts on stdin (no compressed bootstrap, no command-line limit) there is nothing to keep.
    if (!match) return;
    const limit = Number(match[1]);
    const prefix = 'powershell.exe -NoLogo -NoProfile -NonInteractive';
    const scripts = fs.readdirSync(path.join(vmDir, 'scripts')).filter(f => f.endsWith('.ps1'));
    expect(scripts.length).toBeGreaterThanOrEqual(3);
    for (const file of scripts) {
      const text = fs.readFileSync(path.join(vmDir, 'scripts', file), 'utf8');
      const plain = `${prefix} -EncodedCommand ${Buffer.from(text, 'utf16le').toString('base64')}`;
      // Over the limit, core sends gzip + base64 + iex, which Defender flags on hosts with old definitions.
      expect(plain.length, `${file} must stay under ${limit} characters`).toBeLessThanOrEqual(limit);
    }
  });
});

describe('layout view paths', () => {
  it('read the widget data without a "data." prefix (that prefix is only for conditions)', () => {
    const manifest = JSON.parse(fs.readFileSync(path.join(vmDir, 'manifest.json'), 'utf8'));
    const paths: string[] = [];
    const walk = (b: unknown): void => {
      if (Array.isArray(b)) { b.forEach(walk); return; }
      if (!b || typeof b !== 'object') return;
      const o = b as Record<string, unknown>;
      if (o.type === 'view' && typeof o.path === 'string') paths.push(o.path);
      Object.values(o).forEach(walk);
    };
    walk(manifest.widgets[0].spec);
    expect(paths.length).toBeGreaterThan(0);
    expect(paths.filter(p => p.startsWith('data.'))).toEqual([]);
  });
});

describe('upgrading from a 0.1.0 scan', () => {
  it('lists VMs from settings an older scan saved, which have no vm.access', () => {
    const manifest = JSON.parse(fs.readFileSync(path.join(vmDir, 'manifest.json'), 'utf8'));
    const params = manifest.widgets[0].spec.scripts.vms.params;
    // The data source resolves config.vm.access to undefined for such a widget.
    expect(validateParamValues(params, { backends: 'libvirt' })).toMatchObject({ backends: 'libvirt', access: 'direct' });
  });
});

describe('vm detect.sh', () => {
  it('prints one valid JSON object with every backend not installed on a host with none of the tools', () => {
    const r = runScript('detect.sh');
    expect(r.status, r.stderr).toBe(0);
    const doc = JSON.parse(r.stdout);
    expect(typeof doc.scanned_at).toBe('string');
    expect(doc.backends).toHaveLength(9);
    for (const b of doc.backends) {
      expect(b, b.id).toMatchObject({ installed: false, running: false, usable: false, vm_count: 0, state: 'absent' });
      expect(b.note.length, b.id).toBeGreaterThan(0);
    }
    expect(doc.usable).toEqual([]);
    expect(doc.usable_count).toBe(0);
    expect(doc.usable_csv).toBe('');
    expect(doc.access).toBe('');
    expect(doc.host).toHaveProperty('kvm');
    expect(doc.host).toHaveProperty('cpu_virt');
    expect(doc.host).toHaveProperty('package_manager');
  });

  it('uses the backends it finds, and lets Proxmox own libvirt', () => {
    const r = runScript('detect.sh', {}, { virsh: VIRSH_OK, qm: QM_OK, pveversion: PVEVERSION });
    expect(r.status, r.stderr).toBe(0);
    const doc = JSON.parse(r.stdout);
    const byId = Object.fromEntries(doc.backends.map((b: { id: string }) => [b.id, b]));
    expect(byId.libvirt).toMatchObject({ installed: true, usable: false, vm_count: 0, state: 'managed', note: 'Proxmox manages VMs here' });
    expect(byId.proxmox).toMatchObject({ installed: true, usable: true, vm_count: 1, state: 'usable' });
    expect(doc.usable).toEqual(['proxmox']);
    expect(doc.usable_count).toBe(1);
    expect(doc.usable_csv).toBe('proxmox');
  });

  it('records how libvirt is reached, so later scripts use the same elevation', () => {
    const r = runScript('detect.sh', {}, { ...LIBVIRT_FULL });
    const doc = JSON.parse(r.stdout);
    const libvirt = doc.backends.find((b: { id: string }) => b.id === 'libvirt');
    expect(libvirt).toMatchObject({ installed: true, usable: true, vm_count: 3, state: 'usable' });
    expect(doc.usable_csv).toBe('libvirt');
    expect(['', 'sudo']).toContain(doc.access);
  });

  it('falls back to sudo -n only, and records it, when plain virsh cannot list', () => {
    const sudoOnly = {
      virsh: `#!/bin/sh
[ "$SUDO" = 1 ] || exit 1
case "$*" in
  *domstats*|*dominfo*|*dumpxml*) exit 0 ;;
  *) printf ' Id   Name\n--------------\n 1    test-nested-a\n'; exit 0 ;;
esac
`,
      sudo: `#!/bin/sh
[ "$1" = -n ] || exit 1
shift
SUDO=1 exec "$@"
`,
    };
    const r = runScript('detect.sh', {}, sudoOnly);
    const doc = JSON.parse(r.stdout);
    expect(doc.backends.find((b: { id: string }) => b.id === 'libvirt')).toMatchObject({ usable: true, vm_count: 1 });
    expect(doc.access).toBe('sudo');
    expect(doc.usable_csv).toBe('libvirt');
  });

  it('never runs an installer stub (Ubuntu lxd-installer), which would install the LXD snap', () => {
    const marker = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'vm-stub-')), 'ran');
    // The shape of Ubuntu 24.04's /usr/sbin/lxc: a script that triggers the snap install, then execs /snap/bin/lxc.
    const stub = `#!/bin/sh\nSNAP_BIN="/snap/bin/$(basename "$0")"\necho ran > ${marker}\n`
      + `python3 -c 'import socket; s=socket.socket(socket.AF_UNIX); s.connect("/run/lxd-installer.socket")'\nexec "$SNAP_BIN" "$@"\n`;
    const r = runScript('detect.sh', {}, { lxc: stub });
    expect(r.status, r.stderr).toBe(0);
    expect(fs.existsSync(marker)).toBe(false);
    const lxd = JSON.parse(r.stdout).backends.find((b: { id: string }) => b.id === 'lxd');
    expect(lxd).toMatchObject({ installed: false, usable: false, state: 'absent' });
    expect(lxd.note).toContain('installer stub');
  });

  it('reports a libvirt that is installed but out of reach, with the reason', () => {
    const r = runScript('detect.sh', {}, { virsh: VIRSH_FAIL, systemctl: '#!/bin/sh\nexit 0\n' });
    const doc = JSON.parse(r.stdout);
    const libvirt = doc.backends.find((b: { id: string }) => b.id === 'libvirt');
    expect(libvirt).toMatchObject({ installed: true, usable: false, version: '10.0.0', state: 'installed' });
    expect(libvirt.note).toContain('not in the libvirt group');
    expect(doc.usable_count).toBe(0);
  });

  it('escapes quotes in a value it prints', () => {
    const r = runScript('detect.sh', {}, { virsh: `#!/bin/sh\ncase "$*" in\n  *--version*) echo 'a"b'; exit 0 ;;\nesac\nexit 1\n` });
    const doc = JSON.parse(r.stdout);
    expect(doc.backends.find((b: { id: string }) => b.id === 'libvirt').version).toBe('a"b');
  });
});

describe('vm vms.sh', () => {
  it('lists the running, shut off and paused VMs with their resources, and a VM without a disk', () => {
    const r = runScript('vms.sh', { backends: 'libvirt', access: '' }, LIBVIRT_FULL);
    expect(r.status, r.stderr).toBe(0);
    const doc = JSON.parse(r.stdout);
    expect(doc.total).toBe(3);
    expect(doc.running).toBe(1);
    const byName = Object.fromEntries(doc.vms.map((v: { name: string }) => [v.name, v]));
    expect(byName['test-nested-a']).toEqual({
      backend: 'libvirt', backend_name: 'libvirt / KVM', id: UUID_A, name: 'test-nested-a', state: 'running',
      vcpus: 1, memory_mb: 128, disk_gb: 0, uptime: 4321, autostart: false,
      os: 'org.ubuntu.ubuntu 24.04', access: '',
    });
    expect(byName['test-nested-b']).toMatchObject({
      state: 'shut off', vcpus: 2, memory_mb: 1024, disk_gb: 10, uptime: null, autostart: true, os: '',
    });
    expect(byName['test-nested-c']).toMatchObject({ state: 'paused', vcpus: 4, memory_mb: 2048, disk_gb: 0, uptime: null });
    expect(doc.running_vms.map((v: { name: string }) => v.name)).toEqual(['test-nested-a']);
    expect(doc.summary_text).toBe('libvirt / KVM 1/3 running');
    expect(doc.backends).toEqual([{ id: 'libvirt', name: 'libvirt / KVM', ok: true, vm_count: 3, note: '' }]);
    expect(doc.missing).toEqual([]);
  });

  it('asks libvirt through sudo when the scan said so, and never prompts', () => {
    const calls = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'vm-calls-')), 'calls');
    const sudo = `#!/bin/sh
[ "$1" = -n ] || { echo "not -n: $*" >> ${calls}; exit 1; }
shift
echo "sudo $*" >> ${calls}
exec "$@"
`;
    const r = runScript('vms.sh', { backends: 'libvirt', access: 'sudo' }, { ...LIBVIRT_FULL, sudo });
    expect(r.status, r.stderr).toBe(0);
    const doc = JSON.parse(r.stdout);
    expect(doc.total).toBe(3);
    expect(doc.vms[0].access).toBe('sudo');
    expect(fs.readFileSync(calls, 'utf8')).toContain(`sudo virsh -c qemu:///system domstats`);
  });

  it('says which backend stopped answering, and points at a rescan', () => {
    const r = runScript('vms.sh', { backends: 'libvirt' }, { virsh: VIRSH_FAIL });
    const doc = JSON.parse(r.stdout);
    expect(doc.missing).toEqual(['libvirt']);
    expect(doc.missing_text).toBe('libvirt / KVM');
    expect(doc.backends[0]).toMatchObject({ id: 'libvirt', ok: false });
    expect(doc.backends[0].note).toContain('Rescan');
    expect(doc.summary_text).toBe('libvirt / KVM not answering');
  });

  it('names a backend it cannot manage yet, without calling it missing', () => {
    const r = runScript('vms.sh', { backends: 'virtualbox,libvirt' }, LIBVIRT_FULL);
    const doc = JSON.parse(r.stdout);
    expect(doc.backends.map((b: { id: string }) => b.id)).toEqual(['virtualbox', 'libvirt']);
    expect(doc.backends[0]).toMatchObject({ ok: false, note: 'VirtualBox is not managed by this widget yet' });
    expect(doc.missing).toEqual([]);
    expect(doc.total).toBe(3);
  });

  it('runs nothing when the scan found nothing', () => {
    const r = runScript('vms.sh', { backends: '' });
    expect(r.status, r.stderr).toBe(0);
    const doc = JSON.parse(r.stdout);
    expect(doc.vms).toEqual([]);
    expect(doc.backends).toEqual([]);
    expect(doc.missing).toEqual([]);
    expect(doc.total).toBe(0);
  });
});

describe('vm control.sh', () => {
  const calls = () => path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'vm-calls-')), 'calls');
  const virsh = (file: string) => `#!/bin/sh
echo "virsh $*" >> ${file}
exit 0
`;
  const sudo = (file: string) => `#!/bin/sh
[ "$1" = -n ] && shift
echo "sudo $*" >> ${file}
exec "$@"
`;

  it('runs the matching virsh command for every operation', () => {
    for (const op of ['start', 'shutdown', 'reboot', 'suspend', 'resume', 'destroy', 'reset']) {
      const file = calls();
      const r = runScript('control.sh', { backend: 'libvirt', id: UUID_A, op, access: '' }, { virsh: virsh(file) });
      expect(r.status, `${op}: ${r.stderr}`).toBe(0);
      expect(fs.readFileSync(file, 'utf8').trim()).toBe(`virsh -c qemu:///system ${op} ${UUID_A}`);
      expect(r.stdout).toMatch(/^DONE /);
    }
  });

  it('prefixes sudo -n when the scan said the account needs it', () => {
    const file = calls();
    const r = runScript('control.sh', { backend: 'libvirt', id: UUID_A, op: 'start', access: 'sudo' }, { virsh: virsh(file), sudo: sudo(file) });
    expect(r.status, r.stderr).toBe(0);
    expect(fs.readFileSync(file, 'utf8')).toContain(`sudo virsh -c qemu:///system start ${UUID_A}`);
    expect(fs.readFileSync(file, 'utf8')).toContain(`virsh -c qemu:///system start ${UUID_A}`);
  });

  it('refuses an id that is not a UUID, without running anything', () => {
    const file = calls();
    for (const id of ['test-nested-a', `${UUID_A} destroy`, '$(reboot)', '']) {
      const r = runScript('control.sh', { backend: 'libvirt', id, op: 'destroy', access: '' }, { virsh: virsh(file) });
      expect(r.status, id).toBe(2);
      expect(r.stdout.trim()).toBe('ERROR: invalid VM id');
    }
    expect(fs.existsSync(file)).toBe(false);
  });

  it('refuses another backend and an unknown operation', () => {
    const file = calls();
    expect(runScript('control.sh', { backend: 'hyperv', id: UUID_A, op: 'start' }, { virsh: virsh(file) }).stdout).toContain('unsupported backend');
    expect(runScript('control.sh', { backend: 'libvirt', id: UUID_A, op: 'nuke' }, { virsh: virsh(file) }).stdout).toContain('unknown operation');
    expect(fs.existsSync(file)).toBe(false);
  });

  it('reports what libvirt said when the action fails', () => {
    const r = runScript('control.sh', { backend: 'libvirt', id: UUID_A, op: 'start', access: '' },
      { virsh: '#!/bin/sh\necho "error: failed to get domain" >&2\nexit 1\n' });
    expect(r.status).toBe(1);
    expect(r.stdout.trim()).toBe('ERROR: error: failed to get domain');
  });
});

/** A PowerShell harness that defines the stub cmdlets, then runs one package script in the same session. */
function runPwsh(stubs: string, script: string, env: Record<string, string> = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'vm-pwsh-'));
  const harness = path.join(dir, 'harness.ps1');
  fs.writeFileSync(harness, `${stubs}\n. '${path.join(vmDir, 'scripts', script).replace(/'/g, "''")}'\n`);
  return spawnSync('pwsh', ['-NoProfile', '-NonInteractive', '-File', harness], {
    encoding: 'utf8', timeout: 60_000, env: { ...process.env, ...env },
  });
}

const HYPERV_STUB = `
function Get-VM { param($ErrorAction)
  [pscustomobject]@{ Id = [guid]'${UUID_A}'; Name = 'test-nested-a'; State = 'Running'; ProcessorCount = 1
    MemoryAssigned = 134217728; MemoryStartup = 134217728; Uptime = [timespan]::FromSeconds(3600)
    AutomaticStartAction = 'Nothing'; KVPItems = @([pscustomobject]@{ Name = 'OSName'; Data = 'Ubuntu 24.04' }) },
  [pscustomobject]@{ Id = [guid]'${UUID_B}'; Name = 'test-nested-b'; State = 'Off'; ProcessorCount = 2
    MemoryAssigned = 0; MemoryStartup = 536870912; Uptime = $null
    AutomaticStartAction = 'Start'; KVPItems = @() }
}
function Get-VMHardDiskDrive { param($VM) }
function Get-VHD { param($Path) [pscustomobject]@{ Size = 10737418240 } }
`;

const DETECT_STUB = `
function Get-CimInstance { param($ClassName)
  switch ($ClassName) {
    'Win32_OperatingSystem' { [pscustomobject]@{ Caption = 'Microsoft Windows Server 2025 Datacenter' } }
    'Win32_ComputerSystem' { [pscustomobject]@{ HypervisorPresent = $true } }
    'Win32_Processor' { [pscustomobject]@{ VirtualizationFirmwareEnabled = $false } }
  }
}
function Get-Service { param($Name) [pscustomobject]@{ Status = 'Running' } }
function Get-Item { param($Path) [pscustomobject]@{ VersionInfo = [pscustomobject]@{ ProductVersion = '10.0.26100.1' } } }
function Get-VM { param($ErrorAction) @([pscustomobject]@{ Name = 'test-nested-a'; State = 'Running' }) }
function Test-Path { param($Path) $false }
function Get-ChildItem { param($Path) }
`;

describe('vm PowerShell scripts', () => {
  it.each(['detect.ps1', 'vms.ps1', 'control.ps1'])('%s parses', (file) => {
    if (!hasPwsh) return;
    const target = path.join(vmDir, 'scripts', file).replace(/'/g, "''");
    const r = spawnSync('pwsh', ['-NoProfile', '-Command',
      `$e=$null; $null=[System.Management.Automation.Language.Parser]::ParseFile('${target}', [ref]$null, [ref]$e); if ($e) { $e | ForEach-Object { $_.Message }; exit 1 }`],
      { encoding: 'utf8' });
    expect(r.status, r.stdout + r.stderr).toBe(0);
  });

  it('shapes Hyper-V rows the way the widget reads them', () => {
    if (!hasPwsh) {
      // Without pwsh, check the script still reads the Hyper-V properties the rows are built from.
      const text = read('vms.ps1');
      for (const key of ['Get-VM', 'MemoryAssigned', 'MemoryStartup', 'Uptime.TotalSeconds', 'KVPItems', 'ProcessorCount', 'AutomaticStartAction', 'Get-VMHardDiskDrive', 'Get-VHD']) {
        expect(text).toContain(key);
      }
      return;
    }
    const r = runPwsh(HYPERV_STUB, 'vms.ps1', { BOSUN_PARAM_backends: 'hyperv' });
    expect(r.status, r.stderr).toBe(0);
    const doc = JSON.parse(r.stdout);
    expect(doc.total).toBe(2);
    expect(doc.running).toBe(1);
    expect(doc.summary_text).toBe('Hyper-V 1/2 running');
    expect(doc.vms[0]).toMatchObject({
      backend: 'hyperv', backend_name: 'Hyper-V', id: UUID_A, name: 'test-nested-a', state: 'running',
      vcpus: 1, memory_mb: 128, disk_gb: 0, uptime: 3600, autostart: false, os: 'Ubuntu 24.04', access: '',
    });
    expect(doc.vms[1]).toMatchObject({ state: 'shut off', vcpus: 2, memory_mb: 512, uptime: null, autostart: true, os: '' });
    expect(doc.running_vms.map((v: { name: string }) => v.name)).toEqual(['test-nested-a']);
    expect(doc.backends).toEqual([{ id: 'hyperv', name: 'Hyper-V', ok: true, vm_count: 2, note: '' }]);
    expect(doc.missing).toEqual([]);
  });

  it('says a Hyper-V host that stopped answering needs a rescan', () => {
    if (!hasPwsh) {
      expect(read('vms.ps1')).toContain('Hyper-V no longer answers for this account; Rescan to look again');
      return;
    }
    const stubs = `function Get-Command { param($Name) if ($Name -eq 'Get-VM') { [pscustomobject]@{ Name = 'Get-VM' } } else { Microsoft.PowerShell.Core\\Get-Command $Name } }
function Get-VM { param($ErrorAction) throw 'Access denied' }
`;
    const r = runPwsh(stubs, 'vms.ps1', { BOSUN_PARAM_backends: 'hyperv' });
    const doc = JSON.parse(r.stdout);
    expect(doc.missing).toEqual(['hyperv']);
    expect(doc.backends[0].note).toContain('Rescan');
    expect(doc.summary_text).toBe('Hyper-V not answering');
  });

  it('scans Windows: Hyper-V usable with the vmms.exe version, WSL absent without a distribution', () => {
    if (!hasPwsh) {
      const text = read('detect.ps1');
      for (const key of ['vmms.exe', 'ProductVersion', 'Lxss', 'HypervisorPresent', 'usable_csv']) expect(text).toContain(key);
      expect(text).not.toMatch(/wsl(\.exe)?\s+(--install|--update)/);
      return;
    }
    const r = runPwsh(DETECT_STUB, 'detect.ps1');
    expect(r.status, r.stderr).toBe(0);
    const doc = JSON.parse(r.stdout);
    const byId = Object.fromEntries(doc.backends.map((b: { id: string }) => [b.id, b]));
    expect(byId.hyperv).toMatchObject({ installed: true, usable: true, vm_count: 1, version: '10.0.26100.1', state: 'usable' });
    expect(byId.wsl).toMatchObject({ installed: false, usable: false, state: 'absent' });
    expect(byId.wsl.note).toContain('no distribution');
    expect(doc.usable_csv).toBe('hyperv');
    expect(doc.host).toMatchObject({ edition: 'Server', hyperv_capable: true, hypervisor_present: true });
    // The probe must never start an install: only the registry is read.
    expect(read('detect.ps1')).not.toMatch(/wsl(\.exe)?\s+(--install|--update)/);
  });
});
