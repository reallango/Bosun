import { describe, expect, it } from 'vitest';
import fs from 'fs';
import os from 'os';
import path from 'path';
import zlib from 'zlib';
import { spawnSync } from 'child_process';
import { readBundledPackages } from './bundled';
import { buildScriptInvocation, validateParamValues } from './runtime/script-run';
import { composeScript } from './runtime/script-compose.js';
import { withLookDefault } from './runtime/looks';
import type { WidgetSpec } from './runtime/spec';

const root = path.join(process.cwd(), 'widgets');
const vmDir = path.join(root, 'vm');
const fixtures = path.join(process.cwd(), 'src/lib/widgets/__fixtures__/vm');
const read = (name: string) => fs.readFileSync(path.join(vmDir, 'scripts', name), 'utf8');
const manifestJson = () => JSON.parse(fs.readFileSync(path.join(vmDir, 'manifest.json'), 'utf8'));
const scriptSpec = (id: string) => manifestJson().widgets[0].spec.scripts[id];
const includesFor = (id: string, platform: 'linux' | 'windows'): string[] => scriptSpec(id).include?.[platform] ?? [];
/** The script as the host receives it: the file with its fragments inserted after the shebang (as core does). */
function composed(name: string): string {
  const id = name.replace(/\.(sh|ps1)$/, '');
  const platform = name.endsWith('.ps1') ? 'windows' : 'linux';
  const fragments = includesFor(id, platform).map(f => fs.readFileSync(path.join(vmDir, f), 'utf8'));
  return composeScript(read(name), fragments);
}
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
  const inv = buildScriptInvocation('linux', composed(name), params);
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
// The domstats stub prints the fixture; the other calls are answered by a dispatcher that sees the same arguments.
const LIBVIRT_FULL = {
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

// ---- Proxmox VE --------------------------------------------------------------------------------------------------
// fixture: from docs, replace with captured output (`pvesh get /nodes/<node>/qemu --output-format json`).
const PROXMOX_QEMU = `[{"vmid":100,"name":"web","status":"running","cpus":2,"maxmem":2147483648,"maxdisk":34359738368,"uptime":86400,"qmpstatus":"running"},{"vmid":101,"name":"db","status":"stopped","cpus":4,"maxmem":4294967296,"maxdisk":107374182400,"uptime":0},{"vmid":102,"name":"paused-vm","status":"running","qmpstatus":"paused","cpus":1,"maxmem":1073741824,"maxdisk":21474836480,"uptime":120}]`;
const PVESH = `#!/bin/sh
case "$*" in
  *"/qemu/100/config"*) echo '{"onboot":1,"ostype":"l26"}'; exit 0 ;;
  *"/qemu/101/config"*) echo '{"onboot":0,"ostype":"l26"}'; exit 0 ;;
  *"/qemu/102/config"*) echo '{"onboot":0,"ostype":"win11"}'; exit 0 ;;
  *"qemu --output-format json"*) printf '%s' '${PROXMOX_QEMU}'; exit 0 ;;
esac
exit 1
`;

// ---- Incus -------------------------------------------------------------------------------------------------------
// captured live 2026-12-01 on Ubuntu 24.04 (incus 6.0.0): `sudo -n incus list --format json`.
const INCUS_LIST = fs.readFileSync(path.join(fixtures, 'incus-list.json'), 'utf8');
const INCUS = `#!/bin/sh
case "$*" in
  *--version*) echo "6.0.0"; exit 0 ;;
  *"list --format json"*) cat <<'JSON'
${INCUS_LIST}
JSON
    exit 0 ;;
esac
exit 1
`;
// fixture: from docs, replace with captured output. A running instance that never started keeps the 1970 timestamp.
const INCUS_NEVER_STARTED = `[{"name":"test-ivm-b","status":"Running","type":"virtual-machine","last_used_at":"1970-01-01T00:00:00Z","expanded_config":{"limits.cpu":"0-3","limits.memory":"1GiB"},"state":{"memory":{"usage":1,"total":1073741824},"cpu":{"usage":-1}}}]`;

// ---- VirtualBox --------------------------------------------------------------------------------------------------
// captured live 2026-12-01 on Windows Server 2025 (VBoxManage 7.2.22r175245); the sections are split on ===NAME.
const VBOX_CAPTURE = fs.readFileSync(path.join(fixtures, 'vbox-windows.txt'), 'utf8');
function vboxSection(name: string): string {
  const start = VBOX_CAPTURE.indexOf(`===${name}`);
  if (start < 0) return '';
  const after = VBOX_CAPTURE.indexOf('\n', start) + 1;
  const next = VBOX_CAPTURE.indexOf('===', after);
  return VBOX_CAPTURE.slice(after, next < 0 ? undefined : next);
}
const VBOX_UUID_A = '35c5337c-4515-4975-bb37-e67ab3ce7f84';
const VBOX_UUID_B = '05453395-d0db-41fd-b482-41b3b86c9d5f';
const VBOXMANAGE = `#!/bin/sh
case "$*" in
  --version) echo "7.2.22r175245"; exit 0 ;;
  "list vms") cat <<'VMS'
${vboxSection('LISTVMS')}VMS
    exit 0 ;;
  "list runningvms") cat <<'RUN'
${vboxSection('RUNNING')}RUN
    exit 0 ;;
  "showvminfo ${VBOX_UUID_A} --machinereadable") cat <<'INFO'
${vboxSection('INFO_A')}INFO
    exit 0 ;;
  "showvminfo ${VBOX_UUID_B} --machinereadable") cat <<'INFO'
${vboxSection('INFO_B')}INFO
    exit 0 ;;
esac
exit 1
`;
// fixture: from docs, replace with captured output (a VM with one attached disk).
const VBOXMANAGE_WITH_DISK = `#!/bin/sh
case "$*" in
  "list vms") printf '"test-vbox-a" {${VBOX_UUID_A}}\n'; exit 0 ;;
  "list runningvms") printf '"test-vbox-a" {${VBOX_UUID_A}}\n'; exit 0 ;;
  "showvminfo ${VBOX_UUID_A} --machinereadable") cat <<'INFO'
name="test-vbox-a"
ostype="Other Linux (64-bit)"
cpus=2
memory=2048
VMState="running"
VMStateChangeTime="2020-01-01T00:00:00.000000000"
SATA-0-0="/home/bosun/VirtualBox VMs/test-vbox-a/disk.vdi"
SATA-ImageUUID-0-0="11111111-2222-3333-4444-555555555555"
INFO
    exit 0 ;;
  "showhdinfo /home/bosun/VirtualBox VMs/test-vbox-a/disk.vdi") printf 'Capacity:       10240 MBytes\\nSize on disk:   4096 MBytes\\n'; exit 0 ;;
esac
exit 1
`;

describe('the vm package manifest', () => {
  const { packages, errors } = readBundledPackages(root, ['vm']);
  const spec = packages[0]?.manifest.widgets[0].spec;
  const actions = spec?.actions ?? [];
  const action = (id: string) => actions.find(a => a.id === id);

  it('validates, is version 0.3.0 for widget API level 20, and declares its permissions', () => {
    expect(errors).toEqual([]);
    expect(packages).toHaveLength(1);
    const m = packages[0].manifest;
    expect(m.id).toBe('vm');
    expect(m.version).toBe('0.3.0');
    expect(m.requires?.api).toBe(20);
    expect(m.permissions.map(p => [p.id, p.defaultLevel])).toEqual([
      ['vm.view', 'viewer'], ['vm.scan', 'operator'], ['vm.control', 'operator'], ['vm.force', 'admin'],
    ]);
  });

  it('scans with a job that saves the result, including how the VM tools are reached, into the settings', () => {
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

  it('includes one fragment per backend, and every fragment is a file of the package', () => {
    const files = Object.keys(packages[0].files);
    for (const id of ['detect', 'vms', 'control']) {
      expect(includesFor(id, 'linux'), id).toEqual([
        'scripts/lib/common.sh', 'scripts/lib/libvirt.sh', 'scripts/lib/proxmox.sh',
        'scripts/lib/incus.sh', 'scripts/lib/vbox.sh',
      ]);
      expect(includesFor(id, 'windows'), id).toEqual(['scripts/lib/hyperv.ps1', 'scripts/lib/vbox.ps1']);
    }
    for (const file of includesFor('vms', 'linux').concat(includesFor('vms', 'windows'))) {
      expect(files, file).toContain(file);
    }
  });

  it('lists the VMs of the usable backends only, with the containers setting, and nothing when the scan found nothing', () => {
    const data = spec?.data as Extract<WidgetSpec['data'], { source: 'command' }> | undefined;
    expect(data?.script).toBe('vms');
    expect(data?.permission).toBe('vm.view');
    expect(data?.when).toEqual({ field: 'config.vm.usable_count', gt: 0 });
    expect(data?.args).toEqual({
      backends: 'config.vm.usable_csv', access: 'config.vm.access', show_containers: 'config.show_containers',
    });
    const w = packages[0].manifest.widgets[0];
    expect(JSON.parse(String(w.columns.config_schema))).toEqual([
      expect.objectContaining({ key: 'show_containers', type: 'boolean', default: false }),
    ]);
  });

  it('gives each power action its permission, its state condition and, when destructive, a confirmation', () => {
    const running = { field: 'state', equals: 'running' };
    const expected: Record<string, { permission: string; when: unknown; confirm: boolean }> = {
      start: { permission: 'vm.control', when: { field: 'state', in: ['shut off', 'saved', 'other'] }, confirm: false },
      resume: { permission: 'vm.control', when: { field: 'state', equals: 'paused' }, confirm: false },
      shutdown: { permission: 'vm.control', when: running, confirm: true },
      reboot: { permission: 'vm.control', when: running, confirm: true },
      suspend: { permission: 'vm.control', when: running, confirm: false },
      reset: { permission: 'vm.force', when: running, confirm: true },
      destroy: { permission: 'vm.force', when: { field: 'state', in: ['running', 'paused', 'saved', 'other'] }, confirm: true },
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

  it('acts on one VM by an id the backend can name, with the backend from a fixed list', () => {
    const BACKENDS = ['libvirt', 'proxmox', 'incus', 'lxd', 'virtualbox', 'hyperv'];
    for (const id of ['start', 'shutdown', 'reboot', 'suspend', 'resume', 'destroy', 'reset']) {
      const a = action(id)!;
      expect(a.target, id).toEqual({ kind: 'vm', param: 'id' });
      const params = a.params as Record<string, { pattern?: string; values?: string[]; from?: string }>;
      expect(params.backend.values, id).toEqual(BACKENDS);
      expect(params.backend.from, id).toBe('backend');
      expect(params.id.from, id).toBe('id');
      expect(params.access.from, id).toBe('access');
      const pattern = new RegExp(params.id.pattern!);
      expect(pattern.test(UUID_A), id).toBe(true);
      expect(pattern.test('100'), id).toBe(true);
      expect(pattern.test('test-ivm-a'), id).toBe(true);
      expect(pattern.test('9'), id).toBe(false);
      expect(pattern.test('-bad'), id).toBe(false);
      expect(pattern.test('bad name'), id).toBe(false);
      expect(pattern.test(`${UUID_A} destroy`), id).toBe(false);
      expect(pattern.test('a;reboot'), id).toBe(false);
      expect(a.variants?.[0]).toMatchObject({ script: 'control' });
      expect(a.variants?.[0].args.op).toBe(`literal:${id}`);
    }
    // The control script's own parameters accept the same ids.
    const control = scriptSpec('control').params;
    const idParam = control.id as { pattern: string; maxLength: number };
    expect(new RegExp(idParam.pattern).test('999999999')).toBe(true);
    expect(idParam.maxLength).toBeGreaterThanOrEqual(63);
  });

  it('keeps the scan reasons and a Rescan button reachable, and offers a list and a dashboard look', () => {
    const blocks = JSON.stringify(spec?.view);
    expect(blocks).toContain('Not scanned yet. Scan this server to find VM software.');
    expect(blocks).toContain('No usable VM software found.');
    expect(blocks).toContain('A usable backend stopped answering: {data.missing_text}. Rescan to look again.');
    expect(blocks).toContain('"actions":["rescan"]');
    expect(blocks).toContain('config.vm.backends');
    expect(spec?.looks).toEqual({ default: 'list', options: [{ id: 'list', label: 'List' }, { id: 'dashboard', label: 'Dashboard' }] });
  });

  it('gives the list a compact row menu that fits the default size, instead of one column per action', () => {
    type Block = { type: string; blocks?: Block[]; view?: { type?: string } };
    const view = spec?.view as unknown as { blocks: Block[] };
    const list = (JSON.parse(JSON.stringify(view)).blocks as Block[])
      .flatMap(b => b.blocks ?? [])
      .find(b => b.type === 'view' && b.view?.type === 'list') as
      { view: { row: { actions: string[]; inline: Record<string, number> } } } | undefined;
    expect(list).toBeTruthy();
    // Every power action stays reachable from the row; the runtime shows `inline[size]` buttons and a "more" menu.
    expect(list!.view.row.actions).toEqual(['start', 'resume', 'shutdown', 'reboot', 'suspend', 'reset', 'destroy']);
    expect(list!.view.row.inline.md).toBeLessThanOrEqual(2);
    expect(list!.view.row.inline.lg).toBeGreaterThanOrEqual(2);
    // The old per-action columns are gone: no table that lists all seven row actions.
    expect(JSON.stringify(view)).not.toContain('"rowActions":["start","shutdown","reboot","suspend","resume","destroy","reset"]');
  });

  it('shows autostart as text (always, if-running or never), not as a yes/no badge', () => {
    const blocks = JSON.stringify(spec?.view);
    expect(blocks).toContain('"title":"Autostart","value":"{autostart}"');
    expect(blocks).not.toContain('"value":"{autostart}","format":"badge"');
  });

  it('keeps every PowerShell script small enough to reach a Windows host', () => {
    const windowsJs = fs.readFileSync(path.join(process.cwd(), 'src/lib/collect/windows.js'), 'utf8');
    const max = /MAX_ENCODED_COMMAND_CHARS = (\d+)/.exec(windowsJs);
    const hard = /MAX_COMMAND_CHARS = (\d+)/.exec(windowsJs);
    // Once core sends Windows scripts on stdin (no command-line limit at all) there is nothing to keep.
    if (!max || !hard) return;
    const prefix = 'powershell.exe -NoLogo -NoProfile -NonInteractive';
    const scripts = fs.readdirSync(path.join(vmDir, 'scripts')).filter(f => f.endsWith('.ps1'));
    expect(scripts.length).toBeGreaterThanOrEqual(3);
    for (const file of scripts) {
      const text = composed(file);
      const plain = `${prefix} -EncodedCommand ${Buffer.from(text, 'utf16le').toString('base64')}`;
      if (plain.length <= Number(max[1])) continue;
      // Over the plain limit, core sends gzip + base64 + iex, which Defender flags on hosts with old definitions: the
      // command must still fit cmd.exe's line. See the plan's follow-up (core: send scripts on stdin).
      const gz = zlib.gzipSync(Buffer.from(text, 'utf8')).toString('base64');
      const boot = `${prefix} -Command "iex (New-Object IO.StreamReader((New-Object IO.Compression.GZipStream((New-Object IO.MemoryStream(,[Convert]::FromBase64String('${gz}'))),[IO.Compression.CompressionMode]::Decompress)),[Text.Encoding]::UTF8)).ReadToEnd()"`;
      expect(boot.length, `${file} must still fit cmd.exe`).toBeLessThanOrEqual(Number(hard[1]));
    }
  });
});

describe('layout view paths', () => {
  it('read the widget data without a "data." prefix (that prefix is only for conditions)', () => {
    const manifest = manifestJson();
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

describe('upgrading from a 0.2.0 widget', () => {
  const manifest = manifestJson();
  const params = manifest.widgets[0].spec.scripts.vms.params;

  it('lists VMs from settings an older scan saved, which have no vm.access and no containers setting', () => {
    // The data source resolves config.vm.access and config.show_containers to undefined for such a widget.
    expect(validateParamValues(params, { backends: 'libvirt' })).toMatchObject({
      backends: 'libvirt', access: 'direct', show_containers: 'false',
    });
  });

  it('shows the list for an older widget whose saved look is still "table"', () => {
    expect(withLookDefault(manifest.widgets[0].spec.looks, { look: 'table' })).toEqual({ look: 'list' });
  });

  it('adds no setting that has no default', () => {
    for (const f of manifest.widgets[0].config_schema) expect(f).toHaveProperty('default');
    // `backends` is the only script parameter without a default, and it existed in 0.2.0.
    for (const [name, p] of Object.entries(params) as [string, { default?: unknown }][]) {
      if (name === 'backends') continue;
      expect(p, name).toHaveProperty('default');
    }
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

  it('picks the real Incus next to the lxc installer stub, and never runs the stub', () => {
    const marker = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'vm-stub-')), 'ran');
    const stub = `#!/bin/sh\necho ran > ${marker}\nexec /snap/bin/lxc "$@"\n`;
    const r = runScript('detect.sh', {}, { incus: INCUS, lxc: stub });
    expect(r.status, r.stderr).toBe(0);
    expect(fs.existsSync(marker)).toBe(false);
    const byId = Object.fromEntries(JSON.parse(r.stdout).backends.map((b: { id: string }) => [b.id, b]));
    expect(byId.incus).toMatchObject({ installed: true, usable: true, version: '6.0.0', vm_count: 3, state: 'usable' });
    expect(byId.lxd).toMatchObject({ installed: false, usable: false, state: 'absent' });
    expect(JSON.parse(r.stdout).usable_csv).toBe('incus');
  });

  it('reports Incus as installed but out of reach, naming the incus-admin group', () => {
    const r = runScript('detect.sh', {}, { incus: '#!/bin/sh\nexit 1\n' });
    const incus = JSON.parse(r.stdout).backends.find((b: { id: string }) => b.id === 'incus');
    expect(incus).toMatchObject({ installed: true, usable: false, state: 'installed' });
    expect(incus.note).toContain('incus-admin');
  });

  it('detects VirtualBox as usable for the account, and says whose VMs they are', () => {
    const r = runScript('detect.sh', {}, { VBoxManage: VBOXMANAGE });
    const vbox = JSON.parse(r.stdout).backends.find((b: { id: string }) => b.id === 'virtualbox');
    expect(vbox).toMatchObject({ installed: true, usable: true, version: '7.2.22r175245', vm_count: 2, state: 'usable' });
    expect(vbox.note).toContain('account Bosun logs in as');
    expect(JSON.parse(r.stdout).usable_csv).toBe('virtualbox');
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
    expect(byName['test-nested-a']).toMatchObject({
      backend: 'libvirt', backend_name: 'libvirt / KVM', id: UUID_A, name: 'test-nested-a', state: 'running',
      vcpus: 1, memory_mb: 128, disk_gb: 0, uptime: 4321, uptime_text: '1 h 12 min', autostart: 'never',
      os: 'org.ubuntu.ubuntu 24.04', kind: 'vm', access: '',
    });
    expect(byName['test-nested-a'].detail_text).toBe(
      'libvirt / KVM · 1 vCPU · 128 MiB · 0 GB · up 1 h 12 min · autostart never · org.ubuntu.ubuntu 24.04');
    expect(byName['test-nested-b']).toMatchObject({
      state: 'shut off', vcpus: 2, memory_mb: 1024, disk_gb: 10, uptime: null, autostart: 'always', os: '',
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
    const r = runScript('vms.sh', { backends: 'vmware,libvirt' }, LIBVIRT_FULL);
    const doc = JSON.parse(r.stdout);
    expect(doc.backends.map((b: { id: string }) => b.id)).toEqual(['vmware', 'libvirt']);
    expect(doc.backends[0]).toMatchObject({ ok: false, note: 'VMware (vmrun) is not managed by this widget yet' });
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

  it('lists the Proxmox VMs of this node only, with the paused one, onboot and bytes turned into MiB and GB', () => {
    const r = runScript('vms.sh', { backends: 'proxmox' }, { pvesh: PVESH });
    expect(r.status, r.stderr).toBe(0);
    const doc = JSON.parse(r.stdout);
    const byId = Object.fromEntries(doc.vms.map((v: { id: string }) => [v.id, v]));
    expect(doc.total).toBe(3);
    expect(doc.running).toBe(1);
    expect(byId['100']).toMatchObject({
      backend: 'proxmox', backend_name: 'Proxmox VE', id: '100', name: 'web', state: 'running',
      vcpus: 2, memory_mb: 2048, disk_gb: 32, uptime: 86400, autostart: 'always', os: 'l26',
    });
    expect(byId['101']).toMatchObject({ state: 'shut off', vcpus: 4, memory_mb: 4096, uptime: null, autostart: 'never' });
    expect(byId['102']).toMatchObject({ state: 'paused', name: 'paused-vm', autostart: 'never', os: 'win11' });
    expect(doc.summary_text).toBe('Proxmox VE 1/3 running');
  });

  it('falls back to qm list when pvesh is missing', () => {
    const r = runScript('vms.sh', { backends: 'proxmox' }, { qm: QM_OK });
    const doc = JSON.parse(r.stdout);
    expect(doc.total).toBe(1);
    expect(doc.vms[0]).toMatchObject({ backend: 'proxmox', id: '100', name: 'web', state: 'running', memory_mb: 2048, autostart: null });
  });

  it('says a Proxmox host that stopped answering needs a rescan', () => {
    const r = runScript('vms.sh', { backends: 'proxmox' }, { qm: '#!/bin/sh\nexit 1\n' });
    const doc = JSON.parse(r.stdout);
    expect(doc.missing).toEqual(['proxmox']);
    expect(doc.summary_text).toBe('Proxmox VE not answering');
  });

  it('lists only the Incus VMs by default, and the containers when the setting is on', () => {
    const vms = runScript('vms.sh', { backends: 'incus' }, { incus: INCUS });
    expect(vms.status, vms.stderr).toBe(0);
    const doc = JSON.parse(vms.stdout);
    expect(doc.total).toBe(1);
    expect(doc.backends[0].note).toContain('2 container(s) hidden');
    const vm = doc.vms[0];
    expect(vm).toMatchObject({
      backend: 'incus', backend_name: 'Incus', id: 'test-ivm-a', name: 'test-ivm-a', state: 'running',
      // The live capture has no `boot.autostart`, so the backend does not say (null), it is not reported as never.
      vcpus: 1, memory_mb: 512, disk_gb: null, autostart: null, kind: 'vm', os: 'Alpine 3.21',
    });
    expect(vm.uptime === null || vm.uptime >= 0).toBe(true);

    const all = JSON.parse(runScript('vms.sh', { backends: 'incus', show_containers: 'true' }, { incus: INCUS }).stdout);
    expect(all.total).toBe(3);
    const byName = Object.fromEntries(all.vms.map((v: { name: string }) => [v.name, v]));
    expect(byName['test-ct-a']).toMatchObject({
      state: 'paused', kind: 'container', vcpus: null, memory_mb: null, disk_gb: null, autostart: 'always',
    });
    expect(byName['test-ct-b']).toMatchObject({ state: 'shut off', kind: 'container', memory_mb: null, uptime: null, autostart: null });
    expect(all.summary_text).toBe('Incus 1/3 running');
  });

  it('counts a CPU range, and never shows the host memory for a container', () => {
    const incus = `#!/bin/sh
case "$*" in
  *"list --format json"*) printf '%s' '${INCUS_NEVER_STARTED}' ;;
  *) exit 1 ;;
esac
`;
    const doc = JSON.parse(runScript('vms.sh', { backends: 'incus', show_containers: 'true' }, { incus }).stdout);
    // Running but never started (1970): no uptime. limits.cpu "0-3" is four CPUs, limits.memory 1GiB is 1024 MiB.
    expect(doc.vms[0]).toMatchObject({ vcpus: 4, memory_mb: 1024, uptime: null, state: 'running' });
  });

  it('asks Incus through sudo -n when this account cannot read its socket', () => {
    const calls = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'vm-calls-')), 'calls');
    const incus = `#!/bin/sh
[ "$SUDO" = 1 ] || exit 1
case "$*" in
  *"list --format json"*) printf '%s' '${INCUS_LIST}' ;;
  *) exit 1 ;;
esac
`;
    const sudo = `#!/bin/sh
[ "$1" = -n ] || exit 1
shift
echo "sudo $*" >> ${calls}
SUDO=1 exec "$@"
`;
    const r = runScript('vms.sh', { backends: 'incus' }, { incus, sudo });
    expect(r.status, r.stderr).toBe(0);
    const doc = JSON.parse(r.stdout);
    expect(doc.total).toBe(1);
    expect(fs.readFileSync(calls, 'utf8')).toContain('sudo incus list --format json');
  });

  it('lists the VirtualBox VMs of the account, with the paused one and its states', () => {
    const r = runScript('vms.sh', { backends: 'virtualbox' }, { VBoxManage: VBOXMANAGE });
    expect(r.status, r.stderr).toBe(0);
    const doc = JSON.parse(r.stdout);
    expect(doc.total).toBe(2);
    expect(doc.running).toBe(0);
    const byName = Object.fromEntries(doc.vms.map((v: { name: string }) => [v.name, v]));
    expect(byName['test-vbox-a']).toMatchObject({
      backend: 'virtualbox', backend_name: 'VirtualBox', id: VBOX_UUID_A, state: 'paused',
      vcpus: 1, memory_mb: 256, disk_gb: null, uptime: null, autostart: 'always', os: 'Other Linux (64-bit)', kind: 'vm',
    });
    expect(byName['test-vbox-b']).toMatchObject({ state: 'shut off', autostart: 'never' });
    expect(doc.summary_text).toBe('VirtualBox 0/2 running');
  });

  it('reads a running VirtualBox VM uptime from VMStateChangeTime and sums its disks', () => {
    const r = runScript('vms.sh', { backends: 'virtualbox' }, { VBoxManage: VBOXMANAGE_WITH_DISK });
    const doc = JSON.parse(r.stdout);
    expect(doc.vms[0]).toMatchObject({ state: 'running', vcpus: 2, memory_mb: 2048, disk_gb: 10 });
    expect(doc.vms[0].uptime).toBeGreaterThan(0);
  });

  it('lists the VMs of several backends together, each row carrying its own backend', () => {
    const r = runScript('vms.sh', { backends: 'libvirt,virtualbox' }, { ...LIBVIRT_FULL, VBoxManage: VBOXMANAGE });
    expect(r.status, r.stderr).toBe(0);
    const doc = JSON.parse(r.stdout);
    expect(doc.total).toBe(5);
    expect(doc.backends.map((b: { id: string; vm_count: number }) => [b.id, b.vm_count])).toEqual([['libvirt', 3], ['virtualbox', 2]]);
    expect(doc.summary_text).toBe('libvirt / KVM 1/3 running; VirtualBox 0/2 running');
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
  const recorder = (name: string, file: string) => `#!/bin/sh
echo "${name} $*" >> ${file}
exit 0
`;

  it('runs the matching virsh command for every libvirt operation', () => {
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
    const text = fs.readFileSync(file, 'utf8');
    expect(text).toContain(`sudo virsh -c qemu:///system start ${UUID_A}`);
    expect(text).toContain(`virsh -c qemu:///system start ${UUID_A}`);
  });

  it('runs qm for every Proxmox operation, with a bounded shutdown timeout', () => {
    const expected: Record<string, string> = {
      start: 'qm start 100', shutdown: 'qm shutdown 100 --timeout 60', reboot: 'qm reboot 100',
      suspend: 'qm suspend 100', resume: 'qm resume 100', destroy: 'qm stop 100', reset: 'qm reset 100',
    };
    for (const [op, want] of Object.entries(expected)) {
      const file = calls();
      const r = runScript('control.sh', { backend: 'proxmox', id: '100', op }, { qm: recorder('qm', file) });
      expect(r.status, `${op}: ${r.stdout}${r.stderr}`).toBe(0);
      expect(fs.readFileSync(file, 'utf8').trim()).toBe(want);
      expect(r.stdout).toMatch(/^DONE /);
    }
  });

  it('runs incus for every Incus operation, forcing only the force actions', () => {
    const expected: Record<string, string> = {
      start: 'incus start test-ivm-a', shutdown: 'incus stop test-ivm-a', reboot: 'incus restart test-ivm-a',
      suspend: 'incus pause test-ivm-a', resume: 'incus resume test-ivm-a',
      destroy: 'incus stop test-ivm-a --force', reset: 'incus restart test-ivm-a --force',
    };
    for (const [op, want] of Object.entries(expected)) {
      const file = calls();
      const r = runScript('control.sh', { backend: 'incus', id: 'test-ivm-a', op }, { incus: recorder('incus', file) });
      expect(r.status, `${op}: ${r.stdout}${r.stderr}`).toBe(0);
      expect(fs.readFileSync(file, 'utf8').trim()).toBe(want);
    }
  });

  it('runs lxc for an LXD instance, with the same operations', () => {
    const file = calls();
    const r = runScript('control.sh', { backend: 'lxd', id: 'test-ivm-a', op: 'shutdown' }, { lxc: recorder('lxc', file) });
    expect(r.status, r.stderr).toBe(0);
    expect(fs.readFileSync(file, 'utf8').trim()).toBe('lxc stop test-ivm-a');
  });

  it('runs VBoxManage for every VirtualBox operation, and refuses a graceful reboot', () => {
    const expected: Record<string, string> = {
      start: `VBoxManage startvm ${VBOX_UUID_A} --type headless`,
      shutdown: `VBoxManage controlvm ${VBOX_UUID_A} acpipowerbutton`,
      suspend: `VBoxManage controlvm ${VBOX_UUID_A} pause`,
      resume: `VBoxManage controlvm ${VBOX_UUID_A} resume`,
      destroy: `VBoxManage controlvm ${VBOX_UUID_A} poweroff`,
      reset: `VBoxManage controlvm ${VBOX_UUID_A} reset`,
    };
    for (const [op, want] of Object.entries(expected)) {
      const file = calls();
      const r = runScript('control.sh', { backend: 'virtualbox', id: VBOX_UUID_A, op }, { VBoxManage: recorder('VBoxManage', file) });
      expect(r.status, `${op}: ${r.stdout}${r.stderr}`).toBe(0);
      expect(fs.readFileSync(file, 'utf8').trim()).toBe(want);
    }
    const file = calls();
    const reboot = runScript('control.sh', { backend: 'virtualbox', id: VBOX_UUID_A, op: 'reboot' }, { VBoxManage: recorder('VBoxManage', file) });
    expect(reboot.status).toBe(1);
    expect(reboot.stdout.trim()).toBe('ERROR: a graceful reboot is not supported by VirtualBox, use Reset');
    expect(fs.existsSync(file)).toBe(false);
  });

  it('refuses an id that is not the backend\'s shape, without running anything', () => {
    const cases: [string, string][] = [
      ['libvirt', 'test-nested-a'], ['libvirt', `${UUID_A} destroy`], ['libvirt', '$(reboot)'],
      ['virtualbox', 'test-vbox-a'], ['proxmox', UUID_A], ['proxmox', '99'], ['proxmox', '100;reboot'],
      ['incus', '1bad'], ['incus', 'bad name'], ['lxd', 'x'.repeat(64)],
    ];
    for (const [backend, id] of cases) {
      const file = calls();
      const stubs = {
        virsh: virsh(file), qm: recorder('qm', file), incus: recorder('incus', file),
        lxc: recorder('lxc', file), VBoxManage: recorder('VBoxManage', file),
      };
      const r = runScript('control.sh', { backend, id, op: 'start' }, stubs);
      expect(r.status, `${backend} ${id}`).toBe(2);
      expect(r.stdout.trim(), `${backend} ${id}`).toBe('ERROR: invalid VM id');
      expect(fs.existsSync(file), `${backend} ${id}`).toBe(false);
    }
  });

  it('refuses another backend and an unknown operation', () => {
    const file = calls();
    const other = runScript('control.sh', { backend: 'hyperv', id: UUID_A, op: 'start' }, { virsh: virsh(file) });
    expect(other.status).toBe(2);
    expect(other.stdout).toContain('unsupported backend');
    const unknown = runScript('control.sh', { backend: 'libvirt', id: UUID_A, op: 'nuke' }, { virsh: virsh(file) });
    expect(unknown.status).toBe(2);
    expect(unknown.stdout).toContain('unknown operation');
    expect(fs.existsSync(file)).toBe(false);
  });

  it('reports what the backend said when the action fails', () => {
    const libvirt = runScript('control.sh', { backend: 'libvirt', id: UUID_A, op: 'start', access: '' },
      { virsh: '#!/bin/sh\necho "error: failed to get domain" >&2\nexit 1\n' });
    expect(libvirt.status).toBe(1);
    expect(libvirt.stdout.trim()).toBe('ERROR: error: failed to get domain');

    const proxmox = runScript('control.sh', { backend: 'proxmox', id: '100', op: 'start' },
      { qm: '#!/bin/sh\necho "Configuration file does not exist" >&2\nexit 1\n' });
    expect(proxmox.status).toBe(1);
    expect(proxmox.stdout.trim()).toBe('ERROR: Configuration file does not exist');

    const incus = runScript('control.sh', { backend: 'incus', id: 'test-ivm-a', op: 'start' },
      { incus: '#!/bin/sh\necho "Error: Instance is already running" >&2\nexit 1\n' });
    expect(incus.status).toBe(1);
    expect(incus.stdout.trim()).toBe('ERROR: Error: Instance is already running');

    const vbox = runScript('control.sh', { backend: 'virtualbox', id: VBOX_UUID_A, op: 'start' },
      { VBoxManage: '#!/bin/sh\necho "VBoxManage: error: Could not find a registered machine" >&2\nexit 1\n' });
    expect(vbox.status).toBe(1);
    expect(vbox.stdout.trim()).toBe('ERROR: VBoxManage: error: Could not find a registered machine');
  });

  it('passes an Incus name as one argument, so a name can never become another argument', () => {
    const file = calls();
    const r = runScript('control.sh', { backend: 'incus', id: 'test-ivm-a', op: 'start' }, { incus: recorder('incus', file) });
    expect(r.status, r.stderr).toBe(0);
    expect(fs.readFileSync(file, 'utf8').trim()).toBe('incus start test-ivm-a');
  });

  it('runs qm through sudo -n when the scan did not record the elevation but only sudo works', () => {
    const file = calls();
    const qm = `#!/bin/sh
[ "$SUDO" = 1 ] || exit 1
echo "qm $*" >> ${file}
exit 0
`;
    const sudo = `#!/bin/sh
[ "$1" = -n ] || exit 1
shift
echo "sudo $*" >> ${file}
SUDO=1 exec "$@"
`;
    const r = runScript('control.sh', { backend: 'proxmox', id: '100', op: 'start' }, { qm, sudo });
    expect(r.status, r.stdout + r.stderr).toBe(0);
    expect(r.stdout).toMatch(/^DONE /);
    expect(fs.readFileSync(file, 'utf8')).toContain('qm start 100');
  });
});

/** A PowerShell harness that defines the stub cmdlets, then runs one package script in the same session. */
function runPwsh(stubs: string, script: string, env: Record<string, string> = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'vm-pwsh-'));
  // One script: the stubs, then the package script with its fragments included (as the package does). A dot-sourced
  // script would swallow `exit`, so this runs the script the way the host does.
  const file = path.join(dir, 'script.ps1');
  fs.writeFileSync(file, `${stubs}\n${composed(script)}\n`);
  return spawnSync('pwsh', ['-NoProfile', '-NonInteractive', '-File', file], {
    encoding: 'utf8', timeout: 60_000, env: { ...process.env, ...env },
  });
}

const HYPERV_STUB = `
function Get-VM { param($ErrorAction, $Id)
  [pscustomobject]@{ Id = [guid]'${UUID_A}'; Name = 'test-nested-a'; State = 'Running'; ProcessorCount = 1
    MemoryAssigned = 134217728; MemoryStartup = 134217728; Uptime = [timespan]::FromSeconds(3600)
    AutomaticStartAction = 'Nothing'; KVPItems = @([pscustomobject]@{ Name = 'OSName'; Data = 'Ubuntu 24.04' }) },
  [pscustomobject]@{ Id = [guid]'${UUID_B}'; Name = 'test-nested-b'; State = 'Off'; ProcessorCount = 2
    MemoryAssigned = 0; MemoryStartup = 536870912; Uptime = $null
    AutomaticStartAction = 'StartIfRunning'; KVPItems = @() },
  [pscustomobject]@{ Id = [guid]'${UUID_C}'; Name = 'test-nested-c'; State = 'Off'; ProcessorCount = 1
    MemoryAssigned = 0; MemoryStartup = 268435456; Uptime = $null
    AutomaticStartAction = 'Always'; KVPItems = @() }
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
  it.each(['detect.ps1', 'vms.ps1', 'control.ps1', 'lib/hyperv.ps1', 'lib/vbox.ps1'])('%s parses', (file) => {
    if (!hasPwsh) return;
    const target = path.join(vmDir, 'scripts', file).replace(/'/g, "''");
    const r = spawnSync('pwsh', ['-NoProfile', '-Command',
      `$e=$null; $null=[System.Management.Automation.Language.Parser]::ParseFile('${target}', [ref]$null, [ref]$e); if ($e) { $e | ForEach-Object { $_.Message }; exit 1 }`],
    { encoding: 'utf8' });
    expect(r.status, r.stdout + r.stderr).toBe(0);
  });

  it('shapes Hyper-V rows the way the widget reads them, with the real autostart value', () => {
    const text = composed('vms.ps1');
    for (const key of ['Get-VM', 'MemoryAssigned', 'MemoryStartup', 'Uptime.TotalSeconds', 'KVPItems', 'ProcessorCount', 'AutomaticStartAction', 'Get-VMHardDiskDrive', 'Get-VHD', 'FmtUp']) {
      expect(text).toContain(key);
    }
    for (const value of ["'always'", "'if-running'", "'never'"]) expect(text).toContain(value);
    if (!hasPwsh) return;
    const r = runPwsh(HYPERV_STUB, 'vms.ps1', { BOSUN_PARAM_backends: 'hyperv' });
    expect(r.status, r.stderr).toBe(0);
    const doc = JSON.parse(r.stdout);
    expect(doc.total).toBe(3);
    expect(doc.running).toBe(1);
    expect(doc.summary_text).toBe('Hyper-V 1/3 running');
    expect(doc.vms[0]).toMatchObject({
      backend: 'hyperv', backend_name: 'Hyper-V', id: UUID_A, name: 'test-nested-a', state: 'running',
      vcpus: 1, memory_mb: 128, disk_gb: 0, uptime: 3600, autostart: 'never', os: 'Ubuntu 24.04', kind: 'vm', access: '',
    });
    expect(doc.vms[1]).toMatchObject({ state: 'shut off', vcpus: 2, memory_mb: 512, uptime: null, autostart: 'if-running', os: '' });
    expect(doc.vms[2]).toMatchObject({ autostart: 'always' });
    expect(doc.running_vms.map((v: { name: string }) => v.name)).toEqual(['test-nested-a']);
    expect(doc.backends).toEqual([{ id: 'hyperv', name: 'Hyper-V', ok: true, vm_count: 3, note: '' }]);
    expect(doc.missing).toEqual([]);
  });

  it('says a Hyper-V host that stopped answering needs a rescan', () => {
    const text = composed('vms.ps1');
    expect(text).toContain('Hyper-V no longer answers for this account; Rescan to look again');
    if (!hasPwsh) return;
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
    const text = composed('detect.ps1');
    for (const key of ['vmms.exe', 'ProductVersion', 'Lxss', 'HypervisorPresent', 'usable_csv', 'VBoxManage.exe', 'VBOX_MSI_INSTALL_PATH']) {
      expect(text).toContain(key);
    }
    // The probe must never start an install: only the registry is read.
    expect(text).not.toMatch(/wsl(\.exe)?\s+(--install|--update)/);
    if (!hasPwsh) return;
    const r = runPwsh(DETECT_STUB, 'detect.ps1');
    expect(r.status, r.stderr).toBe(0);
    const doc = JSON.parse(r.stdout);
    const byId = Object.fromEntries(doc.backends.map((b: { id: string }) => [b.id, b]));
    expect(byId.hyperv).toMatchObject({ installed: true, usable: true, vm_count: 1, version: '10.0.26100.1', state: 'usable' });
    expect(byId.virtualbox).toMatchObject({ installed: false, usable: false, state: 'absent' });
    expect(byId.wsl).toMatchObject({ installed: false, usable: false, state: 'absent' });
    expect(byId.wsl.note).toContain('no distribution');
    expect(doc.usable_csv).toBe('hyperv');
    expect(doc.host).toMatchObject({ edition: 'Server', hyperv_capable: true, hypervisor_present: true });
  });

  it('reads the malformed lines of showvminfo --machinereadable without losing the VM', () => {
    // Both the live capture and the script are checked here: the capture has `VRDEClients==0`, a leading-space line
    // with no `=` and a VideoMode value that is not quoted as a whole.
    expect(VBOX_CAPTURE).toContain('VRDEClients==0');
    expect(VBOX_CAPTURE).toContain('\n rec_screen0');
    const text = composed('vms.ps1');
    for (const key of ["'^([A-Za-z0-9_.-]+)=(.*)$'", 'VMStateChangeTime', 'ParseExact', 'showvminfo', 'list vms', 'list runningvms', 'startvm']) {
      expect(text).toContain(key);
    }
    if (!hasPwsh) return;
    const r = runPwsh(`
function Get-Command { param($Name) if ($Name -eq 'VBoxManage.exe') { $null } else { Microsoft.PowerShell.Core\\Get-Command $Name } }
function Test-Path { param($Path) $Path -like '*Oracle\\VirtualBox\\VBoxManage.exe' }
`, 'vms.ps1', { BOSUN_PARAM_backends: 'virtualbox' });
    // Without a real VBoxManage.exe the backend reports that it no longer answers rather than failing the whole list.
    const doc = JSON.parse(r.stdout);
    expect(doc.backends[0]).toMatchObject({ id: 'virtualbox', ok: false });
    expect(doc.backends[0].note).toContain('Rescan');
  });

  it('refuses a VirtualBox reboot on Windows, and never starts one with a bad id', () => {
    const text = composed('control.ps1');
    expect(text).toContain('a graceful reboot is not supported by VirtualBox, use Reset');
    expect(text).toContain('if ($id -notmatch');
    expect(text).toContain("'hyperv' { HVControl $op }");
    expect(text).toContain("'virtualbox' { VBoxControl $op }");
    if (!hasPwsh) return;
    const reboot = runPwsh('', 'control.ps1', { BOSUN_PARAM_id: VBOX_UUID_A, BOSUN_PARAM_backend: 'virtualbox', BOSUN_PARAM_op: 'reboot' });
    expect(reboot.status).toBe(1);
    expect(reboot.stdout.trim()).toBe('ERROR: a graceful reboot is not supported by VirtualBox, use Reset');
    const bad = runPwsh('', 'control.ps1', { BOSUN_PARAM_id: 'test-vbox-a', BOSUN_PARAM_backend: 'virtualbox', BOSUN_PARAM_op: 'start' });
    expect(bad.status).toBe(2);
    expect(bad.stdout.trim()).toBe('ERROR: invalid VM id');
  });
});
