import { describe, expect, it } from 'vitest';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { spawnSync } from 'child_process';
import { readBundledPackages } from './bundled';
import { buildScriptInvocation } from './runtime/script-run';
import type { WidgetSpec } from './runtime/spec';

const root = path.join(process.cwd(), 'widgets');
const vmDir = path.join(root, 'vm');
const read = (name: string) => fs.readFileSync(path.join(vmDir, 'scripts', name), 'utf8');
const hasPwsh = spawnSync('pwsh', ['-NoProfile', '-Command', 'exit 0']).status === 0;

/** A PATH with the shell tools the scripts use and only the VM tools a test stubs, so the host's own tools never count. */
const BASE_TOOLS = ['sh', 'sed', 'grep', 'cut', 'tr', 'date', 'head', 'wc', 'ps', 'cat', 'env', 'mktemp', 'rm'];
function fakePath(stubs: Record<string, string> = {}): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'vm-path-'));
  for (const tool of BASE_TOOLS) {
    const found = spawnSync('sh', ['-c', `command -v ${tool}`], { encoding: 'utf8' }).stdout.trim();
    if (found) fs.symlinkSync(found, path.join(dir, tool));
  }
  for (const [name, body] of Object.entries(stubs)) {
    const file = path.join(dir, name);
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

describe('the vm package manifest', () => {
  const { packages, errors } = readBundledPackages(root, ['vm']);

  it('validates, and is version 0.1.0 for widget API level 20', () => {
    expect(errors).toEqual([]);
    expect(packages).toHaveLength(1);
    const m = packages[0].manifest;
    expect(m.id).toBe('vm');
    expect(m.version).toBe('0.1.0');
    expect(m.requires?.api).toBe(20);
    expect(m.permissions.map(p => [p.id, p.defaultLevel])).toEqual([['vm.view', 'viewer'], ['vm.scan', 'operator']]);
  });

  it('scans with a job that saves the result into the widget settings', () => {
    const w = packages[0].manifest.widgets[0];
    expect(w.type).toBe('vm');
    expect(Number(w.columns.supports_linux)).toBe(1);
    expect(Number(w.columns.supports_windows)).toBe(1);
    const scan = w.spec?.actions.find(a => a.id === 'scan');
    expect(scan).toMatchObject({ kind: 'script', job: true, stores: 'config', permission: 'vm.scan' });
    expect(scan?.configMap).toMatchObject({
      'vm.scanned_at': 'scanned_at', 'vm.backends': 'backends', 'vm.usable': 'usable',
      'vm.usable_count': 'usable_count', 'vm.usable_csv': 'usable_csv', 'vm.host': 'host',
    });
  });

  it('collects status only when the scan found a usable backend', () => {
    const data = packages[0].manifest.widgets[0].spec?.data as Extract<WidgetSpec['data'], { source: 'command' }> | undefined;
    expect(data?.when).toEqual({ field: 'config.vm.usable_count', gt: 0 });
    expect(data?.args).toEqual({ backends: 'config.vm.usable_csv' });
    expect(data?.script).toBe('status');
  });

  it('lists the scan result and the reasons nothing is usable', () => {
    const blocks = JSON.stringify(packages[0].manifest.widgets[0].spec?.view);
    expect(blocks).toContain('Not scanned yet. Scan this server to find VM software.');
    expect(blocks).toContain('No usable VM software found.');
    expect(blocks).toContain('config.vm.scanned_at');
    expect(blocks).toContain('Rescan');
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

describe('vm status.sh', () => {
  it('asks only the ids it is given and reports their VM count', () => {
    const r = runScript('status.sh', { backends: 'libvirt' }, { virsh: VIRSH_OK });
    expect(r.status, r.stderr).toBe(0);
    const doc = JSON.parse(r.stdout);
    expect(doc.backends).toEqual([{ id: 'libvirt', name: 'libvirt / KVM', ok: true, vm_count: 2, note: '' }]);
    expect(doc.missing).toEqual([]);
  });

  it('says which backend stopped answering, and points at a rescan', () => {
    const r = runScript('status.sh', { backends: 'libvirt,proxmox' }, { virsh: VIRSH_FAIL });
    const doc = JSON.parse(r.stdout);
    expect(doc.missing).toEqual(['libvirt', 'proxmox']);
    expect(doc.missing_text).toBe('libvirt / KVM, Proxmox VE');
    for (const b of doc.backends) {
      expect(b.ok).toBe(false);
      expect(b.note).toContain('Rescan');
    }
  });

  it('runs nothing when the scan found nothing', () => {
    const r = runScript('status.sh', { backends: '' });
    const doc = JSON.parse(r.stdout);
    expect(doc.backends).toEqual([]);
    expect(doc.missing).toEqual([]);
  });
});

describe('vm detect.ps1', () => {
  it.skipIf(!hasPwsh)('parses', () => {
    const file = path.join(vmDir, 'scripts', 'detect.ps1').replace(/'/g, "''");
    const r = spawnSync('pwsh', ['-NoProfile', '-Command',
      `$e=$null; $null=[System.Management.Automation.Language.Parser]::ParseFile('${file}', [ref]$null, [ref]$e); if ($e) { $e | ForEach-Object { $_.Message }; exit 1 }`],
      { encoding: 'utf8' });
    expect(r.status, r.stdout + r.stderr).toBe(0);
  });

  it.skipIf(!hasPwsh)('status.ps1 parses', () => {
    const file = path.join(vmDir, 'scripts', 'status.ps1').replace(/'/g, "''");
    const r = spawnSync('pwsh', ['-NoProfile', '-Command',
      `$e=$null; $null=[System.Management.Automation.Language.Parser]::ParseFile('${file}', [ref]$null, [ref]$e); if ($e) { $e | ForEach-Object { $_.Message }; exit 1 }`],
      { encoding: 'utf8' });
    expect(r.status, r.stdout + r.stderr).toBe(0);
  });
});
