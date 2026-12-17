import { afterAll, afterEach, beforeEach, describe, expect, it } from 'vitest';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { spawnSync } from 'child_process';
import { createHash } from 'crypto';
import { readBundledPackages } from './bundled';
import { buildScriptInvocation, validateParamValues } from './runtime/script-run';
import { composeScript } from './runtime/script-compose.js';
import { execScript } from '../collect/windows';
import { chunkVkEvents, MAX_KEYSEQ_JSON_CHARS, textToVkEvents } from '../display/vk';
import { withLookDefault } from './runtime/looks';
import { buildWidgetTools } from '../mcp/tools';
import { evalCond } from './runtime/spec';
import type { WidgetSpec } from './runtime/spec';
import { editorFieldVisible, editorInitial } from './runtime/layout';
import type { EditorField } from './runtime/spec-v2';

const root = path.join(process.cwd(), 'widgets');
const vmDir = path.join(root, 'vm');
const fixtures = path.join(process.cwd(), 'src/lib/widgets/__fixtures__/vm');
const read = (name: string) => fs.readFileSync(path.join(vmDir, 'scripts', name), 'utf8');
const manifestJson = () => JSON.parse(fs.readFileSync(path.join(vmDir, 'manifest.json'), 'utf8'));
const scriptSpec = (id: string) => manifestJson().widgets[0].spec.scripts[id];
const includesFor = (id: string, platform: 'linux' | 'windows'): string[] => scriptSpec(id).include?.[platform] ?? [];
/** The script as the host receives it: the file with its fragments inserted after the shebang (as core does). */
function composed(name: string): string {
  const id = name.replace(/\.(sh|ps1)$/, '').replace(/-/g, '_');
  const platform = name.endsWith('.ps1') ? 'windows' : 'linux';
  const fragments = includesFor(id, platform).map(f => fs.readFileSync(path.join(vmDir, f), 'utf8'));
  return composeScript(read(name), fragments);
}
const hasPwsh = spawnSync('pwsh', ['-NoProfile', '-Command', 'exit 0']).status === 0;

/** A fake host root for the scripts: Debian, /dev/kvm, a vmx flag and systemd. Tests set BOSUN_TEST_ROOT to it. */
const TEST_ROOT = (() => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'vm-root-'));
  fs.mkdirSync(path.join(root, 'etc'), { recursive: true });
  fs.writeFileSync(path.join(root, 'etc/os-release'), 'ID=debian\nPRETTY_NAME="Debian GNU/Linux 13"\nID_LIKE=debian\n');
  fs.mkdirSync(path.join(root, 'dev'), { recursive: true });
  fs.writeFileSync(path.join(root, 'dev/kvm'), '');
  fs.mkdirSync(path.join(root, 'proc'), { recursive: true });
  fs.writeFileSync(path.join(root, 'proc/cpuinfo'), 'processor\t: 0\nflags\t\t: fpu vmx\n');
  fs.mkdirSync(path.join(root, 'run/systemd/system'), { recursive: true });
  return root;
})();

/** A PATH with the shell tools the scripts use and only the VM tools a test stubs, so the host's own tools never count. */
const BASE_TOOLS = ['sh', 'sed', 'grep', 'cut', 'tr', 'date', 'head', 'tail', 'wc', 'ps', 'cat', 'env', 'mktemp', 'rm', 'awk', 'mkdir', 'rmdir', 'basename', 'dirname', 'find', 'sleep', 'chmod', 'nohup', 'id', 'stat', 'sha256sum', 'sha512sum', 'install', 'cp', 'mv', 'sort', 'cmp', 'ln'];
function fakePath(stubs: Record<string, string> = {}): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'vm-path-'));
  for (const tool of BASE_TOOLS) {
    const found = spawnSync('sh', ['-c', `command -v ${tool}`], { encoding: 'utf8' }).stdout.trim();
    if (found) fs.symlinkSync(found, path.join(dir, tool));
  }
  for (const [name, body] of Object.entries({
    ps: '#!/bin/sh\nexit 0\n',
    'systemd-detect-virt': '#!/bin/sh\necho none\n',
    docker: '#!/bin/sh\nexit 1\n',
    podman: '#!/bin/sh\nexit 1\n',
    ...stubs,
  })) {
    const file = path.join(dir, name);
    // A stub may replace a base tool, which is a symlink to the real binary: remove the link first, or the write would
    // go through it and overwrite the host's own tool.
    fs.rmSync(file, { force: true });
    fs.writeFileSync(file, body, { mode: 0o755 });
  }
  return dir;
}

function runScript(name: string, params: Record<string, string> = {}, stubs: Record<string, string> = {}, extraEnv: Record<string, string> = {}) {
  const inv = buildScriptInvocation('linux', composed(name), params);
  return spawnSync('sh', ['-c', inv.command], {
    input: inv.stdin, encoding: 'utf8', timeout: 30_000,
    env: { ...process.env, PATH: fakePath(stubs), HOME: os.tmpdir(), BOSUN_TEST_ROOT: TEST_ROOT, ...extraEnv },
  });
}

/** The script composed with extra fragments after the package's own (a test stands in for a host capability). */
function composedWith(name: string, extra: string[]): string {
  const id = name.replace(/\.(sh|ps1)$/, '');
  const platform = name.endsWith('.ps1') ? 'windows' : 'linux';
  const fragments = includesFor(id, platform).map(f => fs.readFileSync(path.join(vmDir, f), 'utf8'));
  return composeScript(read(name), [...fragments, ...extra]);
}

/** Run a small shell snippet with the same fake PATH as the package scripts (for a pure function of a fragment). */
function runSh(snippet: string, stubs: Record<string, string> = {}, input = '', extraEnv: Record<string, string> = {}) {
  return spawnSync('sh', ['-c', snippet], {
    input, encoding: 'utf8', timeout: 30_000,
    env: { ...process.env, PATH: fakePath(stubs), HOME: os.tmpdir(), BOSUN_TEST_ROOT: TEST_ROOT, ...extraEnv },
  });
}

/** A fake Unraid root: /etc/unraid-version and the VM Manager's domain.cfg with its folders, all under the root. */
function unraidRoot(opts: { iso?: string; media?: string; domains?: string } = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'vm-unraid-'));
  fs.mkdirSync(path.join(root, 'etc'), { recursive: true });
  fs.writeFileSync(path.join(root, 'etc/unraid-version'), 'version="7.4.1"\n');
  fs.mkdirSync(path.join(root, 'boot/config'), { recursive: true });
  const domains = opts.domains ?? path.join(root, 'mnt/user/domains');
  const media = opts.media ?? path.join(root, 'mnt/user/media');
  const iso = opts.iso ?? path.join(root, 'mnt/user/isos');
  for (const d of [domains, media, iso]) fs.mkdirSync(d, { recursive: true });
  fs.writeFileSync(path.join(root, 'boot/config/domain.cfg'), [
    'SERVICE="enable"',
    `DOMAINDIR="${domains}"`,
    `MEDIADIR="${media}"`,
    `ISODIR="${iso}"`,
    '',
  ].join('\n'));
  return { root, domains, media, iso };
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
const QEMU_IMG_OK = `#!/bin/sh
exit 0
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
  *"snapshot-list --name"*) printf 'snap1\\nsnap2\\n'; exit 0 ;;
  *"snapshot-current --name"*) echo snap2; exit 0 ;;
  *"list --all"*) printf ' Id   Name             State\n----------------------------------\n 1    test-nested-a    running\n -    test-nested-b    shut off\n 2    test-nested-c    paused\n'
    exit 0 ;;
  *domiflist*) printf ' Interface   Type      Source    Model    MAC\n-------------------------------------------------------\n vnet0       network   default   virtio   52:54:00:AA:BB:CC\n'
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

  it('validates, is version 0.13.0 for widget API level 29, and declares its permissions', () => {
    expect(errors).toEqual([]);
    expect(packages).toHaveLength(1);
    const m = packages[0].manifest;
    expect(m.id).toBe('vm');
    expect(m.version).toBe('0.13.4');
    expect(m.requires?.api).toBe(29);
    expect(m.permissions.map(p => [p.id, p.defaultLevel])).toEqual([
      ['vm.view', 'viewer'], ['vm.scan', 'operator'], ['vm.control', 'operator'], ['vm.force', 'admin'], ['vm.snapshot', 'operator'],
      ['vm.install', 'admin'], ['vm.console', 'operator'], ['vm.manage', 'admin'], ['vm.network', 'admin'],
    ]);
    expect(m.permissions.find(p => p.id === 'vm.snapshot')).toMatchObject({
      label: 'Take and restore VM snapshots', group: 'Virtual Machines', risk: 'high', scope: 'server',
    });
    expect(m.permissions.find(p => p.id === 'vm.snapshot')?.description).toContain('discards');
  });

  it('scans with a job that saves the result, including how the VM tools are reached, into the settings', () => {
    const w = packages[0].manifest.widgets[0];
    expect(w.type).toBe('vm');
    expect(Number(w.columns.supports_linux)).toBe(1);
    expect(Number(w.columns.supports_windows)).toBe(1);
    const map = {
      'vm.scanned_at': 'scanned_at', 'vm.backends': 'backends', 'vm.usable': 'usable',
      'vm.usable_count': 'usable_count', 'vm.usable_csv': 'usable_csv', 'vm.creatable': 'creatable', 'vm.access': 'access', 'vm.host': 'host',
      'vm.install': 'install', 'vm.restart_required': 'restart_required', 'vm.install_result': 'install_result',
    };
    for (const id of ['scan', 'rescan']) {
      const a = action(id);
      expect(a, id).toMatchObject({ kind: 'script', job: true, stores: 'config', permission: 'vm.scan' });
      expect(a?.configMap, id).toEqual(map);
    }
    expect(action('scan')?.label).toBe('Scan');
    expect(action('rescan')?.label).toBe('Rescan');
  });

  it('carries the live Hyper-V console fixes in the helper', () => {
    const text = read('lib/hyperv_console.ps1');
    expect(text).toContain('Sort-Object { $_.EnabledState -ne 2 }');
    expect(text).toContain('[Array]::Copy($image, 4, $pixels, 0, $pixels.Length)');
    expect(text).toContain('$list = @((ConvertFrom-Json $events) | ForEach-Object { $_ })');
    expect(text).toContain('@{ KeyCode = [uint32]$code }');
    expect(text).toContain('@{ HorizontalPosition = [int]$x; VerticalPosition = [int]$y }');
    expect(text).toContain('@{ ScrollPositionDelta = [int](-$delta * 120) }');
    expect(text).toContain('@{ ButtonIndex = [uint32]$index }');
    expect(text).not.toContain('TypeText');
  });

  it('declares the Hyper-V snapshot provider with its screenshot and input scripts', () => {
    const consoleAction = action('console');
    expect(consoleAction).toMatchObject({
      kind: 'display',
      display: { script: 'display', screenshot: 'console_screenshot', input: 'console_input' },
    });
    expect(consoleAction?.when).toEqual({
      all: [{ field: 'state', in: ['running', 'paused'] }, { field: 'console_available', equals: true }],
    });
    expect(scriptSpec('console_screenshot')).toMatchObject({ windows: 'scripts/console-screenshot.ps1', timeoutSec: 60 });
    expect(scriptSpec('console_input')).toMatchObject({ windows: 'scripts/console-input.ps1', timeoutSec: 60 });
    expect(Object.keys(scriptSpec('console_input').params).sort()).toEqual([
      'action', 'button', 'double', 'down', 'dy', 'events', 'id', 'keys', 'text', 'vk', 'x', 'y',
    ]);
  });

  it('sends scroll deltas in Windows wheel units (120 per notch)', () => {
    const text = read('lib/hyperv_console.ps1');
    expect(text).toContain('ScrollPositionDelta = [int](-$delta * 120)');
    if (!hasPwsh) return;
    const r = runPwshSnippet(['scripts/lib/hyperv_console.ps1'], `
function Get-VM { param($Id, $ErrorAction) [pscustomobject]@{ State = 'Running' } }
function Get-CimInstance { param($Namespace, $ClassName, $Filter, $ErrorAction) [pscustomobject]@{ Kind = $ClassName } }
function Get-CimAssociatedInstance { param($InputObject, $ResultClassName, $ErrorAction) $null }
function Invoke-CimMethod {
  param($InputObject, $MethodName, $Arguments, $ErrorAction)
  if ($MethodName -eq 'SetScrollPosition') { [Console]::WriteLine("SCROLL=$($Arguments.ScrollPositionDelta)") }
  [pscustomobject]@{ ReturnValue = 0 }
}
HVConsoleInput '${UUID_A}' 'scroll' '' '' 'left' 'false' '3' '' '' '' '' ''
`);
    expect(r.status, r.stderr).toBe(0);
    expect(r.stdout).toContain('SCROLL=-360');
  });

  it('maps firmware mouse failures and restarting keyboard failures to clear messages', () => {
    const text = read('lib/hyperv_console.ps1');
    expect(text).toContain('if ($mouse -and ($code -eq 32768 -or $code -eq 32775))');
    expect(text).toContain('The mouse is not available yet');
    expect(text).toContain('Use the keyboard (e.g. Enter, Tab) for now.');
    expect(text).toContain("throw 'The VM is restarting; try again in a moment.'");
    expect(text).toContain('Start-Sleep -Milliseconds 300');
    expect(text).toContain('Ctrl+Alt+Del sent; the firmware may restart the VM.');
    expect(text).toContain("HVConsoleKeyInvoke $kbd 'PressKey'");
    expect(text).toContain("HVConsoleKeyInvoke $kbd 'ReleaseKey'");
    expect(text).toContain("HVConsoleKeyInvoke $kbd 'TypeCtrlAltDel' @{} $false");
    expect(text).toContain("$retryGeneric -and $message -match 'Generic failure'");
    if (!hasPwsh) return;

    const stubs = `
function Get-VM { param($Id, $ErrorAction) [pscustomobject]@{ State = 'Running' } }
function Get-CimInstance { param($Namespace, $ClassName, $Filter, $ErrorAction) [pscustomobject]@{ Kind = $ClassName } }
`;
    const mouse = runPwshSnippet(['scripts/lib/hyperv_console.ps1'], `${stubs}
function Invoke-CimMethod { param($InputObject, $MethodName, $Arguments, $ErrorAction) [pscustomobject]@{ ReturnValue = 32768 } }
try { HVConsoleInput '${UUID_A}' 'click' '10' '10' 'left' 'false' '0' '' '' '' '' '' }
catch { [Console]::WriteLine("ERR=$($_.Exception.Message)") }
`);
    expect(mouse.status, mouse.stderr).toBe(0);
    expect(mouse.stdout).toContain('ERR=The mouse is not available yet');

    const retry = runPwshSnippet(['scripts/lib/hyperv_console.ps1'], `${stubs}
$global:keyCalls = 0
function Invoke-CimMethod {
  param($InputObject, $MethodName, $Arguments, $ErrorAction)
  if ($MethodName -eq 'PressKey') { $global:keyCalls++; if ($global:keyCalls -lt 3) { return [pscustomobject]@{ ReturnValue = 32775 } } }
  [pscustomobject]@{ ReturnValue = 0 }
}
$done = HVConsoleInput '${UUID_A}' 'vk' '' '' 'left' 'false' '0' '' '' '13' 'true' ''
[Console]::WriteLine("CALLS=$global:keyCalls")
[Console]::WriteLine($done)
`);
    expect(retry.status, retry.stderr).toBe(0);
    expect(retry.stdout).toContain('CALLS=3');
    expect(retry.stdout).toContain('DONE Key event.');

    const exhausted = runPwshSnippet(['scripts/lib/hyperv_console.ps1'], `${stubs}
$global:keyCalls = 0
function Invoke-CimMethod {
  param($InputObject, $MethodName, $Arguments, $ErrorAction)
  if ($MethodName -eq 'PressKey') { $global:keyCalls++; return [pscustomobject]@{ ReturnValue = 32775 } }
  [pscustomobject]@{ ReturnValue = 0 }
}
try { HVConsoleInput '${UUID_A}' 'vk' '' '' 'left' 'false' '0' '' '' '13' 'true' '' }
catch { [Console]::WriteLine("ERR=$($_.Exception.Message)") }
[Console]::WriteLine("CALLS=$global:keyCalls")
`);
    expect(exhausted.status, exhausted.stderr).toBe(0);
    expect(exhausted.stdout).toContain('ERR=The VM is restarting; try again in a moment.');
    expect(exhausted.stdout).toContain('CALLS=4');

    const genericRetry = runPwshSnippet(['scripts/lib/hyperv_console.ps1'], `${stubs}
$global:keyCalls = 0
function Invoke-CimMethod {
  param($InputObject, $MethodName, $Arguments, $ErrorAction)
  if ($MethodName -eq 'PressKey') { $global:keyCalls++; if ($global:keyCalls -lt 3) { throw 'Generic failure' } }
  [pscustomobject]@{ ReturnValue = 0 }
}
$done = HVConsoleInput '${UUID_A}' 'vk' '' '' 'left' 'false' '0' '' '' '13' 'true' ''
[Console]::WriteLine("CALLS=$global:keyCalls")
[Console]::WriteLine($done)
`);
    expect(genericRetry.status, genericRetry.stderr).toBe(0);
    expect(genericRetry.stdout).toContain('CALLS=3');
    expect(genericRetry.stdout).toContain('DONE Key event.');

    const genericExhausted = runPwshSnippet(['scripts/lib/hyperv_console.ps1'], `${stubs}
$global:keyCalls = 0
function Invoke-CimMethod {
  param($InputObject, $MethodName, $Arguments, $ErrorAction)
  if ($MethodName -eq 'PressKey') { $global:keyCalls++; throw 'Generic failure' }
  [pscustomobject]@{ ReturnValue = 0 }
}
try { HVConsoleInput '${UUID_A}' 'vk' '' '' 'left' 'false' '0' '' '' '13' 'true' '' }
catch { [Console]::WriteLine("ERR=$($_.Exception.Message)") }
[Console]::WriteLine("CALLS=$global:keyCalls")
`);
    expect(genericExhausted.status, genericExhausted.stderr).toBe(0);
    expect(genericExhausted.stdout).toContain('ERR=The VM is restarting; try again in a moment.');
    expect(genericExhausted.stdout).toContain('CALLS=4');

    const cad = runPwshSnippet(['scripts/lib/hyperv_console.ps1'], `${stubs}
function Invoke-CimMethod {
  param($InputObject, $MethodName, $Arguments, $ErrorAction)
  if ($MethodName -eq 'TypeCtrlAltDel') { throw 'Generic failure' }
  [pscustomobject]@{ ReturnValue = 0 }
}
[Console]::WriteLine((HVConsoleInput '${UUID_A}' 'ctrl-alt-del' '' '' 'left' 'false' '0' '' '' '' '' ''))
`);
    expect(cad.status, cad.stderr).toBe(0);
    expect(cad.stdout).toContain('DONE Ctrl+Alt+Del sent; the firmware may restart the VM.');
  });

  it('exposes the VM list as a vm.view dataset and a vm__vms MCP tool', () => {
    expect(spec?.datasets?.vms).toMatchObject({ script: 'vms', cacheSec: 30, permission: 'vm.view' });
    expect(scriptSpec('vms').params.backends.description).toContain('scan');
    if (!spec) throw new Error('the vm spec did not validate');
    const manifest = packages[0].manifest;
    const tools = buildWidgetTools([{
      type: 'vm', displayName: 'Virtual Machines', packageId: 'vm', spec,
      permissionLabels: Object.fromEntries(manifest.permissions.map(p => [p.id, p.label])),
      permissionRisks: Object.fromEntries(manifest.permissions.map(p => [p.id, p.risk])),
    }], () => true);
    const tool = tools.find(t => t.name === 'vm__vms');
    expect(tool).toMatchObject({ kind: 'dataset', datasetId: 'vms', permission: 'vm.view' });
    // The default is the harmless empty list the page uses before its config has arrived; a caller still passes backends.
    expect(scriptSpec('vms').params.backends.default).toBe('none');
    expect(tool?.inputSchema.required).toEqual(['server_id']);
  });

  it('carries the backend into editor values so the Hyper-V dynamic memory field resolves', () => {
    const screen = spec?.screens?.settings as { blocks: { type: string; fields?: unknown[] }[] } | undefined;
    const editor = screen?.blocks.find(b => b.type === 'editor');
    const fields = editor?.fields as EditorField[] | undefined;
    expect(fields).toBeTruthy();
    const backend = fields!.find(f => f.name === 'backend');
    expect(backend).toMatchObject({ value: 'context.backend', transient: true });
    expect(backend?.when).toEqual({ field: 'values.backend', equals: '__never__' });
    const dyn = fields!.find(f => f.name === 'dynamic_memory');
    expect(dyn?.when).toEqual({ field: 'values.backend', equals: 'hyperv' });
    const hyperv = editorInitial(fields!, { context: { backend: 'hyperv' } });
    expect(editorFieldVisible(dyn!, hyperv)).toBe(true);
    const libvirt = editorInitial(fields!, { context: { backend: 'libvirt' } });
    expect(editorFieldVisible(dyn!, libvirt)).toBe(false);
  });

  it('keeps the settings description short and the power-off rules in the notice', () => {
    const screen = spec?.screens?.settings as { description?: string; blocks: { type: string; text?: string; fields?: { name: string; help?: string }[] }[] } | undefined;
    expect(screen?.description).toBe('Change CPUs, memory, dynamic memory or network adapters of {context.name}.');
    expect(screen?.description).not.toContain('powered off');
    const notice = screen?.blocks.find(b => b.type === 'notice');
    expect(notice?.text).toContain('CPU, memory and dynamic memory changes need the VM powered off');
    expect(notice?.text).toContain('on libvirt they take effect at the next boot');
    expect(notice?.text).toContain('generation 1 VMs: only connect/disconnect');
    const editor = screen?.blocks.find(b => b.type === 'editor');
    const nicAction = editor?.fields?.find(f => f.name === 'nic_action');
    expect(nicAction?.help).toBe('Network changes can be made while it runs; Hyper-V Gen 1 add/remove needs Off.');
    expect(JSON.stringify(screen)).not.toContain('CPU and memory changes take effect at the next boot');
    expect(JSON.stringify(screen)).not.toContain('CPU and memory changes need the VM powered off');
  });

  it('exposes the hardware settings action, screen and vm__settings MCP tool under vm.manage', () => {
    const a = action('settings');
    expect(a).toMatchObject({
      kind: 'script', permission: 'vm.manage', after: 'refresh', target: { kind: 'vm', param: 'id' },
      variants: [{ script: 'settings' }],
    });
    expect(a?.confirm?.title).toBe('Change the hardware of {name}?');
    expect(a?.confirm?.text).toContain('On Hyper-V');
    expect(a?.confirm?.text).toContain('on libvirt they take effect at the next boot');
    expect(a?.confirm?.text).toContain('generation 1 VMs: only connect/disconnect');
    expect(a?.params?.cpus).toMatchObject({ type: 'text', default: '', linePattern: '^[0-9]{1,3}$' });
    expect(a?.params?.memory_mb).toMatchObject({ type: 'text', default: '', linePattern: '^[0-9]{1,7}$' });
    expect(a?.params?.nic_action).toMatchObject({ type: 'text', default: '', linePattern: '^(add|connect|disconnect|remove)$' });
    expect(a?.params?.nic).toMatchObject({ type: 'text', default: '' });
    const open = action('settings_open');
    expect(open).toMatchObject({ kind: 'screen', screen: 'settings', permission: 'vm.manage' });
    expect(open?.when).toEqual({ field: 'backend', in: ['libvirt', 'hyperv'] });
    expect(JSON.stringify(spec?.view)).toContain('"settings_open"');
    const screen = spec?.screens?.settings as { blocks: unknown[] } | undefined;
    expect(screen).toBeTruthy();
    expect(JSON.stringify(screen)).toContain('datasets.inventory.networks');
    expect(JSON.stringify(screen)).toContain('context.nics');
    if (!spec) throw new Error('the vm spec did not validate');
    const manifest = packages[0].manifest;
    const tools = buildWidgetTools([{
      type: 'vm', displayName: 'Virtual Machines', packageId: 'vm', spec,
      permissionLabels: Object.fromEntries(manifest.permissions.map(p => [p.id, p.label])),
      permissionRisks: Object.fromEntries(manifest.permissions.map(p => [p.id, p.risk])),
    }], () => true);
    const tool = tools.find(t => t.name === 'vm__settings');
    expect(tool).toMatchObject({ kind: 'action', actionId: 'settings', permission: 'vm.manage', requiresConfirm: true });
    expect(tool?.description).toContain('powered off');
    expect(tool?.description).toContain('{name}');
  });

  it('adds snapshots under vm.snapshot, a per-VM screen and the Manage page', () => {
    expect(spec?.datasets?.snapshots).toMatchObject({ script: 'snapshots', cacheSec: 0, permission: 'vm.view' });
    const ids = ['snapshot_create', 'snapshot_revert', 'snapshot_delete', 'snapshot_rename', 'checkpoint_settings'];
    for (const id of ids) {
      expect(action(id), id).toMatchObject({ kind: 'script', permission: 'vm.snapshot', target: { kind: 'vm', param: 'id' } });
    }
    expect(action('snapshot_revert')?.confirm).toMatchObject({ title: 'Revert {vm_name} to {name}?', destructive: true });
    expect(action('snapshot_revert')?.when).toEqual({ all: [
      { field: 'backend', in: ['libvirt', 'hyperv'] },
      { field: 'revertible', equals: true },
    ] });
    expect(action('snapshot_delete')?.confirm?.destructive).toBe(true);
    expect(action('snapshot_delete_tree')?.confirm?.destructive).toBe(true);
    expect((action('snapshot_delete_tree')?.variants as Array<{ args?: Record<string, string> }>)[0].args)
      .toEqual({ children: 'literal:true' });
    expect(action('checkpoint_settings')?.when).toBeUndefined();
    expect(JSON.stringify(spec?.view)).toContain('"snapshots_open"');

    const screen = spec?.screens?.snapshots as {
      load?: Record<string, { args?: Record<string, string> }>;
      blocks?: Array<{ type: string; when?: unknown; defaultOpen?: boolean; title?: string; tabs?: unknown[]; fields?: Array<{ name: string; value?: string; transient?: boolean; when?: unknown }>; blocks?: unknown[] }>;
    } | undefined;
    expect(screen?.load?.snapshots?.args).toEqual({
      backend: 'context.backend', id: 'context.id', access: 'config.vm.access',
    });
    const flatten = (blocks: unknown[] | undefined): Array<Record<string, unknown>> => (blocks ?? []).flatMap(b => {
      const x = b as Record<string, unknown>;
      return [x, ...flatten(x.blocks as unknown[] | undefined)];
    });
    const all = flatten(screen?.blocks);
    const checkpoint = all.find(b => b.type === 'editor' && (b.fields as Array<{ name: string }> | undefined)?.some(f => f.name === 'checkpoint_type'));
    expect(checkpoint?.when).toEqual({ field: 'context.backend', equals: 'hyperv' });
    const backendField = (checkpoint?.fields as Array<{ name: string; value?: string; transient?: boolean; when?: unknown }> | undefined)?.find(f => f.name === 'backend');
    expect(backendField).toMatchObject({ value: 'context.backend', transient: true });
    expect(backendField?.when).toEqual({ field: 'values.backend', equals: '__never__' });
    // The list comes first, the create form is compact (no tab counter), and checkpoint settings are a collapsed section.
    expect(screen?.blocks?.map(b => b.type)).toEqual(['notice', 'jobProgress', 'view', 'editor', 'section']);
    expect(screen?.blocks?.filter(b => b.type === 'editor').every(b => b.tabs === undefined)).toBe(true);
    const section = screen?.blocks?.find(b => b.type === 'section');
    expect(section).toMatchObject({ title: 'Checkpoint settings', defaultOpen: false, when: { field: 'context.backend', equals: 'hyperv' } });
    expect(JSON.stringify(screen)).toContain('auto_checkpoints_text');
    const list = screen?.blocks?.find(b => b.type === 'view') as { view?: { rowActions?: string[] } } | undefined;
    expect(list?.view?.rowActions).toEqual(['snapshot_revert', 'snapshot_rename_open', 'snapshot_delete', 'snapshot_delete_tree']);

    const manage = spec?.screens?.manage as { kind?: string; load?: Record<string, { args?: Record<string, string> }>; blocks?: Array<{ type: string; tabs?: Array<{ id: string }> }> } | undefined;
    expect(manage?.kind).toBe('page');
    expect(manage?.blocks?.find(b => b.type === 'tabs')?.tabs?.map(t => t.id))
      .toEqual(['overview', 'vms', 'snapshots', 'images', 'networks', 'backend']);
    expect(manage?.load?.vms?.args).toEqual((spec?.data as { args?: Record<string, string> } | undefined)?.args);
    expect(spec?.menu).toContainEqual(expect.objectContaining({ id: 'manage', label: 'Manage', screen: 'manage' }));

    if (!spec) throw new Error('the vm spec did not validate');
    const manifest = packages[0].manifest;
    const tools = buildWidgetTools([{
      type: 'vm', displayName: 'Virtual Machines', packageId: 'vm', spec,
      permissionLabels: Object.fromEntries(manifest.permissions.map(p => [p.id, p.label])),
      permissionRisks: Object.fromEntries(manifest.permissions.map(p => [p.id, p.risk])),
    }], () => true);
    expect(tools.find(t => t.name === 'vm__snapshots')).toMatchObject({
      kind: 'dataset', datasetId: 'snapshots', permission: 'vm.view',
    });
    for (const id of ids) {
      expect(tools.find(t => t.name === `vm__${id}`), id).toMatchObject({ kind: 'action', actionId: id, permission: 'vm.snapshot' });
    }
  });

  it('shows the Manage page overview, VM units, live backend count and full host networks', () => {
    if (!spec) throw new Error('the vm spec did not validate');
    const manage = spec.screens?.manage as {
      load?: Record<string, { args?: Record<string, string> }>;
      blocks?: Array<{ type: string; tabs?: Array<{ id: string; count?: string; blocks: Array<Record<string, unknown>> }> }>;
    } | undefined;
    const tabs = manage?.blocks?.find(b => b.type === 'tabs')?.tabs ?? [];
    const tab = (id: string) => tabs.find(t => t.id === id)!;

    const overview = tab('overview').blocks;
    const buttons = overview.find(b => b.type === 'buttons' && (b.actions as string[] | undefined)?.includes('new_iso')) as { actions?: string[]; when?: unknown } | undefined;
    expect(buttons?.when).toBeUndefined();
    expect(buttons?.actions).toEqual(expect.arrayContaining(['new_iso', 'new_cloud', 'download_iso_open', 'fetch_image_open']));
    expect(overview.some(b => b.type === 'buttons' && (b.actions as string[] | undefined)?.includes('scan'))).toBe(true);
    expect(overview.some(b => b.type === 'buttons' && (b.actions as string[] | undefined)?.includes('rescan'))).toBe(true);
    const olderScan = overview.find(b => b.type === 'notice' && typeof b.text === 'string' && b.text.includes('older package')) as { when?: unknown } | undefined;
    expect(olderScan?.when).toEqual({ all: [
      { field: 'config.vm.scanned_at', exists: true },
      { field: 'config.vm.creatable', exists: false },
    ] });
    const hostKv = overview.find(b => b.type === 'kv') as { items?: Array<{ label: string; value: string }> } | undefined;
    expect(hostKv?.items?.find(i => i.label === 'OS')?.value).toBe('{config.vm.host.os}');
    expect(hostKv?.items?.some(i => i.value === '{config.vm.host}')).toBe(false);

    const vms = tab('vms').blocks.find(b => b.type === 'view' && b.path === 'datasets.vms.vms') as {
      view: { columns: Array<{ title: string; value: string }>; rowActions?: string[] };
    } | undefined;
    expect(vms?.view.columns.find(c => c.title === 'Memory')?.value).toBe('{memory_text}');
    expect(vms?.view.columns.find(c => c.title === 'Disk')?.value).toBe('{disk_text}');
    const actions = vms?.view.rowActions ?? [];
    expect(actions).toEqual(expect.arrayContaining(['console', 'settings_open', 'snapshots_open', 'delete']));
    expect(actions.indexOf('snapshots_open')).toBe(actions.indexOf('settings_open') + 1);

    const backend = tab('backend').blocks.find(b => b.type === 'view' && b.path === 'config.vm.backends') as {
      view: { join?: unknown; columns: Array<{ title: string; value: string }> };
    } | undefined;
    expect(backend?.view.join).toEqual({ path: 'datasets.vms.backends', on: { id: 'id' }, as: 'live' });
    expect(backend?.view.columns.find(c => c.title === 'VMs')?.value).toBe('{live.vm_count}');
    const backendKv = tab('backend').blocks.find(b => b.type === 'kv') as { items?: Array<{ value: string }> } | undefined;
    expect(backendKv?.items?.some(i => i.value === '{config.vm.host.os}')).toBe(true);

    const networks = tab('networks');
    const pending = networks.blocks.find(b => b.type === 'notice' && b.action === 'net_confirm');
    expect(pending).toMatchObject({ action: 'net_confirm', actionLabel: 'Keep the change' });
    const networkTabs = networks.blocks.find(b => b.type === 'tabs') as { tabs?: Array<{ id: string }> } | undefined;
    expect(networkTabs?.tabs?.map(t => t.id)).toEqual(['networks', 'bridges', 'vlans']);
    const text = JSON.stringify(networks);
    for (const id of ['net_create_open', 'bridge_create_open', 'vlan_create_open', 'switch_create_open', 'nat_create_open', 'net_confirm']) {
      expect(text, id).toContain(id);
    }
    expect(manage?.load?.networks?.args).toEqual({ access: 'config.vm.access' });
  });

  it('includes the shared helpers and one fragment per supported backend, each a file of the package', () => {
    const files = Object.keys(packages[0].files);
    for (const id of ['vms', 'control']) {
      expect(includesFor(id, 'linux'), id).toEqual(['scripts/lib/common.sh', 'scripts/lib/libvirt.sh']);
      expect(includesFor(id, 'windows'), id).toEqual(['scripts/lib/hyperv.ps1']);
    }
    expect(includesFor('detect', 'linux')).toEqual(['scripts/lib/common.sh', 'scripts/lib/libvirt.sh', 'scripts/lib/apt_install.sh', 'scripts/lib/scan.sh']);
    expect(includesFor('settings', 'linux')).toEqual(['scripts/lib/common.sh', 'scripts/lib/libvirt.sh', 'scripts/lib/libvirt_manage.sh']);
    expect(includesFor('settings', 'windows')).toEqual(['scripts/lib/hyperv.ps1']);
    expect(includesFor('detect', 'windows')).toEqual(['scripts/lib/hyperv_detect.ps1', 'scripts/lib/scan.ps1']);
    expect(includesFor('install', 'linux')).toEqual(['scripts/lib/common.sh', 'scripts/lib/libvirt.sh', 'scripts/lib/apt_install.sh', 'scripts/lib/scan.sh']);
    expect(includesFor('install', 'windows')).toEqual(['scripts/lib/hyperv_detect.ps1', 'scripts/lib/scan.ps1']);
    for (const id of ['vms', 'detect', 'install']) {
      for (const file of includesFor(id, 'linux').concat(includesFor(id, 'windows'))) {
        expect(files, file).toContain(file);
      }
    }
    for (const id of ['display', 'console_screenshot', 'console_input']) {
      expect(includesFor(id, 'windows'), id).toEqual(['scripts/lib/hyperv_console.ps1']);
    }
    for (const file of [
      ...includesFor('vms', 'linux'), ...includesFor('vms', 'windows'),
      ...includesFor('display', 'windows'),
    ]) {
      expect(files, file).toContain(file);
    }
    // The backends of a later phase have no fragment, so nothing can list or control them.
    for (const file of ['scripts/lib/proxmox.sh', 'scripts/lib/incus.sh', 'scripts/lib/vbox.sh', 'scripts/lib/vbox.ps1']) {
      expect(files, file).not.toContain(file);
      expect(fs.existsSync(path.join(vmDir, file)), file).toBe(false);
    }
  });

  it('lists the VMs of the usable backends only, and nothing when the scan found nothing', () => {
    const data = spec?.data as Extract<WidgetSpec['data'], { source: 'command' }> | undefined;
    expect(data?.script).toBe('vms');
    expect(data?.permission).toBe('vm.view');
    expect(data?.when).toEqual({ field: 'config.vm.usable_count', gt: 0 });
    expect(data?.args).toEqual({ backends: 'config.vm.usable_csv', access: 'config.vm.access' });
    const w = packages[0].manifest.widgets[0];
    // Nothing to configure: libvirt and Hyper-V VMs are all listed, and the other backends are only detected.
    expect(JSON.parse(String(w.columns.config_schema))).toEqual([]);
  });

  it('lets a create-cloud caller choose access instead of overriding it with the scan value', () => {
    const a = action('create_cloud')!;
    const variant = (a.variants as { script: string; args?: Record<string, string> }[])[0];
    expect(variant.script).toBe('create_cloud');
    expect(variant.args).toEqual({ password_hash: 'param.password' });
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

  it('acts on one VM by its UUID, with the backend from a fixed list of the supported backends', () => {
    const BACKENDS = ['libvirt', 'hyperv'];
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
      expect(pattern.test(UUID_A.toUpperCase()), id).toBe(true);
      // A Proxmox VMID or an Incus name belonged to the backends of a later phase: they are not accepted.
      expect(pattern.test('100'), id).toBe(false);
      expect(pattern.test('test-ivm-a'), id).toBe(false);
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
    expect(new RegExp(idParam.pattern).test(UUID_A)).toBe(true);
    expect(new RegExp(idParam.pattern).test('999999999')).toBe(false);
    expect(idParam.maxLength).toBe(36);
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
    expect(list!.view.row.actions).toEqual(['start', 'resume', 'shutdown', 'reboot', 'suspend', 'reset', 'destroy', 'console', 'enable_console', 'settings_open', 'snapshots_open', 'delete']);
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

  it('keeps a full keyseq chunk under the Windows command limit', () => {
    const jobId = '00000000-0000-4000-8000-000000000000';
    const chunks = chunkVkEvents(textToVkEvents('A'.repeat(100)));
    expect(chunks.length).toBeGreaterThan(1);
    for (const chunk of chunks) {
      const events = JSON.stringify(chunk);
      expect(events.length).toBeLessThanOrEqual(MAX_KEYSEQ_JSON_CHARS);
      const inv = buildScriptInvocation('windows', composed('console-input.ps1'), {
        id: UUID_A, action: 'keyseq', events,
      }, { jobId });
      // The script travels on stdin; the command line cmd.exe sees is the fixed launcher.
      const run = execScript(inv.command);
      expect(run.command.length).toBeLessThan(1000);
      expect(run.stdin).toContain(events);
    }
  });

  it('sends every PowerShell script on stdin behind a short fixed command line', () => {
    const jobId = '00000000-0000-4000-8000-000000000000';
    const scripts = fs.readdirSync(path.join(vmDir, 'scripts')).filter(f => f.endsWith('.ps1'));
    expect(scripts.length).toBeGreaterThanOrEqual(3);
    for (const file of scripts) {
      const id = file.replace(/\.(sh|ps1)$/, '').replace(/-/g, '_');
      const params: Record<string, string> = {};
      for (const [name, raw] of Object.entries(scriptSpec(id).params ?? {})) {
        const p = raw as { type?: string; maxLength?: number; default?: string };
        params[name] = p.default !== undefined ? String(p.default) : 'x'.repeat(p.maxLength ?? 1);
      }
      // This is exactly what core builds for a job: Windows env vars, the job pid line, then the composed script.
      const inv = buildScriptInvocation('windows', composed(file), params, { jobId });
      const run = execScript(inv.command);
      expect(run.command.length, `${file}: the cmd.exe command line stays the fixed launcher`).toBeLessThan(1000);
      expect(run.stdin.endsWith(inv.command), `${file}: the whole script is on stdin`).toBe(true);
    }
  });
});


describe('vm create and delete (libvirt)', () => {
  const imageDir = path.join(TEST_ROOT, 'var/lib/libvirt/images');
  const log = (name: string) => path.join(TEST_ROOT, name);
  const readLog = (name: string) => { try { return fs.readFileSync(log(name), 'utf8'); } catch { return ''; } };
  const clear = () => { for (const f of ['virsh.log', 'virt-install.args', 'qemu-img.args']) fs.rmSync(log(f), { force: true }); };
  const virshStub = (state: string, name = 'lab') => `#!/bin/sh
echo "$*" >> "$BOSUN_TEST_ROOT/virsh.log"
case "$*" in
  *net-list*) echo default; exit 0 ;;
  *pool-list*) echo default; exit 0 ;;
  *pool-dumpxml*) echo "<pool><path>$BOSUN_TEST_ROOT/var/lib/libvirt/images</path></pool>"; exit 0 ;;
  *"list --all"*) echo " Id Name"; exit 0 ;;
  *dominfo*) exit 1 ;;
  *domname*) echo "${name}"; exit 0 ;;
  *domstate*) echo "${state}"; exit 0 ;;
  *dumpxml*) cat "$BOSUN_TEST_ROOT/dumpxml.xml"; exit 0 ;;
  *define*) exit 0 ;;
  *start*) exit 0 ;;
  *destroy*) exit 0 ;;
  *undefine*) exit 0 ;;
esac
exit 0
`;
  const virtInstallStub = `#!/bin/sh
printf '%s\n' "$*" > "$BOSUN_TEST_ROOT/virt-install.args"
for a in "$@"; do case "$a" in user-data=*) cp "\${a#user-data=}" "$BOSUN_TEST_ROOT/user-data.yaml" ;; esac; done
printf '<domain><name>lab</name></domain>\n'
exit 0
`;
  const qemuImgStub = `#!/bin/sh
printf '%s\n' "$*" >> "$BOSUN_TEST_ROOT/qemu-img.args"
exit 0
`;
  const swtpmStub = '#!/bin/sh\nexit 0\n';
  const poolVirshStub = (poolPath = path.join(imageDir, 'lab')) => `#!/bin/sh
echo "$*" >> "$BOSUN_TEST_ROOT/virsh.log"
case "$*" in
  *"pool-list"*) printf 'default   \\nlab         \\n'; exit 0 ;;
  *"pool-dumpxml default"*) echo "<pool><path>$BOSUN_TEST_ROOT/var/lib/libvirt/images</path></pool>"; exit 0 ;;
  *"pool-dumpxml lab"*) echo "<pool><path>${poolPath}</path></pool>"; exit 0 ;;
  *"pool-destroy lab"*) exit 0 ;;
  *"pool-undefine lab"*) exit 0 ;;
  *"list --all"*) exit 0 ;;
  *dominfo*) exit 1 ;;
  *domname*) echo lab; exit 0 ;;
  *domstate*) echo "shut off"; exit 0 ;;
  *dumpxml*) cat "$BOSUN_TEST_ROOT/dumpxml.xml"; exit 0 ;;
  *undefine*) exit 0 ;;
esac
exit 0
`;

  const imagePoolsVirshStub = (defaultPath = '') => {
    const defaultName = defaultPath ? 'default   \\n' : '';
    const defaultCase = defaultPath
      ? `*"pool-dumpxml default"*) echo "<pool><path>${defaultPath}</path></pool>"; exit 0 ;;`
      : `*"pool-dumpxml default"*) exit 1 ;;`;
    return `#!/bin/sh
echo "$*" >> "$BOSUN_TEST_ROOT/virsh.log"
case "$*" in
  *"pool-list"*) printf 'boot   \\nimages   \\n${defaultName}'; exit 0 ;;
  ${defaultCase}
  *"pool-dumpxml boot"*) echo "<pool><path>$BOSUN_TEST_ROOT/var/lib/libvirt/boot</path></pool>"; exit 0 ;;
  *"pool-dumpxml images"*) echo "<pool><path>$BOSUN_TEST_ROOT/var/lib/libvirt/images</path></pool>"; exit 0 ;;
  *"net-list"*) echo default; exit 0 ;;
  *"list --all"*) exit 0 ;;
  *dominfo*) exit 1 ;;
  *domname*) echo lab; exit 0 ;;
  *domstate*) echo "shut off"; exit 0 ;;
  *dumpxml*) cat "$BOSUN_TEST_ROOT/dumpxml.xml"; exit 0 ;;
  *define*) exit 0 ;;
  *start*) exit 0 ;;
  *undefine*) exit 0 ;;
esac
exit 0
`;
  };

  it('creates a Windows 11 libvirt VM with UEFI secure boot, a TPM, VNC, a tablet and a video device', () => {
    clear();
    const iso = path.join(TEST_ROOT, 'win11.iso');
    fs.writeFileSync(iso, 'iso');
    const r = runScript('create-iso.sh', {
      name: 'lab', vcpus: '2', memory: '4096', disk: '128', iso, ostype: 'win11', network: 'none', start: 'true', boot_key: 'auto', access: 'direct',
    }, { virsh: virshStub('shut off'), 'virt-install': virtInstallStub, 'qemu-img': qemuImgStub, swtpm: swtpmStub });
    expect(r.status, r.stderr).toBe(0);
    expect(r.stdout).toContain('DONE');
    const args = readLog('virt-install.args');
    expect(args).toContain('--connect qemu:///system');
    expect(args).toContain('--cdrom ' + iso);
    expect(args).toContain('--boot uefi,cdrom,hd,firmware.feature0.name=secure-boot,firmware.feature0.enabled=yes');
    expect(args).toContain('--tpm backend.type=emulator,model=tpm-crb');
    expect(args).toContain('vnc,listen=127.0.0.1');
    expect(args).toContain('--input tablet,bus=usb');
    expect(args).toContain('--video vga');
    expect(args).toContain('--network none');
    expect(args).toContain('--print-xml 1');
    expect(readLog('virsh.log')).toContain('define');
    expect(readLog('virsh.log')).toContain('start lab');
  });

  it('leaves a VM shut off when start is false, and gives Linux no TPM', () => {
    clear();
    const iso = path.join(TEST_ROOT, 'linux.iso');
    fs.writeFileSync(iso, 'iso');
    const r = runScript('create-iso.sh', {
      name: 'lab', vcpus: '1', memory: '1024', disk: '10', iso, ostype: 'linux', network: 'none', start: 'false', boot_key: 'auto', access: 'direct',
    }, { virsh: virshStub('shut off'), 'virt-install': virtInstallStub, 'qemu-img': qemuImgStub });
    expect(r.status, r.stderr).toBe(0);
    const args = readLog('virt-install.args');
    expect(args).not.toContain('--tpm');
    expect(args).toContain('--video virtio');
    expect(readLog('virsh.log')).toContain('define');
    expect(readLog('virsh.log')).not.toContain('start lab');
  });

  it('refuses Windows 11 without swtpm and says how to install it', () => {
    clear();
    const iso = path.join(TEST_ROOT, 'win11b.iso');
    fs.writeFileSync(iso, 'iso');
    const r = runScript('create-iso.sh', {
      name: 'lab', vcpus: '2', memory: '4096', disk: '128', iso, ostype: 'win11', network: 'none', start: 'true', boot_key: 'auto', access: 'direct',
    }, { virsh: virshStub('shut off'), 'virt-install': virtInstallStub, 'qemu-img': qemuImgStub });
    expect(r.status).not.toBe(0);
    expect(r.stdout).toContain('swtpm');
    expect(readLog('virt-install.args')).toBe('');
  });

  it('reports virsh\'s reason when start fails after define and keeps the VM', () => {
    clear();
    const iso = path.join(TEST_ROOT, 'start-fail.iso');
    fs.writeFileSync(iso, 'iso');
    const virsh = `#!/bin/sh
echo "$*" >> "$BOSUN_TEST_ROOT/virsh.log"
case "$*" in
  *"pool-list"*) echo default; exit 0 ;;
  *"pool-dumpxml"*) echo "<pool><path>$BOSUN_TEST_ROOT/var/lib/libvirt/images</path></pool>"; exit 0 ;;
  *"list --all"*) exit 0 ;;
  *dominfo*) exit 1 ;;
  *define*) exit 0 ;;
  *start*) echo "error: Failed to start domain 'startfail'" >&2; echo "error: Network not found: no network with matching name 'nosuchnet'" >&2; exit 1 ;;
esac
exit 0
`;
    const r = runScript('create-iso.sh', {
      name: 'startfail', vcpus: '2', memory: '2048', disk: '10', iso, ostype: 'linux', network: 'none', start: 'true', access: 'direct',
    }, { virsh, 'virt-install': virtInstallStub, 'qemu-img': qemuImgStub });
    expect(r.status).not.toBe(0);
    expect(r.stdout).toContain("the VM was defined but it could not start: Network not found: no network with matching name 'nosuchnet'");
    expect(r.stdout).not.toContain('Failed to start domain');
    const calls = readLog('virsh.log');
    expect(calls).toContain('define');
    expect(calls).toContain('start startfail');
    expect(calls).not.toContain('undefine');
    fs.rmSync(path.join(imageDir, 'startfail'), { recursive: true, force: true });
  });

  it('uses the first virt-install ERROR line instead of the generic last hint', () => {
    clear();
    const base = path.join(imageDir, 'bosun-cloud', 'ubuntu-24.04.qcow2');
    fs.mkdirSync(path.dirname(base), { recursive: true });
    fs.writeFileSync(base, 'base');
    const fail = `#!/bin/sh
cat >&2 <<'ERR'
ERROR    Network not found: no network with matching name 'nosuchnet'
Domain installation does not appear to have been successful.
If it was, you can restart your domain by running:
  virsh --connect qemu:///system start test
otherwise, please restart your installation.
ERR
exit 1
`;
    const r = runScript('create-cloud.sh', {
      name: 'lab', vcpus: '2', memory: '2048', disk: '20', image: 'ubuntu-24.04', username: 'ubuntu',
      ssh_key: 'ssh-ed25519 AAAA test', password_hash: '', network: 'none', access: 'direct',
    }, { virsh: virshStub('shut off'), 'virt-install': fail, 'qemu-img': qemuImgStub });
    expect(r.status).not.toBe(0);
    expect(r.stdout).toContain("Network not found: no network with matching name 'nosuchnet'");
    expect(r.stdout).not.toContain('otherwise, please restart');
  });

  it('creates a cloud VM from an overlay and passes only the password hash in cloud-init', () => {
    clear();
    const base = path.join(imageDir, 'bosun-cloud', 'ubuntu-24.04.qcow2');
    fs.mkdirSync(path.dirname(base), { recursive: true });
    fs.writeFileSync(base, 'base');
    const hash = '$6$abcdefghijklmnop$0123456789012345678901234567890123456789012345678901234567890123456789012345678901234567890123456';
    const r = runScript('create-cloud.sh', {
      name: 'web', vcpus: '2', memory: '2048', disk: '20', image: 'ubuntu-24.04', username: 'ubuntu',
      ssh_key: 'ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAA test', password_hash: hash, network: 'none', access: 'direct',
    }, { virsh: virshStub('shut off'), 'virt-install': virtInstallStub, 'qemu-img': qemuImgStub });
    expect(r.status, r.stderr).toBe(0);
    const args = readLog('virt-install.args');
    expect(args).toContain('--connect qemu:///system');
    expect(args).toContain('--import');
    expect(args).toContain('--graphics none');
    expect(args).toContain('--cloud-init user-data=');
    expect(args).toContain('--network none');
    expect(readLog('qemu-img.args')).toContain('-b ' + base);
    expect(readLog('qemu-img.args')).toContain('-F qcow2');
    const userData = readLog('user-data.yaml');
    expect(fs.statSync(log('user-data.yaml')).mode & 0o777).toBe(0o600);
    expect(userData).toContain('passwd: "' + hash + '"');
    expect(userData).toContain('ssh_authorized_keys');
    expect(userData).toContain('qemu-guest-agent');
    expect(userData).not.toContain('password:');
  });

  it('removes the auto-created pool when cloud create fails', () => {
    clear();
    const base = path.join(imageDir, 'bosun-cloud', 'ubuntu-24.04.qcow2');
    fs.mkdirSync(path.dirname(base), { recursive: true });
    fs.writeFileSync(base, 'base');
    const fail = `#!/bin/sh
echo 'virt-install: cannot start storage pool: Permission denied' >&2
exit 1
`;
    const r = runScript('create-cloud.sh', {
      name: 'lab', vcpus: '2', memory: '2048', disk: '20', image: 'ubuntu-24.04', username: 'ubuntu',
      ssh_key: 'ssh-ed25519 AAAA test', password_hash: '', network: 'none', access: 'direct',
    }, { virsh: poolVirshStub(path.join(imageDir, 'lab')), 'virt-install': fail, 'qemu-img': qemuImgStub });
    expect(r.status).not.toBe(0);
    const calls = readLog('virsh.log');
    expect(calls).toMatch(/pool-undefine lab\n/);
    expect(calls).not.toContain('pool-undefine default');
  });

  it('refuses a relative ISO, a bad name and a missing cloud image before touching the host', () => {
    clear();
    const bad = runScript('create-iso.sh', {
      name: 'bad name', vcpus: '2', memory: '4096', disk: '10', iso: '/tmp/x.iso', ostype: 'linux', network: 'none', start: 'true', boot_key: 'auto', access: 'direct',
    }, { virsh: virshStub('shut off'), 'virt-install': virtInstallStub, 'qemu-img': qemuImgStub });
    expect(bad.status).not.toBe(0);
    const missing = runScript('create-cloud.sh', {
      name: 'web', vcpus: '2', memory: '2048', disk: '20', image: 'debian-12', username: 'debian',
      ssh_key: 'ssh-ed25519 AAAA test', password_hash: '', network: 'none', access: 'direct',
    }, { virsh: virshStub('shut off'), 'virt-install': virtInstallStub, 'qemu-img': qemuImgStub });
    expect(missing.status).not.toBe(0);
    expect(missing.stdout).toContain('not cached');
    expect(readLog('virt-install.args')).toBe('');
  });

  it('deletes a shut-off VM after the typed name matches, keeping disks unless asked', () => {
    clear();
    const dir = path.join(imageDir, 'lab');
    fs.mkdirSync(dir, { recursive: true });
    const disk = path.join(dir, 'lab.qcow2');
    fs.writeFileSync(disk, 'disk');
    fs.writeFileSync(log('dumpxml.xml'), `<domain><devices><disk type='file' device='disk'><source file='${disk}'/></disk></devices></domain>`);
    const r = runScript('delete-vm.sh', {
      id: '11111111-1111-4111-8111-111111111111', typed_name: 'lab', force: 'false', delete_disks: 'false', access: 'direct',
    }, { virsh: virshStub('shut off') });
    expect(r.status, r.stderr).toBe(0);
    expect(r.stdout).toContain('disks were kept');
    expect(fs.existsSync(disk)).toBe(true);
    expect(readLog('virsh.log')).toContain('undefine');
  });

  it('refuses a running VM without force off, and a typed name that does not match', () => {
    clear();
    const dir = path.join(imageDir, 'lab');
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, 'lab.qcow2'), 'disk');
    const run = runScript('delete-vm.sh', {
      id: '11111111-1111-4111-8111-111111111111', typed_name: 'lab', force: 'false', delete_disks: 'false', access: 'direct',
    }, { virsh: virshStub('running') });
    expect(run.status).not.toBe(0);
    expect(run.stdout).toContain('Force off');
    expect(readLog('virsh.log')).not.toContain('undefine');
    clear();
    const wrong = runScript('delete-vm.sh', {
      id: '11111111-1111-4111-8111-111111111111', typed_name: 'other', force: 'true', delete_disks: 'false', access: 'direct',
    }, { virsh: virshStub('running') });
    expect(wrong.status).not.toBe(0);
    expect(wrong.stdout).toContain('does not match');
    expect(readLog('virsh.log')).not.toContain('undefine');
  });

  it('forces a running VM off, removes disks inside its folder and keeps one outside it', () => {
    clear();
    const dir = path.join(imageDir, 'lab');
    fs.mkdirSync(dir, { recursive: true });
    const inside = path.join(dir, 'lab.qcow2');
    const outside = path.join(TEST_ROOT, 'other.qcow2');
    fs.writeFileSync(inside, 'disk');
    fs.writeFileSync(outside, 'disk');
    fs.writeFileSync(log('dumpxml.xml'), `<domain><devices><disk type='file' device='disk'><source file='${inside}'/></disk><disk type='file' device='disk'><source file='${outside}'/></disk></devices></domain>`);
    const r = runScript('delete-vm.sh', {
      id: '11111111-1111-4111-8111-111111111111', typed_name: 'lab', force: 'true', delete_disks: 'true', access: 'direct',
    }, { virsh: virshStub('running') });
    expect(r.status, r.stderr).toBe(0);
    expect(fs.existsSync(inside)).toBe(false);
    expect(fs.existsSync(outside)).toBe(true);
    expect(r.stdout).toContain(outside);
    expect(r.stdout).toContain('outside the VM folder');
    expect(readLog('virsh.log')).toContain('destroy');
    expect(readLog('virsh.log')).toContain('undefine');
  });

  it('also removes a cdrom overlay a revert left outside the VM folder, but never the base ISO', () => {
    clear();
    const dir = path.join(imageDir, 'lab');
    fs.mkdirSync(dir, { recursive: true });
    const inside = path.join(dir, 'vdisk1.qcow2');
    const isoDir = path.join(TEST_ROOT, 'isos');
    fs.mkdirSync(isoDir, { recursive: true });
    const iso = path.join(isoDir, 'alpine-virt.iso');
    const stray = path.join(isoDir, 'alpine-virt.1797488103');
    fs.writeFileSync(inside, 'disk');
    fs.writeFileSync(iso, 'iso');
    fs.writeFileSync(stray, iso);
    fs.writeFileSync(log('dumpxml.xml'), `<domain><devices><disk type='file' device='disk'><source file='${inside}'/></disk><disk type='file' device='cdrom'><driver name='qemu' type='qcow2'/><source file='${stray}'/><target dev='sda' bus='sata'/></disk><disk type='file' device='cdrom'><source file='${iso}'/></disk></devices></domain>`);
    // qemu-img: the stray is a qcow2 overlay backed by the ISO; the ISO is raw.
    const qemu = `#!/bin/sh
file=''
for a in "$@"; do case "$a" in -U|--backing-chain|-*) ;; *) file=$a ;; esac; done
[ -n "$file" ] || exit 1
if [ "$file" = "${iso}" ]; then printf 'image: %s\\nfile format: raw\\n' "$file"; exit 0; fi
printf 'image: %s\\nfile format: qcow2\\nbacking file: %s\\n' "$file" "${iso}"
exit 0
`;
    const r = runScript('delete-vm.sh', {
      id: '11111111-1111-4111-8111-111111111111', typed_name: 'lab', force: 'false', delete_disks: 'true', access: 'direct',
    }, { virsh: virshStub('shut off'), 'qemu-img': qemu });
    expect(r.status, r.stderr).toBe(0);
    expect(fs.existsSync(stray)).toBe(false);
    expect(fs.existsSync(iso)).toBe(true);
    expect(fs.existsSync(inside)).toBe(false);
    expect(r.stdout).toContain('removed 2 disk(s)');
  });

  it('uses sudo for file work when the account is not root, even with direct virsh', () => {
    clear();
    const iso = path.join(TEST_ROOT, 'sudo.iso');
    fs.writeFileSync(iso, 'iso');
    const sudo = `#!/bin/sh
[ "$1" = -n ] && shift
echo "sudo $*" >> "$BOSUN_TEST_ROOT/sudo.log"
[ "$1" = true ] && exit 0
exec "$@"
`;
    const id = `#!/bin/sh
if [ "$1" = -u ]; then echo 1000; exit 0; fi
exec /usr/bin/id "$@"
`;
    const r = runScript('create-iso.sh', {
      name: 'lab', vcpus: '2', memory: '2048', disk: '10', iso, ostype: 'linux', network: 'none', start: 'true', access: 'direct',
    }, { virsh: virshStub('shut off'), 'virt-install': virtInstallStub, 'qemu-img': qemuImgStub, sudo, id });
    expect(r.status, r.stderr).toBe(0);
    const calls = readLog('sudo.log');
    expect(calls).toContain('sudo mkdir');
    expect(calls).toContain('sudo qemu-img');
    expect(calls).toContain('sudo virt-install --connect qemu:///system');
    expect(calls).toContain('sudo virsh -c qemu:///system define');
  });

  it('removes the disk and the VM folder when virt-install fails', () => {
    clear();
    const dir = path.join(imageDir, 'lab');
    fs.rmSync(dir, { recursive: true, force: true });
    const iso = path.join(TEST_ROOT, 'fail.iso');
    fs.writeFileSync(iso, 'iso');
    const fail = `#!/bin/sh
echo 'virt-install: cannot start storage pool: Permission denied' >&2
exit 1
`;
    const r = runScript('create-iso.sh', {
      name: 'lab', vcpus: '2', memory: '2048', disk: '10', iso, ostype: 'linux', network: 'none', start: 'true', access: 'direct',
    }, { virsh: virshStub('shut off'), 'virt-install': fail, 'qemu-img': qemuImgStub });
    expect(r.status).not.toBe(0);
    expect(r.stdout).toContain('cannot start storage pool');
    expect(fs.existsSync(path.join(dir, 'lab.qcow2'))).toBe(false);
    expect(fs.existsSync(dir)).toBe(false);
  });

  it('includes libvirt\'s error text when the domain definition is refused', () => {
    clear();
    const dir = path.join(imageDir, 'lab');
    fs.rmSync(dir, { recursive: true, force: true });
    const iso = path.join(TEST_ROOT, 'define-fail.iso');
    fs.writeFileSync(iso, 'iso');
    const virsh = `#!/bin/sh
case "$*" in
  *"list --all"*) exit 0 ;;
  *dominfo*) exit 1 ;;
  *pool-list*) echo default; exit 0 ;;
  *pool-dumpxml*) echo "<pool><path>$BOSUN_TEST_ROOT/var/lib/libvirt/images</path></pool>"; exit 0 ;;
  *define*) echo 'boom: invalid domain' >&2; exit 1 ;;
esac
exit 0
`;
    const r = runScript('create-iso.sh', {
      name: 'lab', vcpus: '2', memory: '2048', disk: '10', iso, ostype: 'linux', network: 'none', start: 'true', access: 'direct',
    }, { virsh, 'virt-install': virtInstallStub, 'qemu-img': qemuImgStub });
    expect(r.status).not.toBe(0);
    expect(r.stdout).toContain('libvirt refused the domain definition: boom: invalid domain');
    expect(fs.existsSync(dir)).toBe(false);
  });

  it('verifies the Debian cloud image against its SHA-512 sums file', () => {
    const cloud = path.join(imageDir, 'bosun-cloud');
    fs.rmSync(cloud, { recursive: true, force: true });
    fs.mkdirSync(cloud, { recursive: true });
    const content = 'debian-cloud-image';
    const sha = createHash('sha512').update(content).digest('hex');
    const curl = `#!/bin/sh
out=''
url=''
while [ $# -gt 0 ]; do
  case "$1" in
    -o) out="$2"; shift 2 ;;
    -L|--fail|--silent|--show-error) shift ;;
    *) url="$1"; shift ;;
  esac
done
case "$url" in
  *SHA512SUMS) printf '%s  %s\n' '${sha}' 'debian-12-genericcloud-amd64.qcow2' > "$out" ;;
  *) printf '%s' '${content}' > "$out" ;;
esac
`;
    const r = runScript('fetch-image.sh', { image: 'debian-12' }, { curl });
    expect(r.status, r.stderr).toBe(0);
    expect(r.stdout).toContain('was cached');
    expect(fs.readFileSync(path.join(cloud, 'debian-12.qcow2'), 'utf8')).toBe(content);
  });

  it('says why a disk inside the VM folder was kept', () => {
    clear();
    const dir = path.join(imageDir, 'lab');
    fs.rmSync(dir, { recursive: true, force: true });
    fs.mkdirSync(dir, { recursive: true });
    const notFile = path.join(dir, 'notfile.qcow2');
    fs.mkdirSync(notFile);
    fs.writeFileSync(log('dumpxml.xml'), `<domain><devices><disk type='file' device='disk'><source file='${notFile}'/></disk></devices></domain>`);
    const r = runScript('delete-vm.sh', {
      id: '11111111-1111-4111-8111-111111111111', typed_name: 'lab', force: 'false', delete_disks: 'true', access: 'direct',
    }, { virsh: virshStub('shut off') });
    expect(r.status, r.stderr).toBe(0);
    expect(r.stdout).toContain('notfile.qcow2 (not a regular file)');
  });

  it('finds ISOs through sudo when the pool folder is root-owned', () => {
    clear();
    fs.mkdirSync(imageDir, { recursive: true });
    fs.writeFileSync(path.join(imageDir, 'sudo.iso'), 'iso');
    const sudo = `#!/bin/sh
[ "$1" = -n ] && shift
echo "sudo $*" >> "$BOSUN_TEST_ROOT/sudo.log"
[ "$1" = true ] && exit 0
exec "$@"
`;
    const id = `#!/bin/sh
if [ "$1" = -u ]; then echo 1000; exit 0; fi
exec /usr/bin/id "$@"
`;
    const ip = '#!/bin/sh\nexit 0\n';
    const r = runScript('inventory.sh', { access: 'direct' }, { virsh: virshStub('shut off'), ip, swtpm: swtpmStub, sudo, id });
    expect(r.status, r.stderr).toBe(0);
    const doc = JSON.parse(r.stdout.trim());
    expect(doc.isos.map((x: { name: string }) => x.name)).toContain('sudo.iso');
    const calls = readLog('sudo.log');
    expect(calls).toContain('sudo find');
    expect(calls).toContain('sudo stat -c %s');
  });

  it('removes a disk when S is sudo inside the newline disk loop', () => {
    clear();
    const dir = path.join(imageDir, 'lab');
    fs.rmSync(dir, { recursive: true, force: true });
    fs.mkdirSync(dir, { recursive: true });
    const disk = path.join(dir, 'lab.qcow2');
    fs.writeFileSync(disk, 'disk');
    fs.writeFileSync(log('dumpxml.xml'), `<domain><devices><disk type='file' device='disk'><source file='${disk}'/></disk></devices></domain>`);
    const sudo = `#!/bin/sh
[ "$1" = -n ] && shift
echo "sudo $*" >> "$BOSUN_TEST_ROOT/sudo.log"
[ "$1" = true ] && exit 0
exec "$@"
`;
    const id = `#!/bin/sh
if [ "$1" = -u ]; then echo 1000; exit 0; fi
exec /usr/bin/id "$@"
`;
    const testStub = '#!/bin/sh\nexec /usr/bin/test "$@"\n';
    const r = runScript('delete-vm.sh', {
      id: '11111111-1111-4111-8111-111111111111', typed_name: 'lab', force: 'false', delete_disks: 'true', access: 'direct',
    }, { virsh: virshStub('shut off'), sudo, id, test: testStub });
    expect(r.status, r.stderr).toBe(0);
    expect(r.stdout).toContain('removed 1 disk(s)');
    expect(fs.existsSync(disk)).toBe(false);
    const calls = readLog('sudo.log');
    expect(calls).toContain('sudo test -f');
    expect(calls).toContain('sudo rm -f');
  });

  it('removes only the storage pool whose target is the VM folder (padded pool names)', () => {
    clear();
    const dir = path.join(imageDir, 'lab');
    fs.rmSync(dir, { recursive: true, force: true });
    fs.mkdirSync(dir, { recursive: true });
    const disk = path.join(dir, 'lab.qcow2');
    fs.writeFileSync(disk, 'disk');
    fs.writeFileSync(log('dumpxml.xml'), `<domain><devices><disk type='file' device='disk'><source file='${disk}'/></disk></devices></domain>`);
    const r = runScript('delete-vm.sh', {
      id: '11111111-1111-4111-8111-111111111111', typed_name: 'lab', force: 'false', delete_disks: 'true', access: 'direct',
    }, { virsh: poolVirshStub(dir) });
    expect(r.status, r.stderr).toBe(0);
    const calls = readLog('virsh.log');
    expect(calls).toMatch(/pool-destroy lab\n/);
    expect(calls).toMatch(/pool-undefine lab\n/);
    expect(calls).not.toContain('pool-destroy default');
    expect(calls).not.toContain('pool-undefine default');
    expect(fs.existsSync(disk)).toBe(false);
  });

  it('removes the auto-created pool when create fails', () => {
    clear();
    const dir = path.join(imageDir, 'lab');
    fs.rmSync(dir, { recursive: true, force: true });
    const iso = path.join(TEST_ROOT, 'pool-fail.iso');
    fs.writeFileSync(iso, 'iso');
    const fail = `#!/bin/sh
echo 'virt-install: cannot start storage pool: Permission denied' >&2
exit 1
`;
    const r = runScript('create-iso.sh', {
      name: 'lab', vcpus: '2', memory: '2048', disk: '10', iso, ostype: 'linux', network: 'none', start: 'true', access: 'direct',
    }, { virsh: poolVirshStub(dir), 'virt-install': fail, 'qemu-img': qemuImgStub });
    expect(r.status).not.toBe(0);
    const calls = readLog('virsh.log');
    expect(calls).toMatch(/pool-undefine lab\n/);
    expect(calls).not.toContain('pool-undefine default');
  });

  it('uses the images pool, not boot, when there is no default pool', () => {
    clear();
    const ip = '#!/bin/sh\nexit 0\n';
    const r = runScript('inventory.sh', { access: 'direct' }, { virsh: imagePoolsVirshStub(), ip, swtpm: swtpmStub });
    expect(r.status, r.stderr).toBe(0);
    const doc = JSON.parse(r.stdout.trim());
    expect(doc.vm_path).toBe(path.join(TEST_ROOT, 'var/lib/libvirt/images'));
    expect(doc.vm_path).not.toContain('/boot');
  });

  it('uses a default pool at another path when one exists', () => {
    clear();
    const defaultPath = path.join(TEST_ROOT, 'srv/vms');
    const ip = '#!/bin/sh\nexit 0\n';
    const r = runScript('inventory.sh', { access: 'direct' }, { virsh: imagePoolsVirshStub(defaultPath), ip, swtpm: swtpmStub });
    expect(r.status, r.stderr).toBe(0);
    const doc = JSON.parse(r.stdout.trim());
    expect(doc.vm_path).toBe(defaultPath);
  });

  it('creates the VM folder under the images pool when there is no default pool', () => {
    clear();
    const iso = path.join(TEST_ROOT, 'pool-images.iso');
    fs.writeFileSync(iso, 'iso');
    const r = runScript('create-iso.sh', {
      name: 'lab', vcpus: '2', memory: '2048', disk: '10', iso, ostype: 'linux', network: 'none', start: 'true', access: 'direct',
    }, { virsh: imagePoolsVirshStub(), 'virt-install': virtInstallStub, 'qemu-img': qemuImgStub });
    expect(r.status, r.stderr).toBe(0);
    expect(readLog('qemu-img.args')).toContain(path.join(TEST_ROOT, 'var/lib/libvirt/images', 'lab', 'lab.qcow2'));
    fs.rmSync(path.join(imageDir, 'lab'), { recursive: true, force: true });
  });

  it('deletes a disk under the images pool when there is no default pool', () => {
    clear();
    const dir = path.join(imageDir, 'lab');
    fs.rmSync(dir, { recursive: true, force: true });
    fs.mkdirSync(dir, { recursive: true });
    const disk = path.join(dir, 'lab.qcow2');
    fs.writeFileSync(disk, 'disk');
    fs.writeFileSync(log('dumpxml.xml'), `<domain><devices><disk type='file' device='disk'><source file='${disk}'/></disk></devices></domain>`);
    const r = runScript('delete-vm.sh', {
      id: '11111111-1111-4111-8111-111111111111', typed_name: 'lab', force: 'false', delete_disks: 'true', access: 'direct',
    }, { virsh: imagePoolsVirshStub() });
    expect(r.status, r.stderr).toBe(0);
    expect(r.stdout).toContain('removed 1 disk(s)');
    expect(fs.existsSync(disk)).toBe(false);
  });

  it('lists the ISO folders, networks, bridges, pools and swtpm for the forms', () => {
    clear();
    fs.rmSync(path.join(imageDir, 'sudo.iso'), { force: true });
    const isoDir = path.join(imageDir, 'iso');
    fs.mkdirSync(isoDir, { recursive: true });
    fs.writeFileSync(path.join(imageDir, 'a.iso'), 'a');
    fs.writeFileSync(path.join(isoDir, 'b.ISO'), 'bb');
    const ipStub = '#!/bin/sh\necho "5: br0: <BROADCAST,MULTICAST,UP,LOWER_UP> mtu 1500 qdisc noqueue state UP mode DEFAULT group default qlen 1000"\n';
    const r = runScript('inventory.sh', { access: 'direct' }, { virsh: virshStub('shut off'), ip: ipStub, swtpm: swtpmStub });
    expect(r.status, r.stderr).toBe(0);
    const doc = JSON.parse(r.stdout.trim());
    expect(doc).toMatchObject({ backend: 'libvirt', usable: true, swtpm: true, cloud_supported: true });
    expect(doc.isos.map((x: { name: string }) => x.name).sort()).toEqual(['a.iso', 'b.ISO']);
    expect(JSON.stringify(doc.networks)).toContain('network=default');
    expect(JSON.stringify(doc.networks)).toContain('bridge=br0');
    expect(doc.network_rows).toEqual([
      { name: 'default', type: 'libvirt network', details: 'managed by libvirt' },
      { name: 'br0', type: 'host bridge', details: 'Linux host bridge' },
    ]);
    expect(JSON.stringify(doc.network_rows)).not.toContain('none');
    expect(doc.pools[0]).toMatchObject({ name: 'default' });
    expect(doc.cloud_images).toHaveLength(2);
  });

  it('downloads an ISO into the first folder and checks its SHA-256', () => {
    clear();
    fs.mkdirSync(imageDir, { recursive: true });
    const content = 'hello';
    const sha = createHash('sha256').update(content).digest('hex');
    const curlStub = `#!/bin/sh
out=''
head=0
while [ $# -gt 0 ]; do
  case "$1" in
    -o) out="$2"; shift 2 ;;
    -sIL) head=1; shift ;;
    *) shift ;;
  esac
done
if [ "$head" = 1 ]; then echo 'Content-Length: 5'; exit 0; fi
printf '%s' '${content}' > "$out"
exit 0
`;
    const r = runScript('download-iso.sh', {
      url: 'https://example.com/x.iso', filename: 'x.iso', sha256: sha, size_bytes: '',
    }, { curl: curlStub });
    expect(r.status, r.stderr).toBe(0);
    expect(r.stdout).toContain('DONE');
    expect(fs.readFileSync(path.join(imageDir, 'x.iso'), 'utf8')).toBe(content);
  });

  it('saves an ISO into the Unraid ISO share as users 0644, never into the RAM-backed image folder', () => {
    clear();
    const unraid = unraidRoot();
    const content = 'unraid iso';
    const sha = createHash('sha256').update(content).digest('hex');
    const curlStub = `#!/bin/sh
out=''
head=0
while [ $# -gt 0 ]; do
  case "$1" in
    -o) out="$2"; shift 2 ;;
    -sIL) head=1; shift ;;
    *) shift ;;
  esac
done
if [ "$head" = 1 ]; then echo 'Content-Length: 10'; exit 0; fi
printf '%s' '${content}' > "$out"
exit 0
`;
    const r = runScript('download-iso.sh', {
      url: 'https://example.com/u.iso', filename: 'u.iso', sha256: sha, size_bytes: '',
    }, { curl: curlStub }, { BOSUN_TEST_ROOT: unraid.root });
    expect(r.status, r.stderr).toBe(0);
    expect(r.stdout).toContain('DONE');
    const dest = path.join(unraid.iso, 'u.iso');
    expect(fs.readFileSync(dest, 'utf8')).toBe(content);
    expect(fs.statSync(dest).mode & 0o777).toBe(0o644);
    expect(fs.existsSync(path.join(unraid.root, 'var/lib/libvirt/images/u.iso'))).toBe(false);
  });

  it('falls back to /mnt/user/isos when the Unraid ISO folder is unset or missing', () => {
    const unraid = unraidRoot();
    const snippet = `. ${path.join(vmDir, 'scripts/lib/common.sh')}; . ${path.join(vmDir, 'scripts/lib/libvirt_manage.sh')}; lv_unraid_isodir`;
    const missing = path.join(unraid.root, 'mnt/user/gone');
    const r = runSh(snippet, {}, '', { BOSUN_TEST_ROOT: unraid.root });
    expect(r.stdout.trim()).toBe(unraid.iso);
    fs.writeFileSync(path.join(unraid.root, 'boot/config/domain.cfg'), `SERVICE="enable"\nDOMAINDIR="${unraid.domains}"\nMEDIADIR="${unraid.media}"\n`);
    expect(runSh(snippet, {}, '', { BOSUN_TEST_ROOT: unraid.root }).stdout.trim()).toBe(unraid.media);
    fs.writeFileSync(path.join(unraid.root, 'boot/config/domain.cfg'), `SERVICE="enable"\nDOMAINDIR="${unraid.domains}"\nMEDIADIR="${unraid.media}"\nISODIR="${missing}"\n`);
    const fb = runSh(snippet, {}, '', { BOSUN_TEST_ROOT: unraid.root });
    expect(fb.stdout.trim()).toBe('/mnt/user/isos');
  });

  it('lists ISOs from the Unraid ISO share and the older media folder', () => {
    clear();
    const unraid = unraidRoot();
    fs.writeFileSync(path.join(unraid.iso, 'a.iso'), 'a');
    fs.writeFileSync(path.join(unraid.media, 'b.ISO'), 'bb');
    const ipStub = '#!/bin/sh\necho "5: br0: <BROADCAST,MULTICAST,UP,LOWER_UP> mtu 1500 qdisc noqueue state UP mode DEFAULT group default qlen 1000"\n';
    const r = runScript('inventory.sh', { access: 'direct' },
      { virsh: virshStub('shut off'), ip: ipStub, swtpm: swtpmStub }, { BOSUN_TEST_ROOT: unraid.root });
    expect(r.status, r.stderr).toBe(0);
    const doc = JSON.parse(r.stdout.trim());
    expect(doc.unraid).toBe(true);
    expect(doc.isos.map((x: { name: string }) => x.name).sort()).toEqual(['a.iso', 'b.ISO']);
    expect(doc.vm_path).toBe(unraid.domains);
  });
});


describe('vm hardware settings (libvirt)', () => {
  const log = (name: string) => path.join(TEST_ROOT, name);
  const readLog = (name: string) => { try { return fs.readFileSync(log(name), 'utf8'); } catch { return ''; } };
  const clear = () => { for (const f of ['virsh.log', 'update-device.xml']) fs.rmSync(log(f), { force: true }); };
  const settingsVirsh = (state = 'shut off', source = 'default', updateFail = false) => `#!/bin/sh
echo "$*" >> "$BOSUN_TEST_ROOT/virsh.log"
case "$*" in
  *"net-list"*) echo default; exit 0 ;;
  *"list --all"*) exit 0 ;;
  *domstate*) echo "${state}"; exit 0 ;;
  *domiflist*) printf ' Interface   Type      Source    Model    MAC\n-------------------------------------------------------\n vnet0       network   ${source}   virtio   52:54:00:AA:BB:CC\n'; exit 0 ;;
  *dumpxml*) printf '%s\n' "<domain><devices><interface type='network'><mac address='52:54:00:AA:BB:CC'/><source network='bosun-iso'/><model type='virtio'/><link state='down'/></interface></devices></domain>"; exit 0 ;;
  *update-device*) for a in "$@"; do [ -f "$a" ] && cp "$a" "$BOSUN_TEST_ROOT/update-device.xml"; done; exit ${updateFail ? 1 : 0} ;;
  *setvcpus*|*setmaxmem*|*setmem*|*attach-interface*|*detach-interface*|*domif-setlink*) exit 0 ;;
esac
exit 0
`;

  it('validates CPUs, memory, dynamic memory and adapters before changing anything', () => {
    clear();
    const base = { backend: 'libvirt', id: UUID_A, access: 'direct' };
    for (const [params, message] of [
      [{ ...base, cpus: '0' }, 'CPUs must be between'],
      [{ ...base, cpus: '999' }, 'CPUs must be between'],
      [{ ...base, memory_mb: '513' }, '256 MiB steps'],
      [{ ...base, memory_mb: '256' }, '256 MiB steps'],
      [{ ...base, dynamic_memory: 'true' }, 'Hyper-V setting'],
      [{ ...base, nic_action: 'remove', nic: 'not-a-mac' }, 'MAC address'],
    ] as const) {
      const r = runScript('settings.sh', params, { virsh: settingsVirsh() });
      expect(r.status, JSON.stringify(params)).not.toBe(0);
      expect(r.stdout, JSON.stringify(params)).toContain(message);
      expect(readLog('virsh.log'), JSON.stringify(params)).toBe('');
    }
    const badAdapter = runScript('settings.sh', { ...base, nic_action: 'remove', nic: '52:54:00:AA:BB:CD' }, { virsh: settingsVirsh() });
    expect(badAdapter.status).not.toBe(0);
    expect(badAdapter.stdout).toContain('was not found');
    expect(readLog('virsh.log')).not.toContain('detach-interface');
  });

  it('sets vCPUs and memory with --config, and says they apply at the next boot', () => {
    clear();
    const r = runScript('settings.sh', {
      backend: 'libvirt', id: UUID_A, cpus: '4', memory_mb: '2048', dynamic_memory: '', nic_action: '', network: 'none', nic: '', access: 'direct',
    }, { virsh: settingsVirsh('running') });
    expect(r.status, r.stderr).toBe(0);
    expect(r.stdout).toContain('DONE CPUs 4; memory 2048 MiB. CPU and memory changes take effect at the next boot.');
    const calls = readLog('virsh.log');
    expect(calls).toContain('setvcpus ' + UUID_A + ' 4 --config --maximum');
    expect(calls).toContain('setvcpus ' + UUID_A + ' 4 --config');
    expect(calls).toContain('setmaxmem ' + UUID_A + ' 2097152 --config');
    expect(calls).toContain('setmem ' + UUID_A + ' 2097152 --config');
    expect(calls).not.toContain('setvcpus ' + UUID_A + ' 4 --live');
  });

  it('calls domif-setlink live then --config when running, and never passes --live', () => {
    clear();
    const base = { backend: 'libvirt', id: UUID_A, cpus: '', memory_mb: '', dynamic_memory: '', network: 'network=default', nic: '52:54:00:AA:BB:CC', access: 'direct' };
    const connect = runScript('settings.sh', { ...base, nic_action: 'connect' }, { virsh: settingsVirsh('running') });
    expect(connect.status, connect.stderr).toBe(0);
    let calls = readLog('virsh.log');
    expect(calls).toContain('domif-setlink ' + UUID_A + ' 52:54:00:AA:BB:CC up\n');
    expect(calls).toContain('domif-setlink ' + UUID_A + ' 52:54:00:AA:BB:CC up --config');
    expect(calls).not.toContain('--live');

    clear();
    const disconnect = runScript('settings.sh', { ...base, nic_action: 'disconnect' }, { virsh: settingsVirsh('running') });
    expect(disconnect.status, disconnect.stderr).toBe(0);
    calls = readLog('virsh.log');
    expect(calls).toContain('domif-setlink ' + UUID_A + ' 52:54:00:AA:BB:CC down\n');
    expect(calls).toContain('domif-setlink ' + UUID_A + ' 52:54:00:AA:BB:CC down --config');
    expect(calls).not.toContain('--live');
  });

  it('moves an adapter to a different network with update-device, keeping its MAC and model', () => {
    clear();
    const r = runScript('settings.sh', {
      backend: 'libvirt', id: UUID_A, cpus: '', memory_mb: '', dynamic_memory: '', nic_action: 'connect', network: 'network=default', nic: '52:54:00:AA:BB:CC', access: 'direct',
    }, { virsh: settingsVirsh('running', 'bosun-iso') });
    expect(r.status, r.stderr).toBe(0);
    const calls = readLog('virsh.log');
    expect(calls).toContain('update-device ' + UUID_A);
    expect(calls).toContain('--config --live');
    const xml = readLog('update-device.xml');
    expect(xml).toContain("<interface type='network'>");
    expect(xml).toContain("<source network='default'/>");
    expect(xml).toContain("<link state='up'/>");
    expect(xml).toContain("address='52:54:00:AA:BB:CC'");
    expect(xml).toContain("model type='virtio'");
    expect(xml).not.toContain('bosun-iso');
    expect(r.stdout).toContain('connected 52:54:00:AA:BB:CC to network=default');
  });

  it('asks for a power-off when a live network-to-bridge move is refused', () => {
    clear();
    const ip = '#!/bin/sh\nprintf \'2: br0: <BROADCAST,MULTICAST,UP> mtu 1500\\n\'\n';
    const r = runScript('settings.sh', {
      backend: 'libvirt', id: UUID_A, cpus: '', memory_mb: '', dynamic_memory: '', nic_action: 'connect', network: 'bridge=br0', nic: '52:54:00:AA:BB:CC', access: 'direct',
    }, { virsh: settingsVirsh('running', 'default', true), ip });
    expect(r.status).not.toBe(0);
    expect(r.stdout).toContain('Power the VM off to move this adapter between a network and a bridge');
    expect(readLog('virsh.log')).toContain('update-device');
  });

  it('adds, connects and removes adapters with config and live flags as the state allows', () => {
    clear();
    const add = runScript('settings.sh', {
      backend: 'libvirt', id: UUID_A, cpus: '', memory_mb: '', dynamic_memory: '', nic_action: 'add', network: 'network=default', nic: '', access: 'direct',
    }, { virsh: settingsVirsh('running') });
    expect(add.status, add.stderr).toBe(0);
    expect(readLog('virsh.log')).toContain('attach-interface ' + UUID_A + ' --type network --source default --model virtio --config --live');

    clear();
    const connect = runScript('settings.sh', {
      backend: 'libvirt', id: UUID_A, cpus: '', memory_mb: '', dynamic_memory: '', nic_action: 'connect', network: 'network=default', nic: '52:54:00:AA:BB:CC', access: 'direct',
    }, { virsh: settingsVirsh('shut off') });
    expect(connect.status, connect.stderr).toBe(0);
    expect(readLog('virsh.log')).toContain('domif-setlink ' + UUID_A + ' 52:54:00:AA:BB:CC up --config');
    expect(readLog('virsh.log')).not.toContain('--live');

    clear();
    const remove = runScript('settings.sh', {
      backend: 'libvirt', id: UUID_A, cpus: '', memory_mb: '', dynamic_memory: '', nic_action: 'remove', network: 'none', nic: '52:54:00:AA:BB:CC', access: 'direct',
    }, { virsh: settingsVirsh('running') });
    expect(remove.status, remove.stderr).toBe(0);
    expect(readLog('virsh.log')).toContain('detach-interface ' + UUID_A + ' --type network --mac 52:54:00:AA:BB:CC --config --live');
  });
});

describe('vm create and delete (Hyper-V)', () => {
  it('writes the live-verified Generation 2 recipe into create-iso.ps1', () => {
    const t = read('create-iso.ps1');
    expect(t).toContain('New-VM @p');
    expect(t).toContain('Generation = 2');
    expect(t).toContain('Set-VM -VM $vm -ProcessorCount');
    expect(t).toContain('-StaticMemory -AutomaticCheckpointsEnabled $false');
    expect(t).toContain('Set-VMFirmware -VM $vm -EnableSecureBoot On');
    expect(t).toContain("'MicrosoftUEFICertificateAuthority'");
    expect(t).toContain('Set-VMKeyProtector -VMName $name -NewLocalKeyProtector');
    expect(t).toContain('Enable-VMTPM -VMName $name');
    expect(t).toContain('Add-VMDvdDrive -VMName $name -Path $iso');
    expect(t).toContain('Set-VMFirmware -VMName $name -FirstBootDevice $dvd');
    expect(t).toContain("Join-Path ([string]$h.VirtualMachinePath) $name");
  });

  it('writes the delete safety rules into delete-vm.ps1', () => {
    const t = read('delete-vm.ps1');
    expect(t).toContain('Get-VM -Id $id');
    expect(t).toContain('$typed_name -ne $vm.Name');
    expect(t).toContain("$state -ne 'Off' -and $force -ne 'true'");
    expect(t).toContain('Stop-VM -VM $vm -TurnOff -Force');
    expect(t).toContain('Remove-VM -VM $vm -Force');
    expect(t).toContain('shared with another VM');
    expect(t).toContain('a differencing disk');
    expect(t).toContain('outside the VM folder');
  });

  const hypervCreateStub = `
$env:ProgramData = '${os.tmpdir()}/vm-hyperv'
$script:log = @()
function Get-VM { param($Name,$Id,$ErrorAction) return $null }
function Get-VMHost { [pscustomobject]@{ VirtualMachinePath = (Join-Path $env:ProgramData 'Hyper-V'); VirtualHardDiskPath = (Join-Path $env:ProgramData 'VHD') } }
function Get-VMSwitch { param($Name,$ErrorAction) [pscustomobject]@{ Name = $Name } }
function New-VM { param($Name,$Generation,$MemoryStartupBytes,$NewVHDPath,$NewVHDSizeBytes,$SwitchName)
  $script:log += "New-VM gen=$Generation switch=$SwitchName"
  [pscustomobject]@{ Name = $Name } }
function Set-VM { param($VM,$ProcessorCount,[switch]$StaticMemory,$AutomaticCheckpointsEnabled)
  $script:log += "Set-VM cpus=$ProcessorCount static=$StaticMemory checkpoints=$AutomaticCheckpointsEnabled" }
function Set-VMFirmware { param($VM,$VMName,$EnableSecureBoot,$SecureBootTemplate,$FirstBootDevice)
  $script:log += "Set-VMFirmware secure=$EnableSecureBoot template=$SecureBootTemplate first=$($FirstBootDevice -ne $null)" }
function Set-VMKeyProtector { param($VMName,[switch]$NewLocalKeyProtector) $script:log += 'Set-VMKeyProtector' }
function Enable-VMTPM { param($VMName) $script:log += 'Enable-VMTPM' }
function Add-VMDvdDrive { param($VMName,$Path) $script:log += "Add-VMDvdDrive $Path" }
function Get-VMDvdDrive { param($VMName) [pscustomobject]@{ Path = 'dvd' } }
function Get-VMNetworkAdapter { param($VMName,$ErrorAction) [pscustomobject]@{ Name = 'Network Adapter' } }
function Remove-VMNetworkAdapter { param($InputObject,$VMName,$ErrorAction) $script:log += 'Remove-VMNetworkAdapter' }
function Start-VM { param($Name) $script:log += 'Start-VM' }
function Test-Path { param($LiteralPath,$PathType) return $true }
function New-Item { param($ItemType,[switch]$Force,$Path) }
function Get-CimInstance { param($Namespace,$ClassName,$Filter,$ErrorAction) return $null }
function Get-CimAssociatedInstance { param($InputObject,$ResultClassName,$ErrorAction) return $null }
`;
  const runHyperv = (script: string, stub: string, params: Record<string, string>) => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'vm-hyperv-'));
    const file = path.join(dir, 'test.ps1');
    // Exactly what core sends: the BOSUN_PARAM_* env lines, the job pid line, then the composed script.
    const inv = buildScriptInvocation('windows', composed(script), params, { jobId: '00000000-0000-4000-8000-000000000000' });
    fs.writeFileSync(file, `${stub}\n${inv.command}\nWrite-Output ('LOG=' + ($script:log -join '|'))`);
    return spawnSync('pwsh', ['-NoProfile', '-NonInteractive', '-File', file], {
      encoding: 'utf8', timeout: 60_000,
      env: { ...process.env, TEMP: os.tmpdir(), TMP: os.tmpdir(), DOTNET_SYSTEM_GLOBALIZATION_INVARIANT: '1' },
    });
  };

  it('gives Windows 11 secure boot, a key protector and a vTPM, and starts it', () => {
    if (!hasPwsh) return;
    const r = runHyperv('create-iso.ps1', hypervCreateStub, {
      name: 'lab', vcpus: '2', memory: '4096', disk: '128', iso: 'C:\\ISOs\\win11.iso', ostype: 'win11',
      network: 'none', start: 'true', boot_key: 'auto', access: 'direct',
    });
    expect(r.status, r.stderr).toBe(0);
    expect(r.stdout).toContain('New-VM gen=2');
    expect(r.stdout).toContain('Set-VMFirmware secure=On template=MicrosoftWindows first=False');
    expect(r.stdout).toContain('Set-VMFirmware secure= template= first=True');
    expect(r.stdout).toContain('Set-VMKeyProtector');
    expect(r.stdout).toContain('Enable-VMTPM');
    expect(r.stdout).toContain('Add-VMDvdDrive C:\\ISOs\\win11.iso');
    expect(r.stdout).toContain('Remove-VMNetworkAdapter');
    expect(r.stdout).toContain('Start-VM');
  });

  it('gives Linux the MicrosoftUEFICertificateAuthority template and no vTPM', () => {
    if (!hasPwsh) return;
    const r = runHyperv('create-iso.ps1', hypervCreateStub, {
      name: 'lab', vcpus: '2', memory: '2048', disk: '20', iso: 'C:\\ISOs\\linux.iso', ostype: 'linux',
      network: 'none', start: 'false', boot_key: 'auto', access: 'direct',
    });
    expect(r.status, r.stderr).toBe(0);
    expect(r.stdout).toContain('template=MicrosoftUEFICertificateAuthority');
    expect(r.stdout).not.toContain('Enable-VMTPM');
    expect(r.stdout).not.toContain('Start-VM');
    expect(r.stdout).toContain('Remove-VMNetworkAdapter');
  });

  it('refuses a running Hyper-V VM without force off, and deletes only disks inside the VM folder', () => {
    if (!hasPwsh) return;
    const stub = `
$env:ProgramData = '${os.tmpdir()}/vm-hyperv-del'
$script:log = @()
$env:VM_STATE = 'Running'
$env:DISK1 = (Join-Path $env:ProgramData 'Hyper-V/lab/a.vhdx')
$env:DISK2 = (Join-Path $env:ProgramData 'other.vhdx')
function Get-VM { param($Id,$Name,$ErrorAction) if ($Id) { [pscustomobject]@{ Name='lab'; State=$env:VM_STATE } } else { @([pscustomobject]@{ Name='lab'; State=$env:VM_STATE }) } }
function Get-VMHost { [pscustomobject]@{ VirtualMachinePath = (Join-Path $env:ProgramData 'Hyper-V') } }
function Get-VMHardDiskDrive { param($VM) @([pscustomobject]@{ Path=$env:DISK1 }, [pscustomobject]@{ Path=$env:DISK2 }) }
function Get-VHD { param($Path,$ErrorAction) [pscustomobject]@{ ParentPath='' } }
function Test-Path { param($LiteralPath,$PathType) return $true }
function Stop-VM { param($VM,[switch]$TurnOff,[switch]$Force) $script:log += 'Stop-VM' }
function Remove-VM { param($VM,[switch]$Force) $script:log += 'Remove-VM' }
function Remove-Item { param($LiteralPath,[switch]$Force,$ErrorAction) $script:log += "Remove-Item $LiteralPath" }
`;
    const base = { backend: 'hyperv', id: '11111111-1111-4111-8111-111111111111', name: 'lab', typed_name: 'lab', access: 'direct' };
    const noForce = runHyperv('delete-vm.ps1', stub, { ...base, force: 'false', delete_disks: 'true' });
    expect(noForce.status).not.toBe(0);
    expect(noForce.stdout).toContain('Force off first');
    expect(noForce.stdout).not.toContain('Remove-VM');
    const wrong = runHyperv('delete-vm.ps1', stub, { ...base, typed_name: 'other', force: 'true', delete_disks: 'true' });
    expect(wrong.status).not.toBe(0);
    expect(wrong.stdout).toContain('does not match');
    const forced = runHyperv('delete-vm.ps1', stub, { ...base, force: 'true', delete_disks: 'true' });
    expect(forced.status, forced.stderr).toBe(0);
    expect(forced.stdout).toContain('Stop-VM');
    expect(forced.stdout).toContain('Remove-VM');
    expect(forced.stdout).toContain('Remove-Item ' + path.join(os.tmpdir(), 'vm-hyperv-del', 'Hyper-V/lab/a.vhdx'));
    expect(forced.stdout).toContain('Remove-Item ' + path.join(os.tmpdir(), 'vm-hyperv-del', 'Hyper-V/lab'));
    expect(forced.stdout).not.toContain('Remove-Item ' + path.join(os.tmpdir(), 'vm-hyperv-del', 'other.vhdx'));
  });

  it('keeps a VM that was created but could not start, and reports Hyper-V\'s reason', () => {
    if (!hasPwsh) return;
    const marker = path.join(os.tmpdir(), 'vm-hyperv-start-fail-' + process.pid);
    fs.rmSync(marker, { force: true });
    const stub = `${hypervCreateStub}
function Start-VM { param($Name) throw 'Not enough memory in the system to start the virtual machine.' }
function Remove-VM { param($VM,[switch]$Force) Set-Content -LiteralPath '${marker}' -Value 'called' }
`;
    const r = runHyperv('create-iso.ps1', stub, {
      name: 'lab', vcpus: '2', memory: '2048', disk: '20', iso: 'C:\\ISOs\\win11.iso', ostype: 'win11',
      network: 'none', start: 'true', boot_key: 'auto', access: 'direct',
    });
    expect(r.status).not.toBe(0);
    expect(r.stdout).toContain('Created, but it could not start');
    expect(r.stdout).toContain('Not enough memory');
    expect(fs.existsSync(marker)).toBe(false);
  });

  it('sends a boot key for Windows (auto), not for Linux, and keeps a switch adapter', () => {
    if (!hasPwsh) return;
    const stub = `${hypervCreateStub}
function Get-CimInstance { param($Namespace,$ClassName,$Filter,$ErrorAction) [pscustomobject]@{ Name = 'lab' } }
function Get-CimAssociatedInstance { param($InputObject,$ResultClassName,$ErrorAction) [pscustomobject]@{ Name = 'keyboard' } }
function Invoke-CimMethod { param($InputObject,$MethodName,$Arguments,$ErrorAction) $script:log += $MethodName; [pscustomobject]@{} }
function Start-Sleep { param($Milliseconds) }
`;
    const win = runHyperv('create-iso.ps1', stub, {
      name: 'lab', vcpus: '2', memory: '2048', disk: '20', iso: 'C:\\ISOs\\win11.iso', ostype: 'win11',
      network: 'none', start: 'true', boot_key: 'auto', access: 'direct',
    });
    expect(win.status, win.stderr).toBe(0);
    expect(win.stdout).toContain('PressKey');
    expect(win.stdout).toContain('ReleaseKey');
    const linux = runHyperv('create-iso.ps1', stub, {
      name: 'lab', vcpus: '2', memory: '2048', disk: '20', iso: 'C:\\ISOs\\linux.iso', ostype: 'linux',
      network: 'switch=Lab', start: 'true', boot_key: 'auto', access: 'direct',
    });
    expect(linux.status, linux.stderr).toBe(0);
    expect(linux.stdout).toContain('New-VM gen=2 switch=Lab');
    expect(linux.stdout).not.toContain('Remove-VMNetworkAdapter');
    expect(linux.stdout).not.toContain('PressKey');
  });

  it('writes the Hyper-V Off-only and generation 1 guards', () => {
    const t = read('settings.ps1');
    expect(t).toContain('($cpus -or $memory -or $dyn)');
    expect(t).toContain('$vm.Generation -eq 1');
    expect(t).toContain('generation 1 VMs cannot add or remove network adapters while running');
  });

  it('validates settings and reports the available Hyper-V switches', () => {
    if (!hasPwsh) return;
    const stub = `
$script:log = @()
$script:state = 'Off'
function Get-VM { param($Id,$ErrorAction) [pscustomobject]@{ Name='lab'; State=$script:state; ProcessorCount=2; DynamicMemoryEnabled=$false } }
function Get-VMSwitch { param($Name,$ErrorAction)
  if ($Name -eq 'Lab') { [pscustomobject]@{ Name='Lab' } }
  elseif ($Name) { return }
  else { @([pscustomobject]@{Name='Lab'},[pscustomobject]@{Name='Other'}) }
}
function Get-VMNetworkAdapter { param($VM,$Name,$ErrorAction) if ($Name -eq 'Network Adapter') { [pscustomobject]@{Name='Network Adapter'} } }
function Set-VMProcessor { param($VM,$Count) $script:log += "CPU $Count" }
function Set-VMMemory { param($VM,$StartupBytes,$DynamicMemory) $script:log += "MEM $StartupBytes $DynamicMemory" }
function Add-VMNetworkAdapter { param($VM,$SwitchName,$Name) $script:log += "ADD $SwitchName $Name" }
function Connect-VMNetworkAdapter { param($VMNetworkAdapter,$SwitchName) $script:log += "CONNECT $SwitchName" }
function Disconnect-VMNetworkAdapter { param($VMNetworkAdapter) $script:log += 'DISCONNECT' }
function Remove-VMNetworkAdapter { param($VMNetworkAdapter) $script:log += 'REMOVE' }
`;
    const base = { backend: 'hyperv', id: UUID_A, cpus: '', memory_mb: '', dynamic_memory: '', nic_action: '', network: 'none', nic: '', access: 'direct' };
    const running = runHyperv('settings.ps1', stub.replace("$script:state = 'Off'", "$script:state = 'Running'"), { ...base, cpus: '4' });
    expect(running.status).not.toBe(0);
    expect(running.stdout).toContain('Power the VM off first');
    expect(running.stdout).not.toContain('CPU 4');
    const badSwitch = runHyperv('settings.ps1', stub, { ...base, nic_action: 'add', network: 'switch=Nope' });
    expect(badSwitch.status).not.toBe(0);
    expect(badSwitch.stdout).toContain('available: Lab, Other');
    expect(badSwitch.stdout).not.toContain('ADD');
  });

  it('changes CPUs, memory and dynamic memory on a stopped Hyper-V VM', () => {
    if (!hasPwsh) return;
    const stub = `
$script:log = @()
function Get-VM { param($Id,$ErrorAction) [pscustomobject]@{ Name='lab'; State='Off'; ProcessorCount=2; DynamicMemoryEnabled=$false } }
function Set-VMProcessor { param($VM,$Count) $script:log += "CPU $Count" }
function Set-VMMemory { param($VM,$StartupBytes,$DynamicMemory) $script:log += "MEM $StartupBytes $DynamicMemory" }
`;
    const r = runHyperv('settings.ps1', stub, { backend: 'hyperv', id: UUID_A, cpus: '2', memory_mb: '4096', dynamic_memory: 'true', nic_action: '', network: 'none', nic: '', access: 'direct' });
    expect(r.status, r.stderr).toBe(0);
    expect(r.stdout).toContain('DONE CPUs 2; memory 4096 MiB; dynamic memory true.');
    expect(r.stdout).toContain('CPU 2');
    expect(r.stdout).toContain('MEM 4294967296');
    expect(r.stdout).toContain('MEM  True');
  });

  it('changes only a VLAN on a running Hyper-V VM', () => {
    if (!hasPwsh) return;
    const stub = `
$script:log = @()
function Get-VM { param($Id,$ErrorAction) [pscustomobject]@{ Name='lab'; State='Running'; Generation=2; ProcessorCount=2; DynamicMemoryEnabled=$false } }
function Get-VMNetworkAdapter { param($VM,$Name,$ErrorAction) if ($Name -eq 'Network Adapter') { [pscustomobject]@{Name='Network Adapter'} } }
function Set-VMNetworkAdapterVlan { param($VMNetworkAdapter,[switch]$Access,[switch]$Trunk,[switch]$Untagged,$VlanId,$AllowedVlanIdList,$NativeVlanId) $script:log += "VLAN $VlanId" }
`;
    const r = runHyperv('settings.ps1', stub, {
      backend: 'hyperv', id: UUID_A, cpus: '', memory_mb: '', dynamic_memory: '', nic_action: '', network: 'none',
      nic: 'Network Adapter', vlan: 'access:100', access: 'direct',
    });
    expect(r.status, r.stdout + r.stderr).toBe(0);
    expect(r.stdout).toContain('VLAN 100');
    expect(r.stdout).toContain('DONE');
  });

  it('refuses Hyper-V generation 1 add/remove and dynamic memory while running', () => {
    if (!hasPwsh) return;
    const stub = `
$script:log = @()
function Get-VM { param($Id,$ErrorAction) [pscustomobject]@{ Name='lab'; State='Running'; Generation=1; ProcessorCount=2; DynamicMemoryEnabled=$false } }
function Get-VMSwitch { param($Name,$ErrorAction) if ($Name -eq 'Lab') { [pscustomobject]@{ Name='Lab' } } }
function Set-VMMemory { param($VM,$StartupBytes,$DynamicMemory) $script:log += "MEM $StartupBytes $DynamicMemory" }
function Add-VMNetworkAdapter { param($VM,$SwitchName,$Name) $script:log += "ADD $SwitchName $Name" }
`;
    const base = { backend: 'hyperv', id: UUID_A, cpus: '', memory_mb: '', dynamic_memory: '', nic_action: 'add', network: 'switch=Lab', nic: '', access: 'direct' };
    const gen1 = runHyperv('settings.ps1', stub, base);
    expect(gen1.status).not.toBe(0);
    expect(gen1.stdout).toContain('generation 1 VMs cannot add or remove network adapters while running');
    expect(gen1.stdout).not.toContain('ADD');
    const dyn = runHyperv('settings.ps1', stub, { ...base, nic_action: '', network: 'none', dynamic_memory: 'true' });
    expect(dyn.status).not.toBe(0);
    expect(dyn.stdout).toContain('Power the VM off first to change CPUs, memory or dynamic memory');
    expect(dyn.stdout).not.toContain('MEM');
  });

  it('adds, connects, disconnects and removes Hyper-V adapters while running', () => {
    if (!hasPwsh) return;
    const stub = `
$script:log = @()
function Get-VM { param($Id,$ErrorAction) [pscustomobject]@{ Name='lab'; State='Running'; Generation=2; ProcessorCount=2; DynamicMemoryEnabled=$false } }
function Get-VMSwitch { param($Name,$ErrorAction) if ($Name -eq 'Lab') { [pscustomobject]@{ Name='Lab' } } }
function Get-VMNetworkAdapter { param($VM,$Name,$ErrorAction) if ($Name -eq 'Network Adapter') { [pscustomobject]@{Name='Network Adapter'} } }
function Add-VMNetworkAdapter { param($VM,$SwitchName,$Name) $script:log += "ADD $SwitchName $Name" }
function Connect-VMNetworkAdapter { param($VMNetworkAdapter,$SwitchName) $script:log += "CONNECT $SwitchName" }
function Disconnect-VMNetworkAdapter { param($VMNetworkAdapter) $script:log += 'DISCONNECT' }
function Remove-VMNetworkAdapter { param($VMNetworkAdapter) $script:log += 'REMOVE' }
`;
    const base = { backend: 'hyperv', id: UUID_A, cpus: '', memory_mb: '', dynamic_memory: '', network: 'switch=Lab', nic: 'Network Adapter', access: 'direct' };
    const add = runHyperv('settings.ps1', stub, { ...base, nic_action: 'add', nic: '' });
    expect(add.status, add.stderr).toBe(0);
    expect(add.stdout).toContain('ADD Lab');
    const connect = runHyperv('settings.ps1', stub, { ...base, nic_action: 'connect' });
    expect(connect.status, connect.stderr).toBe(0);
    expect(connect.stdout).toContain('CONNECT Lab');
    const disconnect = runHyperv('settings.ps1', stub, { ...base, nic_action: 'disconnect' });
    expect(disconnect.status, disconnect.stderr).toBe(0);
    expect(disconnect.stdout).toContain('DISCONNECT');
    const remove = runHyperv('settings.ps1', stub, { ...base, nic_action: 'remove' });
    expect(remove.status, remove.stderr).toBe(0);
    expect(remove.stdout).toContain('REMOVE');
  });

  it('reads every declared parameter from BOSUN_PARAM_* in the new Windows scripts', () => {
    for (const file of ['create-iso.ps1', 'delete-vm.ps1', 'settings.ps1', 'download-iso.ps1', 'inventory.ps1', 'create-cloud.ps1', 'fetch-image.ps1', 'install-swtpm.ps1']) {
      const id = file.replace(/\.ps1$/, '').replace(/-/g, '_');
      const declared = Object.keys(scriptSpec(id).params ?? {});
      const text = read(file);
      for (const name of declared) {
        expect(text, `${file} must read ${name} from $env:BOSUN_PARAM_${name}`).toContain(`$env:BOSUN_PARAM_${name}`);
      }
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

  it('lists VMs from settings an older scan saved, which has no vm.access', () => {
    // The data source resolves config.vm.access to undefined for such a widget, and the parameter takes its default.
    expect(validateParamValues(params, { backends: 'libvirt' })).toEqual({ backends: 'libvirt', access: 'direct' });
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

describe('the captures of the backends of a later phase', () => {
  it('are kept with a note that they are parked, so the next phase starts from real output', () => {
    for (const file of ['incus-list.json', 'vbox-windows.txt']) {
      expect(fs.existsSync(path.join(fixtures, file)), file).toBe(true);
    }
    const readme = fs.readFileSync(path.join(fixtures, 'README.md'), 'utf8');
    expect(readme).toContain('parked for a later phase');
    expect(readme).toContain('captured live 2026-12-01');
    // Nothing in the package reads them yet: a parked backend is detected, never listed.
    for (const file of ['vms.sh', 'vms.ps1', 'detect.sh', 'detect.ps1']) {
      expect(read(file), file).not.toContain('__fixtures__');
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
    expect(doc.creatable).toBe(false);
    expect(doc.access).toBe('');
    expect(doc.host.os).toContain('Debian');
    expect(doc.host.kvm).toBe(true);
    expect(doc.host.cpu_virt).toBe(true);
    expect(doc.host).toHaveProperty('package_manager');
    expect(doc.install_result).toBeNull();
  });

  it('uses the backend it finds, and lets a Proxmox host own libvirt', () => {
    // `qm` only has to exist: a Proxmox host is never asked to list anything, because Bosun does not manage it yet.
    const marker = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'vm-pve-')), 'ran');
    const r = runScript('detect.sh', {}, { virsh: VIRSH_OK, qm: `#!/bin/sh\necho ran >> ${marker}\nexit 0\n` });
    expect(r.status, r.stderr).toBe(0);
    const doc = JSON.parse(r.stdout);
    const byId = Object.fromEntries(doc.backends.map((b: { id: string }) => [b.id, b]));
    expect(byId.libvirt).toMatchObject({ installed: true, usable: false, vm_count: 0, state: 'managed', note: 'Proxmox manages VMs here' });
    expect(byId.proxmox).toMatchObject({ installed: true, usable: false, vm_count: 0, state: 'unsupported' });
    expect(byId.proxmox.note).toBe('Proxmox VE was detected, not supported yet');
    expect(doc.usable).toEqual([]);
    expect(doc.usable_count).toBe(0);
    expect(doc.usable_csv).toBe('');
    expect(doc.creatable).toBe(false);
    // Detection never runs a backend it cannot control.
    expect(fs.existsSync(marker)).toBe(false);
  });

  it('records how libvirt is reached, so later scripts use the same elevation', () => {
    const r = runScript('detect.sh', {}, { ...LIBVIRT_FULL });
    const doc = JSON.parse(r.stdout);
    const libvirt = doc.backends.find((b: { id: string }) => b.id === 'libvirt');
    expect(libvirt).toMatchObject({ installed: true, usable: true, vm_count: 3, state: 'usable' });
    expect(doc.usable_csv).toBe('libvirt');
    expect(doc.creatable).toBe(true);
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

  it('reports Incus next to the lxc installer stub, and runs neither of them', () => {
    const marker = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'vm-stub-')), 'ran');
    const stub = `#!/bin/sh\necho ran > ${marker}\nexec /snap/bin/lxc "$@"\n`;
    const incus = `#!/bin/sh\necho ran > ${marker}\nexit 0\n`;
    const r = runScript('detect.sh', {}, { incus, lxc: stub });
    expect(r.status, r.stderr).toBe(0);
    expect(fs.existsSync(marker)).toBe(false);
    const doc = JSON.parse(r.stdout);
    const byId = Object.fromEntries(doc.backends.map((b: { id: string }) => [b.id, b]));
    expect(byId.incus).toMatchObject({ installed: true, usable: false, state: 'unsupported' });
    expect(byId.incus.note).toContain('detected, not supported yet');
    expect(byId.lxd).toMatchObject({ installed: false, usable: false, state: 'absent' });
    expect(doc.usable_csv).toBe('');
  });

  it('detects VirtualBox without listing its VMs', () => {
    const marker = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'vm-vbox-')), 'ran');
    const r = runScript('detect.sh', {}, { VBoxManage: `#!/bin/sh\necho ran > ${marker}\nexit 0\n` });
    const vbox = JSON.parse(r.stdout).backends.find((b: { id: string }) => b.id === 'virtualbox');
    expect(vbox).toMatchObject({ installed: true, usable: false, vm_count: 0, state: 'unsupported' });
    expect(vbox.note).toBe('VirtualBox was detected, not supported yet');
    expect(JSON.parse(r.stdout).usable_csv).toBe('');
    expect(fs.existsSync(marker)).toBe(false);
  });

  it('counts only the QEMU processes no manager owns', () => {
    // fixture: the shape of `ps -eo pid=,ppid=,args=` on the Ubuntu 24.04 host where a running Incus VM (test-ivm-a) was
    // reported as unmanaged. Replace with the full capture when it is taken.
    //   libvirt names its guest (`-name guest=`); Incus and LXD point their paths at /var/lib/incus, /run/incus,
    //   /var/lib/lxd and /var/snap/lxd; and a QEMU started by incusd/forkexec/libvirtd is theirs by parent alone.
    const ps = `#!/bin/sh
case "$*" in
  *"pid=,comm="*) printf '%s\n' '  900 libvirtd' ' 1500 incusd' ' 1520 forkexec' ' 1700 systemd' ;;
  *) cat '${path.join(fixtures, 'ps-qemu.txt')}' ;;
esac
`;
    const r = runScript('detect.sh', {}, { ps });
    expect(r.status, r.stderr).toBe(0);
    const row = JSON.parse(r.stdout).backends.find((b: { id: string }) => b.id === 'qemu_unmanaged');
    // Only the stand-alone QEMU of the fixture counts: the libvirt VM, the two Incus VMs (one by path, one by parent),
    // the LXD VM (by path), the process that merely mentions qemu-system in its arguments and init/journald do not.
    expect(row).toMatchObject({ installed: true, vm_count: 1, state: 'unmanaged' });
    expect(row.note).toContain('cannot control them');
  });

  it('reports no unmanaged QEMU when every QEMU process has a manager', () => {
    const ps = `#!/bin/sh
case "$*" in
  *"pid=,comm="*) printf '%s\n' ' 1500 incusd' ' 1520 forkexec' ;;
  *) printf '%s\n' ' 1520  1500 /usr/lib/incus/forkexec' ' 1533  1520 /usr/bin/qemu-system-x86_64 -S -name test-ivm-a -m 512' ;;
esac
`;
    const row = JSON.parse(runScript('detect.sh', {}, { ps }).stdout).backends.find((b: { id: string }) => b.id === 'qemu_unmanaged');
    expect(row).toMatchObject({ installed: false, vm_count: 0, state: 'absent' });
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
  it('starts empty for the page default of no usable backends, without calling virsh', () => {
    const marker = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'vm-none-')), 'ran');
    const r = runScript('vms.sh', { backends: 'none', access: '' }, { virsh: `#!/bin/sh\necho ran > ${marker}\nexit 1\n` });
    expect(r.status, r.stderr).toBe(0);
    expect(JSON.parse(r.stdout)).toMatchObject({ vms: [], running: 0, total: 0, backends: [], missing: [] });
    expect(fs.existsSync(marker)).toBe(false);
  });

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
      os: 'org.ubuntu.ubuntu 24.04', kind: 'vm', access: '', dynamic_memory: null,
      nics: [{ id: '52:54:00:AA:BB:CC', name: 'vnet0', mac: '52:54:00:AA:BB:CC', network: 'network=default', label: 'vnet0 (network=default) 52:54:00:AA:BB:CC' }],
      nics_text: '1 adapter', snapshot_count: 2, current_snapshot: 'snap2',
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

  it('lists nothing for a backend that is only detected, and never runs its command', () => {
    const marker = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'vm-parked-')), 'ran');
    const stub = `#!/bin/sh\necho ran >> ${marker}\nexit 0\n`;
    const r = runScript('vms.sh', { backends: 'virtualbox,proxmox,incus,lxd' },
      { VBoxManage: stub, qm: stub, pvesh: stub, incus: stub, lxc: stub });
    expect(r.status, r.stderr).toBe(0);
    const doc = JSON.parse(r.stdout);
    expect(doc.vms).toEqual([]);
    expect(doc.total).toBe(0);
    expect(doc.backends.map((b: { id: string }) => b.id)).toEqual(['virtualbox', 'proxmox', 'incus', 'lxd']);
    for (const b of doc.backends) expect(b, b.id).toMatchObject({ ok: false, note: `${b.name} is not managed by this widget yet` });
    // A backend that is only detected is not a missing one: a rescan would find it exactly the same.
    expect(doc.missing).toEqual([]);
    expect(fs.existsSync(marker)).toBe(false);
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

  it('refuses an id that is not a UUID, without running anything', () => {
    const ids = ['test-nested-a', `${UUID_A} destroy`, '$(reboot)', '100', 'test-ivm-a', '-bad', 'bad name', UUID_A.slice(1)];
    for (const id of ids) {
      const file = calls();
      const r = runScript('control.sh', { backend: 'libvirt', id, op: 'start' }, { virsh: virsh(file) });
      expect(r.status, id).toBe(2);
      expect(r.stdout.trim(), id).toBe('ERROR: invalid VM id');
      expect(fs.existsSync(file), id).toBe(false);
    }
  });

  it('refuses a backend it does not manage and an unknown operation', () => {
    const file = calls();
    // The backends of a later phase, and the Windows backend on Linux, are refused before any command runs.
    for (const backend of ['hyperv', 'proxmox', 'incus', 'lxd', 'virtualbox']) {
      const other = runScript('control.sh', { backend, id: UUID_A, op: 'start' }, { virsh: virsh(file) });
      expect(other.status, backend).toBe(2);
      expect(other.stdout, backend).toContain('unsupported backend');
    }
    const unknown = runScript('control.sh', { backend: 'libvirt', id: UUID_A, op: 'nuke' }, { virsh: virsh(file) });
    expect(unknown.status).toBe(2);
    expect(unknown.stdout).toContain('unknown operation');
    expect(fs.existsSync(file)).toBe(false);
  });

  it('reports what virsh said when the action fails', () => {
    const libvirt = runScript('control.sh', { backend: 'libvirt', id: UUID_A, op: 'start', access: '' },
      { virsh: '#!/bin/sh\necho "error: failed to get domain" >&2\nexit 1\n' });
    expect(libvirt.status).toBe(1);
    expect(libvirt.stdout.trim()).toBe('ERROR: error: failed to get domain');
  });
});

// ---- snapshots ------------------------------------------------------------------------------------------------
const QCOW2_XML = `<domain><devices><disk type='file' device='disk'><driver name='qemu' type='qcow2'/><source file='/var/lib/libvirt/images/web.qcow2'/><target dev='vda' bus='virtio'/></disk></devices></domain>`;
const PFLASH_XML = `<domain><os><loader type='pflash'>/usr/share/OVMF/OVMF_CODE.fd</loader></os><devices><disk type='file' device='disk'><driver name='qemu' type='qcow2'/><source file='/var/lib/libvirt/images/web.qcow2'/><target dev='vda' bus='virtio'/></disk></devices></domain>`;

interface StubSnapshot {
  name: string; desc: string; created: number; parent?: string;
  location?: 'internal' | 'external'; state?: string; current?: boolean; memory?: boolean;
}

/** A stateful virsh stub that follows real virsh's argument rules for the snapshot commands. */
function snapshotVirsh(opts: { version?: string; state?: StubSnapshot[]; domXml?: string; domState?: string; failInternal?: boolean; diskPath?: string;
  /** A revert installs this XML and creates these files (libvirt rebasing the disks onto new overlays), like the live
   *  host, and rewrites the snapshot's own XML with `snapXml` (a file). `snapXmls` seeds stored snapshot XMLs. */
  revert?: { xml: string; files?: string[]; map?: string; snapXml?: string; keepInactive?: boolean };
  domXmlLive?: string;
  changeMediaFail?: boolean;
  snapXmls?: Record<string, string> } = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'vm-snap-'));
  const stateFile = path.join(dir, 'snaps');
  const log = path.join(dir, 'calls');
  const disk = opts.diskPath ?? '/var/lib/libvirt/images/web.qcow2';
  const lines = (opts.state ?? []).map(s => [s.name, s.desc, String(s.created), s.parent ?? '', s.location ?? 'internal',
    s.state ?? 'shutoff', s.current ? 'yes' : 'no', s.memory === false ? 'false' : 'true'].join('|'));
  fs.writeFileSync(stateFile, lines.length ? `${lines.join('\n')}\n` : '');
  const domXml = opts.domXml ?? QCOW2_XML;
  const domState = opts.domState ?? 'running';
  const snapState = /shut|off/i.test(domState) ? 'shutoff' : (/paused/i.test(domState) ? 'paused' : 'running');
  const domXmlFile = path.join(dir, 'dom.xml');
  const domStateFile = path.join(dir, 'domstate');
  fs.writeFileSync(domXmlFile, domXml);
  fs.writeFileSync(domStateFile, domState);
  const revertXml = opts.revert?.xml ?? '';
  const revertFiles = (opts.revert?.files ?? []).join('\n');
  const revertMap = opts.revert?.map ?? '';
  const revertSnapXml = opts.revert?.snapXml ?? '';
  const keepInactive = opts.revert?.keepInactive ? 'yes' : 'no';
  const domXmlLiveFile = path.join(dir, 'dom-live.xml');
  fs.writeFileSync(domXmlLiveFile, opts.domXmlLive ?? opts.domXml ?? '');
  const snapDir = path.join(dir, 'snapxml');
  fs.mkdirSync(snapDir, { recursive: true });
  for (const [name, xml] of Object.entries(opts.snapXmls ?? {})) fs.writeFileSync(path.join(snapDir, `${name}.xml`), xml);
  const body = `#!/bin/sh
STATE='${stateFile}'
LOG='${log}'
DISK='${disk}'
DISKBASE='${disk.replace(/\.qcow2$/, '')}'
DOMXML='${domXmlFile}'
DOMLIVE='${domXmlLiveFile}'
DOMSTATE='${domStateFile}'
SNAPDIR='${snapDir}'
echo "virsh $*" >> "$LOG"
if [ "$1" = "-c" ]; then shift 2; fi
cmd=$1
shift
case "$cmd" in
  --version) echo "${opts.version ?? '10.0.0'}"; exit 0 ;;
  list)
    case "$*" in
      *--uuid*) printf '${UUID_A} web\\n'; exit 0 ;;
      *) printf ' Id Name\\n---\\n 1 web\\n'; exit 0 ;;
    esac ;;
  snapshot-list)
    tree=false; name=false
    for a in "$@"; do
      case "$a" in --tree) tree=true ;; --name) name=true ;; esac
    done
    if [ "$tree" = true ] && [ "$name" = true ]; then
      echo "error: Options --tree and --name are mutually exclusive" >&2
      exit 1
    fi
    if [ "$name" = true ]; then awk -F'|' '{ print $1 }' "$STATE"; exit 0; fi
    if [ "$tree" = true ]; then
      awk -F'|' '
        { parent[$1] = $4; names[++n] = $1 }
        END { for (i = 1; i <= n; i++) if (parent[names[i]] == "") { print names[i]; walk(names[i], "") } }
        function walk(p, indent,    i, first) {
          first = 1
          for (i = 1; i <= n; i++) if (parent[names[i]] == p) {
            if (first) { print indent "  |"; print indent "  +- " names[i]; first = 0 }
            else print indent "  +- " names[i]
            walk(names[i], indent "  ")
          }
        }' "$STATE"
      exit 0
    fi
    printf ' Name                 Parent\\n'
    awk -F'|' '{ printf " %s %s\\n", $1, ($4 == "" ? "-" : $4) }' "$STATE"
    exit 0 ;;
  snapshot-current)
    id=''
    for a in "$@"; do [ "$a" = "--name" ] || id=$a; done
    awk -F'|' -v i="$id" '$7 == "yes" { print $1; exit }' "$STATE"
    exit 0 ;;
  snapshot-info)
    id=$1; name=$2
    awk -F'|' -v n="$name" '$1 == n { printf "Name: %s\\nCurrent: %s\\nState: %s\\nLocation: %s\\nParent: %s\\nChildren: 0\\n", $1, $7, $6, $5, ($4 == "" ? "--" : $4); exit }' "$STATE"
    exit 0 ;;
  snapshot-dumpxml)
    id=$1; name=$2
    if [ -f "$SNAPDIR/$name.xml" ]; then cat "$SNAPDIR/$name.xml"; exit 0; fi
    awk -F'|' -v n="$name" -v disk="$DISK" -v base="$DISKBASE" '$1 == n {
      printf "<domainsnapshot>\\n<name>%s</name>\\n<description>%s</description>\\n<creationTime>%s</creationTime>\\n", $1, $2, $3
      if ($4 != "") printf "<parent>\\n<name>%s</name>\\n</parent>\\n", $4
      if ($8 == "true" && $5 == "external") printf "<memory snapshot=\\047external\\047 file=\\047%s.%s.mem\\047/>\\n", base, $1
      else if ($8 == "true") printf "<memory snapshot=\\047internal\\047/>\\n"
      else printf "<memory snapshot=\\047no\\047/>\\n"
      if ($5 == "external") printf "<disks>\\n<disk type=\\047file\\047 device=\\047disk\\047><source file=\\047%s.%s.qcow2\\047/></disk>\\n</disks>\\n", base, $1
      else printf "<disks>\\n<disk type=\\047file\\047 device=\\047disk\\047><source file=\\047%s\\047/></disk>\\n</disks>\\n", disk
      printf "</domainsnapshot>\\n"; exit
    }' "$STATE"
    exit 0 ;;
  snapshot-delete)
    id=$1; name=$2
    awk -F'|' -v n="$name" '$1 != n' "$STATE" > "$STATE.tmp"; mv "$STATE.tmp" "$STATE"
    exit 0 ;;
  snapshot-create-as)
    id=$1; name=$2; desc=$3
    disk_only=false; memspec=false; external=false
    for a in "$@"; do
      case "$a" in --disk-only) disk_only=true ;; --memspec*) memspec=true ;; *snapshot=external*) external=true ;; esac
    done
    if [ "$disk_only" = true ] && [ "$memspec" = true ]; then
      echo "XML error: memory state cannot be saved with offline or disk-only snapshot" >&2
      exit 1
    fi
    loc=internal; [ "$external" = true ] && loc=external
    if [ "$loc" = internal ] && [ "${opts.failInternal ? 'true' : 'false'}" = true ]; then
      echo "unsupported configuration: internal snapshot for domain with pflash firmware is not supported" >&2
      exit 1
    fi
    mem=false; [ "$memspec" = true ] && mem=true
    printf '%s|%s|%s||%s|${snapState}|no|%s\\n' "$name" "$desc" "$(date +%s)" "$loc" "$mem" >> "$STATE"
    exit 0 ;;
  snapshot-create)
    xml=$2
    cat "$xml" >> "$LOG"
    # Real libvirt rejects malformed XML; the tag-stack check catches a rewrite that left a stray closing tag.
    awk '
      {
        line = $0
        while (match(line, /<\\/?[A-Za-z][^>]*>/)) {
          tag = substr(line, RSTART, RLENGTH); line = substr(line, RSTART + RLENGTH)
          if (tag ~ /^<\\//) {
            name = tag; sub(/^<\\//, "", name); sub(/>.*/, "", name)
            if (n == 0 || stack[n] != name) { print "unexpected " tag; exit 1 }
            n--
          } else if (tag !~ /\\/>$/) {
            name = tag; sub(/^</, "", name); sub(/[ \\t>].*/, "", name); stack[++n] = name
          }
        }
      }
      END { if (n != 0) { print "unclosed <" stack[n] ">"; exit 1 } }
    ' "$xml" || { echo 'XML error: malformed snapshot XML' >&2; exit 1; }
    name=$(awk -F'<name>' '{ if (NF > 1) { split($2, a, "</name>"); print a[1]; exit } }' "$xml")
    desc=$(sed -n 's:.*<description>\\([^<]*\\)</description>.*:\\1:p' "$xml" | head -n 1)
    parent=$(sed -n '/<parent>/,/<\\/parent>/s:.*<name>\\([^<]*\\)</name>.*:\\1:p' "$xml" | head -n 1)
    cur=no; for a in "$@"; do [ "$a" = "--current" ] && cur=yes; done
    now=$(date +%s)
    cp "$xml" "$SNAPDIR/$name.xml"
    awk -F'|' -v n="$name" -v d="$desc" -v p="$parent" -v c="$cur" -v now="$now" '
      BEGIN { OFS="|"; found=0 }
      $1 == n { $2=d; $4=p; $7=c; print; found=1; next }
      { print }
      END { if (!found) print n,d,now,p,"internal","shutoff",c,"true" }
    ' "$STATE" > "$STATE.tmp"; mv "$STATE.tmp" "$STATE"
    exit 0 ;;
  snapshot-revert)
    if [ -n '${revertXml}' ]; then
      name=$2
      if [ '${keepInactive}' = yes ]; then cat '${revertXml}' > "$DOMLIVE"; else cat '${revertXml}' > "$DOMXML"; fi
      ${revertFiles ? revertFiles.split('\n').map(f => `[ -e '${f}' ] || : > '${f}'`).join('\n      ') : ':'}
      ${revertMap ? `cat '${revertMap}' >> '${path.join(dir, 'revert.map')}'` : ':'}
      ${revertSnapXml ? `cat '${revertSnapXml}' > "$SNAPDIR/$name.xml"` : ':'}
    fi
    exit 0 ;;
  update-device) exit 0 ;;
  change-media) exit ${opts.changeMediaFail ? 1 : 0} ;;
  domname) echo web; exit 0 ;;
  domstate) cat "$DOMSTATE"; exit 0 ;;
  dumpxml)
    case "$*" in *--inactive*) cat "$DOMXML" ;; *) cat "$DOMLIVE" ;; esac
    exit 0 ;;
  define) cat "$1" > "$DOMXML"; exit 0 ;;
  destroy) echo 'shut off' > "$DOMSTATE"; exit 0 ;;
esac
exit 1
`;
  return { stub: body, log, stateFile, domXmlFile, domStateFile, snapDir };
}

/** A stateful external-snapshot chain: each create adds an overlay whose file names its backing, as qemu-img sees it. */
function chainVirsh(disk: string, initial: string[] = []) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'vm-chain-'));
  const stateFile = path.join(dir, 'state');
  const domainFile = path.join(dir, 'domain');
  const domStateFile = path.join(dir, 'domstate');
  const log = path.join(dir, 'calls');
  fs.writeFileSync(disk, '');
  fs.writeFileSync(domainFile, disk);
  fs.writeFileSync(domStateFile, 'shut off');
  fs.writeFileSync(stateFile, initial.length ? initial.join('\n') + '\n' : '');
  const qemu = `#!/bin/sh
file=''
for a in "$@"; do file=$a; done
if [ ! -f "$file" ]; then echo "Could not open '$file': No such file or directory" >&2; exit 1; fi
while [ -n "$file" ]; do
  printf 'image: %s\n' "$file"
  [ -f "$file" ] || { echo "Could not open backing file '$file'" >&2; exit 1; }
  file=$(cat "$file" 2>/dev/null)
done
exit 0
`;
  const body = `#!/bin/sh
STATE='${stateFile}'
DOMAIN='${domainFile}'
DOMSTATE='${domStateFile}'
LOG='${log}'
echo "virsh $*" >> "$LOG"
if [ "$1" = "-c" ]; then shift 2; fi
cmd=$1
shift
case "$cmd" in
  --version) echo '10.0.0'; exit 0 ;;
  list) printf ' Id   Name\\n----\\n 1    pr149-lv\\n'; exit 0 ;;
  domname) echo pr149-lv; exit 0 ;;
  domstate) cat "$DOMSTATE"; exit 0 ;;
  dumpxml)
    active=$(cat "$DOMAIN")
    cat <<XML
<domain type='kvm'>
  <os><loader type='pflash'>/usr/share/OVMF/OVMF_CODE.fd</loader></os>
  <devices>
    <disk type='file' device='disk'><driver name='qemu' type='qcow2'/><source file='$active'/><target dev='vda'/></disk>
  </devices>
</domain>
XML
    exit 0 ;;
  snapshot-list)
    awk -F'|' '{ print $1 }' "$STATE"; exit 0 ;;
  snapshot-current)
    id=''
    for a in "$@"; do [ "$a" = "--name" ] || id=$a; done
    awk -F'|' '$7 == "yes" { print $1; exit }' "$STATE"; exit 0 ;;
  snapshot-info)
    id=$1; name=$2
    awk -F'|' -v n="$name" '$1 == n { printf "Name: %s\\nCurrent: %s\\nState: %s\\nLocation: %s\\nParent: %s\\nChildren: 0\\n", $1, $7, $6, $5, ($4 == "" ? "--" : $4); exit }' "$STATE"
    exit 0 ;;
  snapshot-dumpxml)
    id=$1; name=$2
    awk -F'|' -v n="$name" '$1 == n {
      printf "<domainsnapshot>\\n<name>%s</name>\\n<description>%s</description>\\n<creationTime>%s</creationTime>\\n", $1, $2, $3
      if ($4 != "") printf "<parent>\\n<name>%s</name>\\n</parent>\\n", $4
      if ($8 == "true") printf "<memory snapshot=\\047external\\047 file=\\047%s\\047/>\\n", $10
      else printf "<memory snapshot=\\047no\\047/>\\n"
      saved = $11; if (saved == "") saved = $9
      printf "<domain type=\\047kvm\\047>\\n<devices>\\n<disk type=\\047file\\047 device=\\047disk\\047><source file=\\047%s\\047/></disk>\\n</devices>\\n</domain>\\n", saved
      printf "<disks>\\n<disk type=\\047file\\047 device=\\047disk\\047><source file=\\047%s\\047/></disk>\\n</disks>\\n</domainsnapshot>\\n", $9
      exit
    }' "$STATE"
    exit 0 ;;
  snapshot-create-as)
    id=$1; name=$2; desc=$3; shift 3
    _overlay=''; _mem=''
    while [ $# -gt 0 ]; do
      case "$1" in
        --diskspec) shift; _spec=$1; case "$_spec" in *file=*) _overlay=$(printf '%s' "$_spec" | sed 's/.*file=//; s/,snapshot=.*//') ;; esac ;;
        --memspec) shift; _spec=$1; case "$_spec" in *file=*) _mem=$(printf '%s' "$_spec" | sed 's/.*file=//; s/,snapshot=.*//') ;; esac ;;
      esac
      shift
    done
    active=$(cat "$DOMAIN")
    parent=$(awk -F'|' '$7 == "yes" { print $1; exit }' "$STATE")
    [ -n "$_overlay" ] || _overlay="$active.$name.qcow2"
    printf '%s\\n' "$active" > "$_overlay"
    [ -n "$_mem" ] && : > "$_mem"
    printf '%s\\n' "$_overlay" > "$DOMAIN"
    awk -F'|' 'BEGIN { OFS="|" } { $7="no"; print }' "$STATE" > "$STATE.tmp"; mv "$STATE.tmp" "$STATE"
    _state=shutoff
    case "$(cat "$DOMSTATE")" in *running*) _state=running ;; *paused*) _state=paused ;; esac
    _memory=false; [ -n "$_mem" ] && _memory=true
    printf '%s|%s|%s|%s|external|%s|yes|%s|%s|%s|%s\\n' "$name" "$desc" "$(date +%s)" "$parent" "$_state" "$_memory" "$_overlay" "$_mem" "$active" >> "$STATE"
    exit 0 ;;
  snapshot-revert)
    id=$1; name=$2
    source=$(awk -F'|' -v n="$name" '$1 == n { print ($11 != "" ? $11 : $9); exit }' "$STATE")
    [ -n "$source" ] && printf '%s\\n' "$source" > "$DOMAIN"
    awk -F'|' -v n="$name" 'BEGIN { OFS="|" } { $7=($1 == n ? "yes" : "no"); print }' "$STATE" > "$STATE.tmp"; mv "$STATE.tmp" "$STATE"
    exit 0 ;;
  snapshot-create)
    xml=$2; name=$(sed -n 's:.*<name>\\(.*\\)</name>.*:\\1:p' "$xml" | head -n 1)
    desc=$(sed -n 's:.*<description>\\(.*\\)</description>.*:\\1:p' "$xml" | head -n 1)
    parent=$(sed -n '/<parent>/,/<\\/parent>/s:.*<name>\\(.*\\)</name>.*:\\1:p' "$xml" | head -n 1)
    source=$(sed -n '/<disks>/,/<\\/disks>/s/.*<source file='\\([^']*\\)'.*/\\1/p' "$xml" | head -n 1)
    saved=$(sed -n '/<domain[ >]/,/<\\/domain>/s/.*<source file='\\([^']*\\)'.*/\\1/p' "$xml" | head -n 1)
    [ -n "$source" ] || source=$(sed -n "s/.*<source file='\\([^']*\\)'.*/\\1/p" "$xml" | head -n 1)
    [ -n "$saved" ] || saved=$source
    cur=no; for a in "$@"; do [ "$a" = "--current" ] && cur=yes; done
    awk -F'|' 'BEGIN { OFS="|" } { $7="no"; print }' "$STATE" > "$STATE.tmp"; mv "$STATE.tmp" "$STATE"
    awk -F'|' -v n="$name" -v d="$desc" -v p="$parent" -v c="$cur" -v src="$source" -v saved="$saved" -v now=$(date +%s) '
      BEGIN { OFS="|"; found=0 }
      $1 == n { $2=d; $4=p; $7=c; if (src != "") $9=src; if (saved != "") $11=saved; print; found=1; next }
      { print }
      END { if (!found) print n,d,now,p,"external","shutoff",c,"false",src,"",saved }
    ' "$STATE" > "$STATE.tmp"; mv "$STATE.tmp" "$STATE"
    exit 0 ;;
  snapshot-delete)
    id=$1; name=$2; metadata=false
    for a in "$@"; do [ "$a" = "--metadata" ] && metadata=true; done
    if [ "$metadata" = false ]; then
      src=$(awk -F'|' -v n="$name" '$1 == n { print $9; exit }' "$STATE")
      mem=$(awk -F'|' -v n="$name" '$1 == n { print $10; exit }' "$STATE")
      [ -n "$src" ] && rm -f "$src"
      [ -n "$mem" ] && rm -f "$mem"
    fi
    awk -F'|' -v n="$name" '$1 != n' "$STATE" > "$STATE.tmp"; mv "$STATE.tmp" "$STATE"
    exit 0 ;;
  destroy) exit 0 ;;
esac
exit 1
`;
  return { stub: body, log, stateFile, domainFile, domStateFile, qemu, dir };
}

describe('vm snapshots (libvirt)', () => {
  it('lists snapshots with their description, creation time, parent, current marker and memory', () => {
    const { stub } = snapshotVirsh({ state: [
      { name: 'snap1', desc: 'bosun: before upgrade', created: 1700000000, location: 'internal', state: 'running', memory: true },
      { name: 'snap2', desc: 'manual', created: 1700000100, parent: 'snap1', location: 'external', state: 'shutoff', current: true, memory: false },
    ] });
    const r = runScript('snapshots.sh', { backend: 'libvirt', id: UUID_A, access: '' }, { virsh: stub });
    expect(r.status, r.stderr).toBe(0);
    const doc = JSON.parse(r.stdout);
    expect(doc.rows).toHaveLength(2);
    expect(doc.rows[0]).toMatchObject({
      name: 'snap1', description: 'before upgrade', parent: '', is_current: false, has_memory: true,
      state: 'running', kind: 'internal', created_by_bosun: true, current_text: '', memory_text: 'memory',
    });
    expect(doc.rows[0].created_at).toMatch(/^2023-11-14T/);
    expect(doc.rows[1]).toMatchObject({
      name: 'snap2', description: 'manual', parent: 'snap1', is_current: true, has_memory: false,
      state: 'off', kind: 'external', created_by_bosun: false, current_text: 'current',
    });
    expect(doc.vm).toMatchObject({ id: UUID_A, name: 'web', state: 'running', snapshot_count: 2, current_snapshot: 'snap2' });
  });

  it('lists every VM of the usable backends without pretending to be one VM', () => {
    const { stub } = snapshotVirsh({ state: [
      { name: 'snap1', desc: 'bosun: before', created: 100, location: 'internal' },
    ] });
    const r = runScript('snapshots.sh', { backends: 'libvirt', access: '' }, { virsh: stub });
    expect(r.status, r.stderr).toBe(0);
    const doc = JSON.parse(r.stdout);
    expect(doc.vm).toBeNull();
    expect(doc.vms).toHaveLength(1);
    expect(doc.vms[0]).toMatchObject({ id: UUID_A, name: 'web', snapshot_count: 1 });
    expect(doc.rows).toHaveLength(1);
  });

  it('marks a disk-snapshot row as not revertible and explains why', () => {
    const { stub } = snapshotVirsh({ state: [
      { name: 'disk', desc: 'bosun: running', created: 100, location: 'external', state: 'disk-snapshot' },
    ] });
    const r = runScript('snapshots.sh', { backend: 'libvirt', id: UUID_A, access: '' }, { virsh: stub });
    expect(r.status, r.stderr).toBe(0);
    const doc = JSON.parse(r.stdout);
    expect(doc.rows[0]).toMatchObject({
      state: 'disk only (running)', revertible: false,
      revert_text: 'No: disk-only snapshot of a running VM',
    });
    const revert = runScript('snapshot-revert.sh', {
      backend: 'libvirt', id: UUID_A, snapshot: 'disk', start_after: 'as-taken', access: '',
    }, { virsh: stub });
    expect(revert.status).toBe(1);
    expect(revert.stdout).toContain('disk-only snapshot of a running VM');
    expect(revert.stdout).not.toContain('snapshot-revert');
  });

  it('creates an internal snapshot for a qcow2 disk, with memory for a running VM', () => {
    const { stub, log } = snapshotVirsh();
    const r = runScript('snapshot-create.sh', {
      backend: 'libvirt', id: UUID_A, name: 'test1', description: 'before', memory: 'true', keep_last: '', access: '',
    }, { virsh: stub });
    expect(r.status, r.stderr).toBe(0);
    expect(r.stdout).toContain('internal, with memory');
    const text = fs.readFileSync(log, 'utf8');
    expect(text).toContain(`snapshot-create-as ${UUID_A} test1 bosun: before`);
    expect(text).not.toContain('--disk-only');
  });

  it('uses an external snapshot for a pflash domain without trying an internal one', () => {
    const { stub, log } = snapshotVirsh({ domXml: PFLASH_XML });
    const r = runScript('snapshot-create.sh', {
      backend: 'libvirt', id: UUID_A, name: 'test2', description: 'before', memory: 'true', keep_last: '', access: '',
    }, { virsh: stub });
    expect(r.status, r.stderr).toBe(0);
    expect(r.stdout).toContain('external');
    expect(r.stdout).toContain('UEFI/pflash');
    const creates = fs.readFileSync(log, 'utf8').split('\n').filter(l => l.includes('snapshot-create-as'));
    expect(creates).toHaveLength(1);
    expect(creates[0]).not.toContain('--disk-only');
    expect(creates[0]).not.toContain('--atomic');
    expect(creates[0]).toContain('--diskspec vda,file=/var/lib/libvirt/images/web.test2.qcow2,snapshot=external');
    expect(creates[0]).toContain('--memspec file=/var/lib/libvirt/images/web.test2.mem,snapshot=external');
  });

  it('keeps a cdrom out of the snapshot and names the disk overlay <vdisk>.<snapshot>.qcow2', () => {
    const cdromXml = `<domain><os><loader type='pflash'>/usr/share/OVMF/OVMF_CODE.fd</loader></os><devices>
      <disk type='file' device='disk'><driver name='qemu' type='qcow2'/><source file='/var/lib/libvirt/images/vdisk1.qcow2'/><target dev='vda' bus='virtio'/></disk>
      <disk type='file' device='cdrom'><driver name='qemu' type='raw'/><source file='/mnt/user/isos/alpine-virt.iso'/><target dev='sda' bus='sata'/><readonly/></disk>
    </devices></domain>`;
    const { stub, log } = snapshotVirsh({ domXml: cdromXml, diskPath: '/var/lib/libvirt/images/vdisk1.qcow2' });
    const r = runScript('snapshot-create.sh', {
      backend: 'libvirt', id: UUID_A, name: 'snap1', description: '', memory: 'true', keep_last: '', access: '',
    }, { virsh: stub });
    expect(r.status, r.stderr).toBe(0);
    const creates = fs.readFileSync(log, 'utf8').split('\n').filter(l => l.includes('snapshot-create-as'));
    expect(creates).toHaveLength(1);
    expect(creates[0]).toContain('--diskspec vda,file=/var/lib/libvirt/images/vdisk1.snap1.qcow2,snapshot=external');
    expect(creates[0]).toContain('--diskspec sda,snapshot=no');
    expect(creates[0]).not.toContain('sda,file=');
    expect(creates[0]).toContain('--memspec file=/var/lib/libvirt/images/vdisk1.snap1.mem,snapshot=external');
  });

  it('gives the overlays it creates on Unraid to root:users mode 0660, and nothing off Unraid', () => {
    const unraid = unraidRoot();
    const ownerStubs = (root: string) => ({
      chown: `#!/bin/sh\nprintf '%s\\n' "$*" >> "${root}/chown.log"\n`,
      chmod: `#!/bin/sh\nprintf '%s\\n' "$*" >> "${root}/chmod.log"\n`,
    });
    const { stub } = snapshotVirsh({ domXml: PFLASH_XML });
    const r = runScript('snapshot-create.sh', {
      backend: 'libvirt', id: UUID_A, name: 's1', description: '', memory: 'true', keep_last: '', access: '',
    }, { virsh: stub, ...ownerStubs(unraid.root) }, { BOSUN_TEST_ROOT: unraid.root });
    expect(r.status, r.stderr).toBe(0);
    const chown = fs.readFileSync(path.join(unraid.root, 'chown.log'), 'utf8').trim().split('\n');
    expect(chown).toEqual([
      'root:users /var/lib/libvirt/images/web.s1.qcow2',
      'root:users /var/lib/libvirt/images/web.s1.mem',
    ]);
    const chmod = fs.readFileSync(path.join(unraid.root, 'chmod.log'), 'utf8').trim().split('\n');
    expect(chmod).toEqual([
      '0660 /var/lib/libvirt/images/web.s1.qcow2',
      '0660 /var/lib/libvirt/images/web.s1.mem',
    ]);

    const plain = snapshotVirsh({ domXml: PFLASH_XML });
    const off = runScript('snapshot-create.sh', {
      backend: 'libvirt', id: UUID_A, name: 's2', description: '', memory: 'true', keep_last: '', access: '',
    }, { virsh: plain.stub, ...ownerStubs(unraid.root) });
    expect(off.status, off.stderr).toBe(0);
    expect(fs.readFileSync(path.join(unraid.root, 'chown.log'), 'utf8')).not.toContain('web.s2');
  });

  it('gives the overlay a revert creates on Unraid to root:users mode 0660', () => {
    const unraid = unraidRoot();
    const { stub } = snapshotVirsh({ state: [
      { name: 'snap1', desc: 'bosun: x', created: 100, location: 'external', state: 'shutoff' },
    ] });
    const r = runScript('snapshot-revert.sh', {
      backend: 'libvirt', id: UUID_A, snapshot: 'snap1', start_after: 'as-taken', access: '',
    }, {
      virsh: stub, 'qemu-img': QEMU_IMG_OK,
      chown: `#!/bin/sh\nprintf '%s\\n' "$*" >> "${unraid.root}/chown.log"\n`,
      chmod: `#!/bin/sh\nprintf '%s\\n' "$*" >> "${unraid.root}/chmod.log"\n`,
    }, { BOSUN_TEST_ROOT: unraid.root });
    expect(r.status, r.stderr).toBe(0);
    expect(fs.readFileSync(path.join(unraid.root, 'chown.log'), 'utf8')).toContain('root:users /var/lib/libvirt/images/web.qcow2');
    expect(fs.readFileSync(path.join(unraid.root, 'chmod.log'), 'utf8')).toContain('0660 /var/lib/libvirt/images/web.qcow2');
  });

  // qemu-img that follows a file's content as its backing file, so the fake chain looks like a real one.
  const chainQemuImg = `#!/bin/sh
file=''
for a in "$@"; do case "$a" in -U|--backing-chain|-*) ;; *) file=$a ;; esac; done
[ -n "$file" ] || exit 1
[ -f "$file" ] || { echo "Could not open '$file': No such file or directory" >&2; exit 1; }
while [ -n "$file" ]; do
  printf 'image: %s\\nfile format: qcow2\\n' "$file"
  file=$(cat "$file" 2>/dev/null)
done
exit 0
`;

  /** The live defect: a revert rebases the cdrom onto a new overlay and names the disk overlay with a bare timestamp. */
  const REAL_STAT = spawnSync('sh', ['-c', 'command -v stat'], { encoding: 'utf8' }).stdout.trim();
  /** libvirt's overlays are root's; the harness runs unprivileged, so report uid 0 and use the real stat otherwise. */
  const rootStat = `#!/bin/sh\ncase "$*" in *%u*) echo 0 ;; *) exec ${REAL_STAT} "$@" ;; esac\n`;
  const revertScenario = (startAfter: string, opts: { keepInactive?: boolean; changeMediaFail?: boolean; hardLink?: string } = {}) => {
    const unraid = unraidRoot();
    const isoDir = path.join(unraid.root, 'mnt/user/isos');
    const vmdir = path.join(unraid.root, 'mnt/user/domains/vt3');
    fs.mkdirSync(isoDir, { recursive: true });
    fs.mkdirSync(vmdir, { recursive: true });
    const iso = path.join(isoDir, 'alpine-virt.iso');
    const base = path.join(vmdir, 'vdisk1.qcow2');
    const snapOverlay = path.join(vmdir, 'vdisk1.s1.qcow2');
    const bare = path.join(vmdir, 'vdisk1.1797488103');
    const stray = path.join(isoDir, 'alpine-virt.1797488103');
    fs.writeFileSync(iso, 'iso');
    fs.writeFileSync(base, '');
    fs.writeFileSync(snapOverlay, base);
    fs.writeFileSync(bare, snapOverlay);
    fs.writeFileSync(stray, iso);
    const sibling = opts.hardLink ? path.join(vmdir, opts.hardLink) : '';
    if (sibling) fs.linkSync(bare, sibling);
    const before = `<domain><devices><disk type='file' device='disk'><driver name='qemu' type='qcow2'/><source file='${snapOverlay}'/><target dev='vda' bus='virtio'/></disk><disk type='file' device='cdrom'><driver name='qemu' type='raw'/><source file='${iso}'/><target dev='sda' bus='sata'/><readonly/></disk></devices></domain>`;
    const after = `<domain><devices><disk type='file' device='disk'><driver name='qemu' type='qcow2'/><source file='${bare}'/><target dev='vda' bus='virtio'/></disk><disk type='file' device='cdrom'><driver name='qemu' type='qcow2'/><source file='${stray}'/><target dev='sda' bus='sata'/><readonly/><backingStore type='file'><format type='qcow2'/><source file='${iso}'/></backingStore></disk></devices></domain>`;
    const afterFile = path.join(unraid.root, 'after.xml');
    fs.writeFileSync(afterFile, after);
    // What real libvirt writes into the snapshot after the revert: an external overlay entry for every drive, cdrom
    // included, and the saved domain still naming the ISO.
    const snapAfter = `<domainsnapshot><name>s1</name><description>bosun: x</description><creationTime>100</creationTime><disks>
<disk name='vda' snapshot='external' type='file'>
<driver type='qcow2'/>
<source file='${bare}'/>
</disk>
<disk name='sda' snapshot='external' type='file'>
<driver type='qcow2'/>
<source file='${stray}'/>
</disk>
</disks><domain><devices><disk type='file' device='disk'><driver name='qemu' type='qcow2'/><source file='${snapOverlay}'/><target dev='vda' bus='virtio'/></disk><disk type='file' device='cdrom'><driver name='qemu' type='raw'/><source file='${iso}'/><target dev='sda' bus='sata'/><readonly/></disk></devices></domain></domainsnapshot>`;
    const snapAfterFile = path.join(unraid.root, 'snap-after.xml');
    fs.writeFileSync(snapAfterFile, snapAfter);
    const { stub, domXmlFile, snapDir } = snapshotVirsh({
      domXml: before, domState: 'running', diskPath: base,
      domXmlLive: opts.keepInactive ? after : undefined,
      changeMediaFail: opts.changeMediaFail,
      revert: { xml: afterFile, files: [bare, stray], snapXml: snapAfterFile, keepInactive: opts.keepInactive },
      state: [{ name: 's1', desc: 'bosun: x', created: 100, location: 'external', state: 'running' }],
    });
    const r = runScript('snapshot-revert.sh', {
      backend: 'libvirt', id: UUID_A, snapshot: 's1', start_after: startAfter, access: '',
    }, {
      virsh: stub, 'qemu-img': chainQemuImg,
      chown: `#!/bin/sh\nprintf '%s\\n' "$*" >> "${unraid.root}/chown.log"\n`,
      chmod: `#!/bin/sh\nprintf '%s\\n' "$*" >> "${unraid.root}/chmod.log"\n`,
      stat: rootStat,
    }, { BOSUN_TEST_ROOT: unraid.root });
    return { unraid, iso, base, snapOverlay, bare, stray, sibling, renamed: path.join(vmdir, 'vdisk1.s1.2.qcow2'), domXmlFile, snapDir, r };
  };

  it('puts the cdrom back on its ISO after a revert, drops the stray overlay, and keeps libvirt\'s disk name while running', () => {
    const sc = revertScenario('as-taken');
    expect(sc.r.status, sc.r.stderr).toBe(0);
    const xml = fs.readFileSync(sc.domXmlFile, 'utf8');
    expect(xml).toContain(`<source file='${sc.iso}'/>`);
    expect(xml).not.toContain(sc.stray);
    const cdrom = xml.slice(xml.indexOf("device='cdrom'"));
    expect(cdrom.slice(0, cdrom.indexOf('</disk>'))).not.toContain('<backingStore');
    expect(cdrom.slice(0, 300)).toContain("type='raw'");
    expect(fs.existsSync(sc.stray)).toBe(false);
    expect(fs.existsSync(sc.iso)).toBe(true);
    // The VM is running, so the overlay is named through a hard link (the running qemu keeps the old path) and the
    // definition points at the .qcow2 name.
    expect(xml).toContain(`<source file='${sc.renamed}'/>`);
    expect(fs.statSync(sc.renamed).ino).toBe(fs.statSync(sc.bare).ino);
    expect(fs.readFileSync(path.join(sc.unraid.root, 'chmod.log'), 'utf8')).toContain(`0660 ${sc.renamed}`);
    // The live device was updated from the element captured before the revert, and the snapshot's own disk list is back
    // to snapshot='no' (the next revert starts clean).
    const calls = fs.readFileSync(path.join(sc.snapDir, '..', 'calls'), 'utf8');
    expect(calls).toContain(`change-media ${UUID_A} sda ${sc.iso}`);
    expect(calls).toContain('--update --live --config');
    const snap = fs.readFileSync(path.join(sc.snapDir, 's1.xml'), 'utf8');
    expect(snap).toContain("<disk name='sda' snapshot='no'/>");
    expect(snap).not.toContain(sc.stray);
    // The snapshot's own disk list points at the renamed overlay, so the next revert finds its source.
    expect(snap).toContain(sc.renamed);
  });

  it('repairs a drive libvirt rebased only in the live device, leaving the persistent definition alone', () => {
    const sc = revertScenario('as-taken', { keepInactive: true });
    expect(sc.r.status, sc.r.stderr).toBe(0);
    expect(fs.readFileSync(sc.domXmlFile, 'utf8')).toContain(`<source file='${sc.iso}'/>`);
    const calls = fs.readFileSync(path.join(sc.snapDir, '..', 'calls'), 'utf8');
    expect(calls).toContain(`change-media ${UUID_A} sda ${sc.iso}`);
    expect(fs.existsSync(sc.stray)).toBe(false);
    expect(fs.readFileSync(path.join(sc.snapDir, 's1.xml'), 'utf8')).toContain("<disk name='sda' snapshot='no'/>");
  });

  it('renames the overlay a revert made to <vdisk>.<snapshot>.qcow2 when the VM ends shut off', () => {
    // A bare name a previous running revert left as a hard link is the same file: it goes with the rename.
    const sc = revertScenario('off', { hardLink: 'vdisk1.1700000000' });
    expect(sc.r.status, sc.r.stderr).toBe(0);
    const xml = fs.readFileSync(sc.domXmlFile, 'utf8');
    expect(xml).toContain(`<source file='${sc.renamed}'/>`);
    expect(xml).toContain(`<source file='${sc.iso}'/>`);
    expect(fs.existsSync(sc.renamed)).toBe(true);
    expect(fs.existsSync(sc.bare)).toBe(false);
    expect(fs.existsSync(sc.sibling)).toBe(false);
    expect(fs.existsSync(sc.stray)).toBe(false);
    expect(fs.readFileSync(path.join(sc.unraid.root, 'chmod.log'), 'utf8')).toContain(`0660 ${sc.renamed}`);
    expect(sc.r.stdout).toContain('The VM was powered off.');
    expect(sc.r.stdout).toContain('Removed the stray overlay the revert made.');
  });

  it('says so when the live cdrom cannot be changed, still fixes the definition and keeps the overlay', () => {
    const sc = revertScenario('as-taken', { changeMediaFail: true });
    expect(sc.r.status, sc.r.stderr).toBe(0);
    expect(sc.r.stdout).toContain('The live device of sda could not be changed; the definition was updated.');
    expect(fs.readFileSync(sc.domXmlFile, 'utf8')).toContain(`<source file='${sc.iso}'/>`);
    expect(fs.existsSync(sc.stray)).toBe(true);
    expect(sc.r.stdout).not.toContain('  ');
  });

  it('does two reverts in a row, repairing the snapshot XML libvirt rewrote after the first one', () => {
    const first = revertScenario('as-taken');
    expect(first.r.status, first.r.stderr).toBe(0);
    const stamp = '1797489999';
    const bare2 = path.join(path.dirname(first.bare), `vdisk1.${stamp}`);
    const stray2 = path.join(path.dirname(first.stray), `alpine-virt.${stamp}`);
    fs.writeFileSync(bare2, first.snapOverlay);
    fs.writeFileSync(stray2, first.iso);
    const before2 = fs.readFileSync(first.domXmlFile, 'utf8');
    const after2 = `<domain><devices><disk type='file' device='disk'><driver name='qemu' type='qcow2'/><source file='${bare2}'/><target dev='vda' bus='virtio'/></disk><disk type='file' device='cdrom'><driver name='qemu' type='qcow2'/><source file='${stray2}'/><target dev='sda' bus='sata'/><readonly/></disk></devices></domain>`;
    const after2File = path.join(first.unraid.root, 'after2.xml');
    fs.writeFileSync(after2File, after2);
    const snapAfter2 = `<domainsnapshot><name>s2</name><description>bosun: x</description><creationTime>100</creationTime><disks>
<disk name='vda' snapshot='external' type='file'>
<driver type='qcow2'/>
<source file='${bare2}'/>
</disk>
<disk name='sda' snapshot='external' type='file'>
<driver type='qcow2'/>
<source file='${stray2}'/>
</disk>
</disks><domain><devices><disk type='file' device='disk'><driver name='qemu' type='qcow2'/><source file='${first.snapOverlay}'/><target dev='vda' bus='virtio'/></disk><disk type='file' device='cdrom'><driver name='qemu' type='raw'/><source file='${first.iso}'/><target dev='sda' bus='sata'/><readonly/></disk></devices></domain></domainsnapshot>`;
    const snapAfter2File = path.join(first.unraid.root, 'snap-after2.xml');
    fs.writeFileSync(snapAfter2File, snapAfter2);
    // The snapshot XML our first revert left behind: sda is back to snapshot='no' (and the saved domain has the ISO).
    const resetXml = fs.readFileSync(path.join(first.snapDir, 's1.xml'), 'utf8');
    expect(resetXml).toContain("<disk name='sda' snapshot='no'/>");
    const second = snapshotVirsh({
      domXml: before2, domState: 'running', diskPath: first.base,
      revert: { xml: after2File, files: [bare2, stray2], snapXml: snapAfter2File },
      // s1's own disk list still names its overlay (not the overlay the first revert renamed), so that file is orphaned.
      snapXmls: { s1: resetXml.replace(first.renamed, first.snapOverlay), s2: resetXml.replace("<name>s1</name>", "<name>s2</name>") },
      state: [
        { name: 's1', desc: 'bosun: x', created: 100, location: 'external', state: 'running' },
        { name: 's2', desc: 'bosun: x', created: 200, location: 'external', state: 'running' },
      ],
    });
    const r = runScript('snapshot-revert.sh', {
      backend: 'libvirt', id: UUID_A, snapshot: 's2', start_after: 'off', access: '',
    }, {
      virsh: second.stub, 'qemu-img': chainQemuImg,
      chown: `#!/bin/sh\nexit 0\n`,
      chmod: `#!/bin/sh\nexit 0\n`,
      stat: rootStat,
    }, { BOSUN_TEST_ROOT: first.unraid.root });
    expect(r.status, r.stderr).toBe(0);
    expect(r.stdout).toContain('powered off');
    const renamed2 = path.join(path.dirname(bare2), 'vdisk1.s2.qcow2');
    const xml = fs.readFileSync(second.domXmlFile, 'utf8');
    expect(xml).toContain(`<source file='${renamed2}'/>`);
    expect(xml).toContain(`<source file='${first.iso}'/>`);
    expect(fs.existsSync(renamed2)).toBe(true);
    expect(fs.existsSync(bare2)).toBe(false);
    expect(fs.existsSync(stray2)).toBe(false);
    expect(fs.existsSync(first.iso)).toBe(true);
    // The overlay the first revert made is not in the second chain and no snapshot names it: it is removed.
    expect(fs.existsSync(first.renamed)).toBe(false);
    expect(r.stdout).toContain('Removed 1 stale overlay file.');
    expect(fs.readFileSync(path.join(second.snapDir, 's2.xml'), 'utf8')).toContain("<disk name='sda' snapshot='no'/>");
  });

  it('uses an external snapshot for a raw disk and says why', () => {
    const { stub, log } = snapshotVirsh({ domXml: QCOW2_XML.replace("type='qcow2'", "type='raw'") });
    const r = runScript('snapshot-create.sh', {
      backend: 'libvirt', id: UUID_A, name: 'test3', description: '', memory: 'true', keep_last: '', access: '',
    }, { virsh: stub });
    expect(r.status, r.stderr).toBe(0);
    expect(r.stdout).toContain('not qcow2');
    const creates = fs.readFileSync(log, 'utf8').split('\n').filter(l => l.includes('snapshot-create-as'));
    expect(creates[0]).not.toContain('--disk-only');
    expect(creates[0]).toContain('--memspec');
  });

  it('uses an external snapshot for an off UEFI VM, so it never mixes internal and external snapshots', () => {
    const { stub, log } = snapshotVirsh({ domXml: PFLASH_XML, domState: 'shut off' });
    const r = runScript('snapshot-create.sh', {
      backend: 'libvirt', id: UUID_A, name: 'test-uefi-off', description: '', memory: 'true', keep_last: '', access: '',
    }, { virsh: stub });
    expect(r.status, r.stderr).toBe(0);
    expect(r.stdout).toContain('UEFI/pflash');
    const creates = fs.readFileSync(log, 'utf8').split('\n').filter(l => l.includes('snapshot-create-as'));
    expect(creates).toHaveLength(1);
    expect(creates[0]).toContain('--disk-only');
    expect(creates[0]).not.toContain('--memspec');
  });

  it('refuses to mix an external snapshot into a VM that already has an internal one', () => {
    const { stub, log } = snapshotVirsh({ domXml: PFLASH_XML, state: [
      { name: 'old', desc: 'bosun: old', created: 100, location: 'internal' },
    ] });
    const r = runScript('snapshot-create.sh', {
      backend: 'libvirt', id: UUID_A, name: 'new', description: '', memory: 'true', keep_last: '', access: '',
    }, { virsh: stub });
    expect(r.status).toBe(1);
    expect(r.stdout).toContain('cannot mix internal and external snapshots');
    expect(fs.existsSync(log) ? fs.readFileSync(log, 'utf8') : '').not.toContain('snapshot-create-as');
  });

  it('keeps using external snapshots when an external chain already exists and the VM is off', () => {
    const { stub, log } = snapshotVirsh({ domState: 'shut off', state: [
      { name: 'old', desc: 'bosun: old', created: 100, location: 'external', state: 'shutoff' },
    ] });
    const r = runScript('snapshot-create.sh', {
      backend: 'libvirt', id: UUID_A, name: 'new', description: '', memory: 'true', keep_last: '', access: '',
    }, { virsh: stub });
    expect(r.status, r.stderr).toBe(0);
    expect(r.stdout).toContain('already has an external snapshot');
    const creates = fs.readFileSync(log, 'utf8').split('\n').filter(l => l.includes('snapshot-create-as'));
    expect(creates).toHaveLength(1);
    expect(creates[0]).toContain('snapshot=external');
    expect(creates[0]).toContain('--disk-only');
  });

  it('refuses a disk-only snapshot of a running VM that needs external snapshots', () => {
    const { stub, log } = snapshotVirsh({ domXml: PFLASH_XML });
    const r = runScript('snapshot-create.sh', {
      backend: 'libvirt', id: UUID_A, name: 'test4', description: '', memory: 'false', keep_last: '', access: '',
    }, { virsh: stub });
    expect(r.status).toBe(1);
    expect(r.stdout).toContain('disk-only snapshot of a running VM cannot be reverted');
    expect(fs.existsSync(log) ? fs.readFileSync(log, 'utf8') : '').not.toContain('snapshot-create-as');
  });

  it('uses a disk-only external snapshot when the VM is off and memory was requested', () => {
    const { stub, log } = snapshotVirsh({ domState: 'shut off' });
    const r = runScript('snapshot-create.sh', {
      backend: 'libvirt', id: UUID_A, name: 'test4', description: '', memory: 'true', keep_last: '', access: '',
    }, { virsh: stub });
    expect(r.status, r.stderr).toBe(0);
    expect(r.stdout).toContain('no memory state');
    const creates = fs.readFileSync(log, 'utf8').split('\n').filter(l => l.includes('snapshot-create-as'));
    expect(creates[0]).toContain('--disk-only');
    expect(creates[0]).not.toContain('--memspec');
  });

  it('never asks virsh for --tree and --name together, which real virsh rejects', () => {
    const { stub, log } = snapshotVirsh({ state: [
      { name: 'a', desc: 'x', created: 100, location: 'internal' },
      { name: 'b', desc: 'x', created: 110, parent: 'a', location: 'internal' },
    ] });
    const r = runScript('snapshots.sh', { backend: 'libvirt', id: UUID_A, access: '' }, { virsh: stub });
    expect(r.status, r.stderr).toBe(0);
    expect(fs.readFileSync(log, 'utf8')).not.toContain('--name --tree');
  });

  it('removes the overlay files of a Bosun external snapshot after deleting it', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'vm-overlay-'));
    const disk = path.join(dir, 'web.qcow2');
    const overlay = path.join(dir, 'web.snap1.qcow2');
    const memory = path.join(dir, 'web.snap1.mem');
    fs.writeFileSync(overlay, 'overlay');
    fs.writeFileSync(memory, 'memory');
    const { stub } = snapshotVirsh({
      diskPath: disk,
      state: [{ name: 'snap1', desc: 'bosun: old', created: 100, location: 'external', memory: true }],
    });
    const r = runScript('snapshot-delete.sh', {
      backend: 'libvirt', id: UUID_A, snapshot: 'snap1', children: 'false', access: '',
    }, { virsh: stub, 'qemu-img': QEMU_IMG_OK });
    expect(r.status, r.stderr).toBe(0);
    expect(fs.existsSync(overlay)).toBe(false);
    expect(fs.existsSync(memory)).toBe(false);
  });

  it('prunes only snapshots Bosun created, oldest first', () => {
    const { stub, log } = snapshotVirsh({ state: [
      { name: 'old', desc: 'bosun: old', created: 100, location: 'internal' },
      { name: 'manual', desc: 'manual', created: 50, location: 'internal' },
      { name: 'newer', desc: 'bosun: newer', created: 200, location: 'internal' },
    ] });
    const r = runScript('snapshot-create.sh', {
      backend: 'libvirt', id: UUID_A, name: 'newone', description: 'now', memory: 'true', keep_last: '1', access: '',
    }, { virsh: stub });
    expect(r.status, r.stderr).toBe(0);
    const text = fs.readFileSync(log, 'utf8');
    expect(text).toContain(`snapshot-delete ${UUID_A} old`);
    expect(text).toContain(`snapshot-delete ${UUID_A} newer`);
    expect(text).not.toContain(`snapshot-delete ${UUID_A} manual`);
  });

  it('writes the Bosun marker even when the description is empty, so retention prunes it', () => {
    const { stub, log } = snapshotVirsh({ state: [
      { name: 'old', desc: 'bosun: old', created: 100, location: 'internal' },
    ] });
    const r = runScript('snapshot-create.sh', {
      backend: 'libvirt', id: UUID_A, name: 'new', description: '', memory: 'true', keep_last: '1', access: '',
    }, { virsh: stub });
    expect(r.status, r.stderr).toBe(0);
    const text = fs.readFileSync(log, 'utf8');
    expect(text).toContain(`snapshot-create-as ${UUID_A} new bosun: `);
    expect(text).toContain(`snapshot-delete ${UUID_A} old`);
  });

  it('prunes an internal snapshot with a child without deleting the child', () => {
    const { stub, log } = snapshotVirsh({ state: [
      { name: 'old', desc: 'bosun: old', created: 100, location: 'internal' },
      { name: 'child', desc: 'bosun: child', created: 110, parent: 'old', location: 'internal' },
    ] });
    const r = runScript('snapshot-create.sh', {
      backend: 'libvirt', id: UUID_A, name: 'new', description: 'now', memory: 'true', keep_last: '2', access: '',
    }, { virsh: stub });
    expect(r.status, r.stderr).toBe(0);
    const text = fs.readFileSync(log, 'utf8');
    expect(text).toContain(`snapshot-delete ${UUID_A} old`);
    expect(text).not.toContain(`snapshot-delete ${UUID_A} child`);
  });

  it('refuses to revert an external snapshot on libvirt older than 9.9, with a clear message', () => {
    const { stub } = snapshotVirsh({ version: '9.8.0', state: [
      { name: 'snap1', desc: 'x', created: 100, location: 'external', state: 'running' },
    ] });
    const r = runScript('snapshot-revert.sh', {
      backend: 'libvirt', id: UUID_A, snapshot: 'snap1', start_after: 'as-taken', access: '',
    }, { virsh: stub });
    expect(r.status).toBe(1);
    expect(r.stdout).toContain('9.9');
    expect(r.stdout).toContain('external snapshots');
  });

  it('refuses to delete an external snapshot on libvirt older than 9.0, with a clear message', () => {
    const { stub } = snapshotVirsh({ version: '8.10.0', state: [
      { name: 'snap1', desc: 'x', created: 100, location: 'external', state: 'running' },
    ] });
    const r = runScript('snapshot-delete.sh', {
      backend: 'libvirt', id: UUID_A, snapshot: 'snap1', children: 'false', access: '',
    }, { virsh: stub });
    expect(r.status).toBe(1);
    expect(r.stdout).toContain('9.0');
    expect(r.stdout).toContain('external snapshots');
  });

  it('deletes descendants deepest first, so a chain is never left half-merged', () => {
    const { stub, log } = snapshotVirsh({ state: [
      { name: 'a', desc: 'x', created: 100, location: 'internal' },
      { name: 'b', desc: 'x', created: 110, parent: 'a', location: 'internal' },
      { name: 'c', desc: 'x', created: 120, parent: 'b', location: 'internal' },
    ] });
    const r = runScript('snapshot-delete.sh', {
      backend: 'libvirt', id: UUID_A, snapshot: 'a', children: 'true', access: '',
    }, { virsh: stub });
    expect(r.status, r.stderr).toBe(0);
    const deletes = fs.readFileSync(log, 'utf8').split('\n').filter(l => l.includes('snapshot-delete'))
      .map(l => l.trim().split(' ').pop());
    expect(deletes).toEqual(['c', 'b', 'a']);
  });

  it('deletes an internal middle snapshot alone and keeps its child', () => {
    const { stub, log } = snapshotVirsh({ state: [
      { name: 'a', desc: 'x', created: 100, location: 'internal' },
      { name: 'b', desc: 'x', created: 110, parent: 'a', location: 'internal' },
      { name: 'c', desc: 'x', created: 120, parent: 'b', location: 'internal' },
    ] });
    const r = runScript('snapshot-delete.sh', {
      backend: 'libvirt', id: UUID_A, snapshot: 'b', children: 'false', access: '',
    }, { virsh: stub });
    expect(r.status, r.stderr).toBe(0);
    const deletes = fs.readFileSync(log, 'utf8').split('\n').filter(l => l.includes('snapshot-delete'))
      .map(l => l.trim().split(' ').pop());
    expect(deletes).toEqual(['b']);
  });

  it('allows deleting an external middle snapshot with one child on libvirt 9.0 or later', () => {
    const { stub, log } = snapshotVirsh({ state: [
      { name: 'a', desc: 'x', created: 100, location: 'external', state: 'shutoff' },
      { name: 'b', desc: 'x', created: 110, parent: 'a', location: 'external', state: 'shutoff' },
    ] });
    const r = runScript('snapshot-delete.sh', {
      backend: 'libvirt', id: UUID_A, snapshot: 'a', children: 'false', access: '',
    }, { virsh: stub, 'qemu-img': QEMU_IMG_OK });
    expect(r.status, r.stderr).toBe(0);
    expect(fs.readFileSync(log, 'utf8')).toContain(`snapshot-delete ${UUID_A} a`);
  });

  it('refuses to delete an external snapshot with more than one child alone', () => {
    const { stub, log } = snapshotVirsh({ state: [
      { name: 'a', desc: 'x', created: 100, location: 'external', state: 'shutoff' },
      { name: 'b', desc: 'x', created: 110, parent: 'a', location: 'external', state: 'shutoff' },
      { name: 'c', desc: 'x', created: 120, parent: 'a', location: 'external', state: 'shutoff' },
    ] });
    const r = runScript('snapshot-delete.sh', {
      backend: 'libvirt', id: UUID_A, snapshot: 'a', children: 'false', access: '',
    }, { virsh: stub, 'qemu-img': QEMU_IMG_OK });
    expect(r.status).toBe(1);
    expect(r.stdout).toContain('more than one child');
    expect(fs.readFileSync(log, 'utf8')).not.toContain(`snapshot-delete ${UUID_A} a`);
  });

  it('refuses to delete the current external snapshot even when it is a leaf', () => {
    const { stub, log } = snapshotVirsh({ state: [
      { name: 'snap1', desc: 'x', created: 100, location: 'external', state: 'shutoff', current: true },
    ] });
    const r = runScript('snapshot-delete.sh', {
      backend: 'libvirt', id: UUID_A, snapshot: 'snap1', children: 'false', access: '',
    }, { virsh: stub, 'qemu-img': QEMU_IMG_OK });
    expect(r.status).toBe(1);
    expect(r.stdout).toContain('current external snapshot');
    expect(r.stdout).toContain('this libvirt cannot delete it');
    expect(r.stdout).not.toMatch(/libvirt [0-9]/);
    expect(r.stdout).toContain('Revert to another snapshot first');
    expect(fs.readFileSync(log, 'utf8')).not.toContain(`snapshot-delete ${UUID_A} snap1`);
  });

  it('renames a snapshot, removes the old metadata and reparents its child', () => {
    const { stub, log, stateFile } = snapshotVirsh({ state: [
      { name: 'snap1', desc: 'bosun: old', created: 100, location: 'internal', current: true },
      { name: 'child', desc: 'bosun: child', created: 110, parent: 'snap1', location: 'internal' },
    ] });
    const r = runScript('snapshot-rename.sh', {
      backend: 'libvirt', id: UUID_A, snapshot: 'snap1', new_name: 'snap2', description: 'new', access: '',
    }, { virsh: stub });
    expect(r.status, r.stderr).toBe(0);
    const text = fs.readFileSync(log, 'utf8');
    expect(text).toContain(`snapshot-create ${UUID_A}`);
    expect(text).toContain('<name>snap2</name>');
    expect(text).toContain('<description>bosun: new</description>');
    expect(text).toContain('<parent>\n<name>snap2</name>');
    expect(text).toContain(`snapshot-delete ${UUID_A} snap1 --metadata`);
    const state = fs.readFileSync(stateFile, 'utf8');
    expect(state).not.toMatch(/^snap1\|/m);
    expect(state).toMatch(/^snap2\|/m);
    expect(state).toMatch(/^child\|.*\|snap2\|/m);
    expect(state).toMatch(/^snap2\|.*\|yes\|/m);
  });

  it('replays the external chain that lost a backing file and refuses the unsafe delete', () => {
    const disk = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'vm-replay-')), 'pr149-lv.qcow2');
    const chain = chainVirsh(disk);
    const opts = { virsh: chain.stub, 'qemu-img': chain.qemu };
    const run = (name: string, params: Record<string, string>) =>
      runScript(name, { backend: 'libvirt', id: UUID_A, access: '', ...params }, opts);

    expect(run('snapshot-create.sh', { name: 's1', description: '', memory: 'true', keep_last: '' }).status).toBe(0);
    fs.writeFileSync(chain.domStateFile, 'running');
    expect(run('snapshot-create.sh', { name: 's2', description: '', memory: 'true', keep_last: '' }).status).toBe(0);
    expect(run('snapshot-create.sh', { name: 's3', description: '', memory: 'true', keep_last: '' }).status).toBe(0);
    expect(run('snapshot-rename.sh', { snapshot: 's2', new_name: 's2r', description: '' }).status).toBe(0);
    expect(run('snapshot-revert.sh', { snapshot: 's1', start_after: 'running' }).status).toBe(0);
    expect(run('snapshot-revert.sh', { snapshot: 's2r', start_after: 'as-taken' }).status).toBe(0);

    const referenced = fs.readdirSync(chain.dir).filter(f => /\.(qcow2|mem)$/.test(f));
    const r = run('snapshot-delete.sh', { snapshot: 's2r', children: 'false' });
    expect(r.status, r.stderr).toBe(1);
    expect(r.stdout).toContain('current external snapshot');
    expect(fs.readFileSync(chain.log, 'utf8')).not.toContain(`snapshot-delete ${UUID_A} s2r`);
    for (const file of referenced) expect(fs.existsSync(path.join(chain.dir, file)), file).toBe(true);

    const s4 = run('snapshot-create.sh', { name: 's4', description: '', memory: 'true', keep_last: '2' });
    expect(s4.status, s4.stderr).toBe(0);
    expect(s4.stdout).toContain('Could not prune older snapshot');
    const active = fs.readFileSync(chain.domainFile, 'utf8').trim();
    const qemu = path.join(chain.dir, 'qemu-img');
    fs.writeFileSync(qemu, chain.qemu, { mode: 0o755 });
    expect(spawnSync(qemu, ['info', '--backing-chain', '-U', active]).status).toBe(0);
    for (const line of fs.readFileSync(chain.stateFile, 'utf8').trim().split('\n').filter(Boolean)) {
      const source = line.split('|')[8];
      expect(fs.existsSync(source), source).toBe(true);
      expect(spawnSync(qemu, ['info', '--backing-chain', '-U', source]).status).toBe(0);
    }
  });

  it('deletes a non-current external leaf after a revert even when its overlay is gone', () => {
    const disk = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'vm-reverted-')), 'pr149-lv.qcow2');
    const s1 = `${disk}.s1.qcow2`;
    const s2 = `${disk}.s1.s2.qcow2`;
    const s3mem = `${s2}.s3.mem`;
    const chain = chainVirsh(disk, [
      `s1|bosun: |100||external|shutoff|no|false|${s1}||${disk}`,
      `s2r|bosun: |110|s1|external|shutoff|yes|false|${s2}||${s1}`,
      `s3|bosun: |120|s2r|external|shutoff|no|true|${s2}.s3.qcow2|${s3mem}|${s2}`,
    ]);
    fs.writeFileSync(s1, disk);
    fs.writeFileSync(s2, s1);
    fs.writeFileSync(s3mem, '');
    fs.writeFileSync(chain.domainFile, s2);
    const r = runScript('snapshot-delete.sh', {
      backend: 'libvirt', id: UUID_A, snapshot: 's3', children: 'false', access: '',
    }, { virsh: chain.stub, 'qemu-img': chain.qemu });
    expect(r.status, r.stderr).toBe(0);
    expect(fs.existsSync(s3mem)).toBe(false);
    for (const file of [disk, s1, s2]) expect(fs.existsSync(file), file).toBe(true);
    expect(fs.readFileSync(chain.stateFile, 'utf8')).not.toContain('s3|');
  });

  it('prunes a reverted non-current leaf with a missing overlay and keeps the note', () => {
    const disk = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'vm-prune-reverted-')), 'pr149-lv.qcow2');
    const s1 = `${disk}.s1.qcow2`;
    const s2 = `${disk}.s1.s2.qcow2`;
    const s3mem = `${s2}.s3.mem`;
    const chain = chainVirsh(disk, [
      `s1|bosun: |100||external|shutoff|no|false|${s1}||${disk}`,
      `s2r|bosun: |110|s1|external|shutoff|yes|false|${s2}||${s1}`,
      `s3|bosun: |120|s2r|external|shutoff|no|true|${s2}.s3.qcow2|${s3mem}|${s2}`,
    ]);
    fs.writeFileSync(s1, disk);
    fs.writeFileSync(s2, s1);
    fs.writeFileSync(s3mem, '');
    fs.writeFileSync(chain.domainFile, s2);
    const r = runScript('snapshot-create.sh', {
      backend: 'libvirt', id: UUID_A, name: 's4', description: '', memory: 'true', keep_last: '2', access: '',
    }, { virsh: chain.stub, 'qemu-img': chain.qemu });
    expect(r.status, r.stderr).toBe(0);
    expect(r.stdout).toContain('Could not prune older snapshot');
    expect(fs.existsSync(s3mem)).toBe(false);
    expect(fs.readFileSync(chain.stateFile, 'utf8')).not.toContain('s3|');
    expect(fs.existsSync(fs.readFileSync(chain.domainFile, 'utf8').trim())).toBe(true);
  });

  it('matches backing-chain paths exactly, not by prefix', () => {
    const disk = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'vm-prefix-')), 'pr149-lv.qcow2');
    const target = `${disk}.s1`;
    const active = `${disk}.s1.qcow2`;
    const saved = `${disk}.s1.saved`;
    const chain = chainVirsh(disk, [
      `s1|bosun: |100||external|shutoff|no|false|${target}||${saved}`,
      `s2|bosun: |110||external|shutoff|yes|false|${active}||${active}`,
    ]);
    for (const file of [target, saved, active]) fs.writeFileSync(file, '');
    fs.writeFileSync(chain.domainFile, active);
    const qemu = `#!/bin/sh
printf 'image: %s\\n' "${active}"
printf 'backing file: %s\\n' "${target}.other"
exit 0
`;
    const r = runScript('snapshot-delete.sh', {
      backend: 'libvirt', id: UUID_A, snapshot: 's1', children: 'false', access: '',
    }, { virsh: chain.stub, 'qemu-img': qemu });
    expect(r.status, r.stderr).toBe(0);
    expect(fs.existsSync(target)).toBe(false);
    for (const file of [saved, active]) expect(fs.existsSync(file), file).toBe(true);
  });

  it('writes the Hyper-V checkpoint rules into the Windows scripts', () => {
    const create = read('snapshot-create.ps1');
    const helper = read('lib/hyperv_snapshots.ps1');
    expect(create).toContain('Checkpoint-VM -VM $v -SnapshotName $name -Passthru');
    expect(create).toContain('This checkpoint does not include memory state.');
    expect(create).toContain('$before = @(Get-VMSnapshot');
    expect(create).toContain('Start-Sleep -Milliseconds 300');
    expect(create).toContain('HVSnapMarkerAdd');
    expect(create).toContain('Remove-VMSnapshot -VMSnapshot $victim');
    expect(create).toContain('Sort-Object CreationTime');
    expect(create).toContain('$bosunCount = $bosun.Count');
    expect(create).toContain('$bosunCount++');
    expect(create).toContain('$bosunCount--');
    expect(create).not.toContain('Get-VMSnapshot -ChildOf');
    expect(helper).toContain('function HVSnapSetNotes');
    expect(helper).toContain('Msvm_SnapshotOfVirtualSystem');
    expect(helper).toContain('HVSnapIsBosun');
    expect(helper).toContain('function HVSnapHasMemory');
    expect(helper).toContain("$state -match '^Off$'");
    expect(helper).toContain('auto_checkpoints_text');
    expect(read('snapshot-revert.ps1')).toContain('Restore-VMSnapshot -VMSnapshot $snap');
    expect(read('snapshot-delete.ps1')).toContain('-IncludeAllChildSnapshots');
    expect(read('snapshot-delete.ps1')).not.toContain('choose to delete its children too');
    expect(read('snapshot-rename.ps1')).toContain('Rename-VMSnapshot');
    expect(read('checkpoint-settings.ps1')).toContain('Set-VM -VM $v -CheckpointType $type');
    expect(read('checkpoint-settings.ps1')).toContain('AutomaticCheckpointsEnabled');
  });

  it('reports no memory for a Standard checkpoint of an Off VM, and finds the current snapshot from its flag', () => {
    if (!hasPwsh) return;
    const memory = runPwshSnippet(['scripts/lib/hyperv_snapshots.ps1'], `
      $off = [pscustomobject]@{ SnapshotType = 'Standard'; State = 'Off' }
      $run = [pscustomobject]@{ SnapshotType = 'Standard'; State = 'Running' }
      $prod = [pscustomobject]@{ SnapshotType = 'Production'; State = 'Running' }
      $nostate = [pscustomobject]@{ SnapshotType = 'Standard' }
      @{ off = (HVSnapHasMemory $off); running = (HVSnapHasMemory $run); production = (HVSnapHasMemory $prod); fallback = (HVSnapHasMemory $nostate 'Off'); state = (HVSnapState $off) } | ConvertTo-Json -Compress
    `);
    expect(memory.status, memory.stderr).toBe(0);
    expect(JSON.parse(memory.stdout)).toEqual({ off: false, running: true, production: false, fallback: false, state: 'off' });

    const meta = runPwshSnippet(['scripts/lib/hyperv_snapshots.ps1'], `
      function Get-VMSnapshot { param($VM, $ErrorAction) @(
        [pscustomobject]@{ Name = 's1'; Id = 'id1'; IsCurrentSnapshot = $false; SnapshotType = 'Standard'; State = 'Running'; CreationTime = [datetime]'2026-01-01T00:00:00Z'; Notes = ''; ParentSnapshotId = $null },
        [pscustomobject]@{ Name = 's2'; Id = 'id2'; IsCurrentSnapshot = $true; SnapshotType = 'Production'; State = 'Running'; CreationTime = [datetime]'2026-01-02T00:00:00Z'; Notes = ''; ParentSnapshotId = 'id1' }
      ) }
      $v = [pscustomobject]@{ Id = 'vm1'; Name = 'web'; State = 'Running'; AutomaticCheckpointsEnabled = $false; ParentSnapshot = $null; ParentSnapshotId = $null }
      HVSnapVmMeta $v | ConvertTo-Json -Compress
    `);
    expect(meta.status, meta.stderr).toBe(0);
    expect(JSON.parse(meta.stdout)).toMatchObject({ snapshot_count: 2, current_snapshot: 's2', auto_checkpoints_text: 'Off' });
  });
});

/** A PowerShell harness that defines the stub cmdlets, then runs one package script in the same session. */
function runPwsh(stubs: string, script: string, params: Record<string, string> = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'vm-pwsh-'));
  // One script: the stubs, then the command core builds (the BOSUN_PARAM_* env lines, the job pid line and the composed
  // script). A dot-sourced script would swallow `exit`, so this runs the script the way the host does.
  const file = path.join(dir, 'script.ps1');
  const inv = buildScriptInvocation('windows', composed(script), params, { jobId: '00000000-0000-4000-8000-000000000000' });
  fs.writeFileSync(file, `${stubs}\n${inv.command}\n`);
  return spawnSync('pwsh', ['-NoProfile', '-NonInteractive', '-File', file], {
    encoding: 'utf8', timeout: 60_000,
    env: { ...process.env, TEMP: os.tmpdir(), TMP: os.tmpdir() },
  });
}

const HYPERV_STUB = `
function Get-Service { param($Name) [pscustomobject]@{ Status = 'Running' } }
function Get-VM { param($ErrorAction, $Id)
  [pscustomobject]@{ Id = [guid]'${UUID_A}'; Name = 'test-nested-a'; State = 'Running'; ProcessorCount = 1
    MemoryAssigned = 134217728; MemoryStartup = 134217728; Uptime = [timespan]::FromSeconds(3600)
    DynamicMemoryEnabled = $false
    AutomaticStartAction = 'Nothing'; KVPItems = @([pscustomobject]@{ Name = 'OSName'; Data = 'Ubuntu 24.04' }) },
  [pscustomobject]@{ Id = [guid]'${UUID_B}'; Name = 'test-nested-b'; State = 'Off'; ProcessorCount = 2
    MemoryAssigned = 0; MemoryStartup = 536870912; Uptime = $null
    DynamicMemoryEnabled = $true
    AutomaticStartAction = 'StartIfRunning'; KVPItems = @() },
  [pscustomobject]@{ Id = [guid]'${UUID_C}'; Name = 'test-nested-c'; State = 'Off'; ProcessorCount = 1
    MemoryAssigned = 0; MemoryStartup = 268435456; Uptime = $null
    DynamicMemoryEnabled = $false
    AutomaticStartAction = 'Always'; KVPItems = @() }
}
function Get-VMNetworkAdapter { param($VM, $Name, $ErrorAction)
  if ($VM.Name -eq 'test-nested-a' -and (-not $Name -or $Name -eq 'Network Adapter')) {
    [pscustomobject]@{ Name = 'Network Adapter'; SwitchName = 'Lab'; MacAddress = '00-15-5D-00-00-01' }
  }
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

describe('the vm install offer', () => {
  const manifest = manifestJson();
  const spec = manifest.widgets[0].spec;
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const action = (id: string) => (spec.actions as any[]).find(a => a.id === id);

  it('offers an install only when the scan found nothing usable and the host fits', () => {
    const scanMap = action('scan').configMap;
    const install = action('install');
    expect(install).toMatchObject({ kind: 'script', job: true, stores: 'config', permission: 'vm.install' });
    expect(install.variants).toEqual([{ script: 'install' }]);
    expect(install.configMap).toEqual(scanMap);
    expect(install.confirm).toMatchObject({ destructive: true });
    expect(install.confirm.text).toContain('{config.vm.install.summary}');
    expect(install.confirm.text).toContain('{config.vm.install.warning}');
    expect(install.when).toEqual({ all: [
      { field: 'config.vm.scanned_at', exists: true },
      { field: 'config.vm.usable_count', equals: 0 },
      { field: 'config.vm.install.offer', equals: true },
      { field: 'config.vm.restart_required', notEquals: true },
      { field: 'config.vm.install_result.ok', notEquals: true },
    ] });
    expect(spec.scripts.install).toMatchObject({ as: 'service', timeoutSec: 1800, linux: 'scripts/install.sh', windows: 'scripts/install.ps1' });
    const restart = action('restart_now');
    expect(restart).toMatchObject({ kind: 'power', power: 'restart' });
    expect(restart.confirm).toMatchObject({ destructive: true });
    expect(restart.when).toEqual({ field: 'config.vm.restart_required', equals: true });
    const view = JSON.stringify(spec.view);
    expect(view).toContain('"title":"Install a VM solution"');
    expect(view).toContain('{config.vm.install.message}');
    expect(view).toContain('{config.vm.install.warning}');
    expect(view).toContain('"actions":["install"]');
    expect(view).toContain('"action":"restart_now"');
  });

  it('hides the install offer after a successful install or while a restart is pending', () => {
    const blocks = spec.view.blocks as any[];
    const section = blocks.find(b => b.type === 'section' && b.title === 'Install a VM solution');
    const noUsable = blocks.find(b => b.type === 'notice' && String(b.text).startsWith('No usable VM software found'));
    const result = blocks.find(b => b.type === 'notice' && b.text === '{config.vm.install_result.message}');
    const restart = blocks.find(b => b.type === 'notice' && String(b.text).startsWith('A restart is required'));
    const rescan = blocks.find(b => b.type === 'buttons' && JSON.stringify(b.actions) === '["rescan"]');
    for (const block of [section, noUsable]) {
      expect(block.when.all).toEqual(expect.arrayContaining([
        { field: 'config.vm.restart_required', notEquals: true },
        { field: 'config.vm.install_result.ok', notEquals: true },
      ]));
    }
    expect(result).toMatchObject({ dismissKey: 'vm-install-result', dismissReset: 'config.vm.scanned_at' });
    expect(restart).toMatchObject({ action: 'restart_now', actionLabel: 'Restart now' });
    expect(rescan.when).toEqual({ field: 'config.vm.restart_required', equals: true });
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const ctx: any = { config: { vm: { scanned_at: '2026-12-02T00:00:00Z', usable_count: 0, install: { offer: true }, restart_required: false, install_result: null } } };
    expect(evalCond(section.when, ctx)).toBe(true);
    ctx.config.vm.restart_required = true;
    expect(evalCond(section.when, ctx)).toBe(false);
    ctx.config.vm.restart_required = false;
    ctx.config.vm.install_result = { ok: true };
    expect(evalCond(section.when, ctx)).toBe(false);
    expect(evalCond(noUsable.when, ctx)).toBe(false);
  });

  const planLinux = (...args: (string | number | boolean)[]) => {
    const snippet = `. ${path.join(vmDir, 'scripts/lib/common.sh')}; . ${path.join(vmDir, 'scripts/lib/scan.sh')}; install_plan_linux ${args.map(a => `'${a}'`).join(' ')}`;
    const r = runSh(snippet);
    expect(r.status, r.stderr).toBe(0);
    return JSON.parse(r.stdout);
  };

  it('recommends libvirt on Debian/Ubuntu with hardware virtualization, and says why', () => {
    const p = planLinux(0, false, 'apt-get', 'ubuntu', 'debian', true, true, 'Ubuntu 24.04 LTS');
    expect(p).toMatchObject({ offer: true, target: 'libvirt', warning: '', bosun_host: false });
    expect(p.reason).toContain('libvirt/KVM is the supported choice');
    expect(p.summary).toContain('qemu-system-x86');
    expect(p.summary).toContain('libvirt-daemon-system');
    expect(p.summary).toContain('ovmf');
    expect(p.summary).toContain('default NAT network off');
  });

  it('carries the apt warning and the stronger Bosun-host flag into the offer', () => {
    const p = planLinux(0, false, 'apt-get', 'ubuntu', 'debian', true, true, 'Ubuntu 24.04', '', 'WARNING: core changes', true);
    expect(p).toMatchObject({ offer: true, warning: 'WARNING: core changes', bosun_host: true });
  });

  it('explains a blocker instead of offering an install when virtualization is off', () => {
    for (const args of [
      [0, false, 'apt-get', 'debian', '', false, true, 'Debian 13'],
      [0, false, 'apt-get', 'debian', '', true, false, 'Debian 13'],
    ]) {
      const p = planLinux(...args as (string | number | boolean)[]);
      expect(p).toMatchObject({ offer: false, target: '' });
      expect(p.blocker).toContain('BIOS');
      expect(p.blocker).toMatch(/nested virtualization|vmx\/svm/);
      expect(p.message).toBe(p.reason);
    }
  });

  it('offers nothing on a Linux Bosun does not install on, and says what it can install', () => {
    const p = planLinux(0, false, 'dnf', 'fedora', '', true, true, 'Fedora Linux 41');
    expect(p).toMatchObject({ offer: false, target: '' });
    expect(p.reason).toBe('Bosun can install libvirt on Debian/Ubuntu and Hyper-V on Windows Pro/Server; this host is Fedora Linux 41.');
  });

  it('does not offer to install again when libvirt is already there but not usable', () => {
    const p = planLinux(0, true, 'apt-get', 'debian', '', true, true, 'Debian 13');
    expect(p.offer).toBe(false);
    expect(p.reason).toContain('already installed');
  });

  it('does not offer when libvirt is present but Proxmox owns the VMs', () => {
    const p = planLinux(0, true, 'apt-get', 'debian', '', true, true, 'Debian 13', 'Proxmox manages VMs here');
    expect(p.offer).toBe(false);
    expect(p.reason).toContain('Proxmox manages VMs here');
  });

  it('offers nothing when a backend is usable', () => {
    expect(planLinux(1, false, 'apt-get', 'debian', '', true, true, 'Debian 13')).toMatchObject({ offer: false, message: '' });
  });

  it('puts the apt warning, and the stronger Bosun-host warning, in the scan offer', () => {
    const sim = 'Inst systemd [255.4-1] (255.4-2 Ubuntu:24.04/noble-updates [amd64])\n';
    const stubs = {
      'apt-get': `#!/bin/sh\ncase "$*" in *"-s install"*) printf '%s' '${sim}'; exit 0 ;; esac\nexit 0\n`,
      docker: '#!/bin/sh\necho "bosun:latest bosun"\n',
    };
    const inv = buildScriptInvocation('linux', composedWith('detect.sh', [
      'host_has_kvm(){ return 0; }', 'host_has_cpu_virt(){ return 0; }',
    ]), {});
    const r = spawnSync('sh', ['-c', inv.command], {
      input: inv.stdin, encoding: 'utf8', timeout: 30_000,
      env: { ...process.env, PATH: fakePath(stubs), HOME: os.tmpdir(), BOSUN_TEST_ROOT: TEST_ROOT },
    });
    expect(r.status, r.stderr).toBe(0);
    const doc = JSON.parse(r.stdout);
    expect(doc.install.offer).toBe(true);
    expect(doc.install.warning).toContain('would change core packages');
    expect(doc.install.warning).toContain('systemd 255.4-1 -> 255.4-2');
    expect(doc.install.warning).toContain('runs Bosun itself');
    expect(doc.install.bosun_host).toBe(true);
  });
});

describe('the apt simulation parser', () => {
  const apt = `. ${path.join(vmDir, 'scripts/lib/common.sh')}; . ${path.join(vmDir, 'scripts/lib/apt_install.sh')}`;
  const warning = (sim: string) => runSh(`${apt}; apt_warning_text`, {}, sim).stdout.trim();
  const changes = (sim: string) => runSh(`${apt}; apt_sim_changes`, {}, sim).stdout.trim();

  it('says nothing when only the requested packages are new', () => {
    const sim = `Inst qemu-system-x86 (1:8.2.2+ds-0ubuntu1 Ubuntu:24.04/noble [amd64])
Inst libvirt-daemon-system (10.0.0-2ubuntu1 Ubuntu:24.04/noble [amd64])
Conf qemu-system-x86 (1:8.2.2+ds-0ubuntu1 Ubuntu:24.04/noble [amd64])
`;
    expect(changes(sim)).toBe('NEW qemu-system-x86 1:8.2.2+ds-0ubuntu1\nNEW libvirt-daemon-system 10.0.0-2ubuntu1');
    expect(warning(sim)).toBe('');
  });

  it('warns about a systemd upgrade instead of pinning it', () => {
    const sim = `Inst libvirt-daemon-system (10.0.0-2ubuntu1 Ubuntu:24.04/noble [amd64])
Inst systemd [255.4-1ubuntu8.4] (255.4-1ubuntu8.6 Ubuntu:24.04/noble-updates [amd64])
Inst systemd-container (255.4-1ubuntu8.6 Ubuntu:24.04/noble-updates [amd64])
Inst udev [255.4-1ubuntu8.4] (255.4-1ubuntu8.6 Ubuntu:24.04/noble-updates [amd64])
`;
    const w = warning(sim);
    expect(w).toContain('would change core packages');
    expect(w).toContain('systemd 255.4-1ubuntu8.4 -> 255.4-1ubuntu8.6');
    expect(w).toContain('re-executes the service manager');
    expect(w).not.toContain('PIN');
  });

  it('warns about kernel and Docker changes, with removals first and what they mean', () => {
    const sim = `Inst linux-image-generic [6.8.0-31.31] (6.8.0-45.45 Ubuntu:24.04/noble-updates [amd64])
Remv docker.io [24.0.7-0ubuntu4]
`;
    const w = warning(sim);
    expect(changes(sim)).toContain('REMOVE docker.io 24.0.7-0ubuntu4');
    expect(w).toContain('It would REMOVE: docker.io 24.0.7-0ubuntu4');
    expect(w).toContain('linux-image-generic 6.8.0-31.31 -> 6.8.0-45.45');
    expect(w.indexOf('REMOVE')).toBeLessThan(w.indexOf('upgrade'));
    expect(w).toContain('restart running containers');
    expect(w).toContain('only takes effect after a reboot');
  });

  it('recognises a core package with an architecture suffix', () => {
    const sim = 'Inst libc6:amd64 [2.39-1] (2.39-2 Debian:13 [amd64])\n';
    const w = warning(sim);
    expect(w).toContain('libc6:amd64 2.39-1 -> 2.39-2');
    expect(w).toContain('libc6 change can require services to restart');
  });

  it('detects a host that runs Bosun itself', () => {
    const on = runSh(`${apt}; apt_bosun_host`, { docker: '#!/bin/sh\necho "bosun:latest bosun"\n' });
    expect(on.status).toBe(0);
    const off = runSh(`${apt}; apt_bosun_host`, { docker: '#!/bin/sh\necho "nginx:latest web"\n' });
    expect(off.status).toBe(1);
  });
});

describe('vm install.sh', () => {
  const CLEAN_SIM = `Inst qemu-system-x86 (1:8.2.2+ds-0ubuntu1 Ubuntu:24.04/noble [amd64])
Inst libvirt-daemon-system (10.0.0-2ubuntu1 Ubuntu:24.04/noble [amd64])
`;
  const SYSTEMD_SIM = `Inst libvirt-daemon-system (10.0.0-2ubuntu1 Ubuntu:24.04/noble [amd64])
Inst systemd [255.4-1ubuntu8.4] (255.4-1ubuntu8.6 Ubuntu:24.04/noble-updates [amd64])
Inst systemd-container (255.4-1ubuntu8.6 Ubuntu:24.04/noble-updates [amd64])
Inst udev [255.4-1ubuntu8.4] (255.4-1ubuntu8.6 Ubuntu:24.04/noble-updates [amd64])
`;
  const BAD_SIM = `Inst linux-image-generic [6.8.0-31.31] (6.8.0-45.45 Ubuntu:24.04/noble-updates [amd64])
Remv docker.io [24.0.7-0ubuntu4]
`;

  const dir = () => fs.mkdtempSync(path.join(os.tmpdir(), 'vm-install-'));
  const virshStub = (marker: string, always = false) => `#!/bin/sh
case "$*" in
  *--version*) echo 10.0.0; exit 0 ;;
  *"list --all --uuid --name"*) printf '${UUID_A} web\\n'; exit 0 ;;
  *"list --all"*) ${always ? ':' : `[ -f ${marker} ] || exit 1`}; printf ' Id   Name\\n----\\n 1 web\\n'; exit 0 ;;
  *domstats*) printf "Domain: 'web'\\n  state.state=1\\n  balloon.current=131072\\n  vcpu.current=1\\n  vcpu.maximum=1\\n"; exit 0 ;;
  *dominfo*) printf 'Autostart: disable\\nManaged save: no\\n'; exit 0 ;;
  *dumpxml*) printf '<domain/>\\n'; exit 0 ;;
  *"net-info default"*) printf 'Name: default\\nActive: no\\nAutostart: yes\\n'; exit 0 ;;
  *"net-autostart"*|*"net-destroy"*) exit 0 ;;
esac
exit 1
`;

  const stubsFor = (opts: { sim?: string; laterSim?: string; aptMarker: string; virshMarker: string; always?: boolean; uid?: string; sudoOk?: boolean; calls?: string; docker?: string }) => ({
    id: `#!/bin/sh
case "$*" in *-un*) echo tester ;; *-u*) echo ${opts.uid ?? '0'} ;; *) echo tester ;; esac
`,
    dpkg: '#!/bin/sh\nexit 0\n',
    'dpkg-query': '#!/bin/sh\necho 255.4-1ubuntu8.4\n',
    sudo: opts.sudoOk === false ? '#!/bin/sh\nexit 1\n' : '#!/bin/sh\n[ "$1" = -n ] && shift\nexec "$@"\n',
    getent: '#!/bin/sh\nexit 0\n',
    usermod: '#!/bin/sh\nexit 0\n',
    systemctl: '#!/bin/sh\nexit 0\n',
    service: '#!/bin/sh\nexit 0\n',
    'apt-get': `#!/bin/sh
case "$*" in
  *"-s install"*) if [ -f ${opts.aptMarker}.after ]; then printf '%s' '${opts.laterSim ?? opts.sim ?? ''}'; else printf '%s' '${opts.sim ?? ''}'; fi; exit 0 ;;
  *update*) : > ${opts.aptMarker}.after; exit 0 ;;
  *install*) : > ${opts.aptMarker}; ${opts.calls ? `printf '%s\\n' "$*" >> ${opts.calls};` : ''} exit 0 ;;
esac
exit 0
`,
    virsh: virshStub(opts.virshMarker, opts.always),
    ...(opts.docker ? { docker: opts.docker } : {}),
  });

  const runInstall = (stubs: Record<string, string>, extra = ['host_has_kvm(){ return 0; }', 'host_has_cpu_virt(){ return 0; }']) => {
    const inv = buildScriptInvocation('linux', composedWith('install.sh', extra), {});
    return spawnSync('sh', ['-c', inv.command], {
      input: inv.stdin, encoding: 'utf8', timeout: 30_000,
      env: { ...process.env, PATH: fakePath(stubs), HOME: os.tmpdir(), BOSUN_TEST_ROOT: TEST_ROOT },
    });
  };
  const scanDoc = (stdout: string) => JSON.parse(stdout.split(/\r?\n/).reverse().find(l => l.startsWith('{"scanned_at"'))!);

  it('reports an existing libvirt and changes nothing', () => {
    const d = dir(); const aptMarker = path.join(d, 'apt');
    const r = runInstall(stubsFor({ aptMarker, virshMarker: path.join(d, 'virsh'), always: true }));
    expect(r.status, r.stderr).toBe(0);
    expect(r.stdout).toContain('libvirt is already installed and usable; nothing was changed.');
    expect(fs.existsSync(aptMarker)).toBe(false);
  });

  it('simulates, installs with --no-install-recommends, starts libvirt and scans again', () => {
    const d = dir(); const aptMarker = path.join(d, 'apt'); const calls = path.join(d, 'calls');
    const r = runInstall(stubsFor({ sim: CLEAN_SIM, aptMarker, virshMarker: aptMarker, calls }));
    expect(r.status, r.stderr).toBe(0);
    expect(r.stdout).toContain('[step] Simulating the apt install');
    expect(r.stdout).toContain('[step] The simulation shows no core package changes');
    expect(r.stdout).toContain('Installing qemu-system-x86 qemu-utils libvirt-daemon-system libvirt-clients virtinst ovmf');
    expect(r.stdout).toContain('Adding tester to the libvirt,kvm group');
    expect(r.stdout).toContain('Leaving the libvirt default NAT network off');
    expect(fs.readFileSync(calls, 'utf8')).toContain('install --no-install-recommends');
    expect(fs.readFileSync(calls, 'utf8')).not.toContain('upgrade');
    const doc = scanDoc(r.stdout);
    expect(doc.usable_csv).toBe('libvirt');
    expect(doc.install.offer).toBe(false);
    expect(doc.install_result).toMatchObject({ ok: true, target: 'libvirt', restart_required: false });
    expect(r.stdout).toMatch(/^DONE libvirt is installed/m);
  });

  it('warns about a systemd upgrade instead of pinning it, and still installs', () => {
    const d = dir(); const aptMarker = path.join(d, 'apt');
    const r = runInstall(stubsFor({ sim: SYSTEMD_SIM, aptMarker, virshMarker: aptMarker }));
    expect(r.status, r.stderr).toBe(0);
    expect(r.stdout).toContain('WARNING: the apt install would change core packages');
    expect(r.stdout).toContain('systemd 255.4-1ubuntu8.4 -> 255.4-1ubuntu8.6');
    expect(r.stdout).not.toContain('Pinning');
    expect(scanDoc(r.stdout).install_result.message).toContain("The apt simulation warned that core packages would change; the package names are in the install job's steps.");
    expect(fs.existsSync(aptMarker)).toBe(true);
  });

  it('warns again when only the refreshed package lists show a core change', () => {
    const d = dir(); const aptMarker = path.join(d, 'apt');
    const r = runInstall(stubsFor({ sim: CLEAN_SIM, laterSim: SYSTEMD_SIM, aptMarker, virshMarker: aptMarker }));
    expect(r.status, r.stderr).toBe(0);
    expect(r.stdout).toContain('Checking what apt will change after updating the lists');
    expect(r.stdout).toContain('WARNING: the apt install would change core packages');
    expect(r.stdout).toContain('systemd 255.4-1ubuntu8.4 -> 255.4-1ubuntu8.6');
    expect(fs.existsSync(aptMarker)).toBe(true);
  });

  it('warns about a kernel or Docker change and still installs', () => {
    const d = dir(); const aptMarker = path.join(d, 'apt');
    const r = runInstall(stubsFor({ sim: BAD_SIM, aptMarker, virshMarker: aptMarker }));
    expect(r.status, r.stderr).toBe(0);
    expect(r.stdout).toContain('WARNING: the apt install would change core packages');
    expect(r.stdout).toContain('It would REMOVE: docker.io 24.0.7-0ubuntu4');
    expect(r.stdout).toContain('linux-image-generic 6.8.0-31.31 -> 6.8.0-45.45');
    expect(r.stdout).toContain('restart running containers');
    expect(fs.existsSync(aptMarker)).toBe(true);
  });

  it('warns more strongly when the host runs Bosun itself, and still installs', () => {
    const d = dir(); const aptMarker = path.join(d, 'apt');
    const r = runInstall(stubsFor({ sim: BAD_SIM, aptMarker, virshMarker: aptMarker, docker: '#!/bin/sh\necho "bosun:latest bosun"\n' }));
    expect(r.status, r.stderr).toBe(0);
    expect(r.stdout).toContain('runs Bosun itself');
    expect(fs.existsSync(aptMarker)).toBe(true);
  });

  it('refuses when virtualization is off, before touching apt', () => {
    const d = dir(); const aptMarker = path.join(d, 'apt');
    const r = runInstall(stubsFor({ aptMarker, virshMarker: path.join(d, 'virsh') }), ['host_has_kvm(){ return 1; }', 'host_has_cpu_virt(){ return 1; }']);
    expect(r.status).toBe(1);
    expect(r.stdout).toContain('virtualization is off in the BIOS');
    expect(fs.existsSync(aptMarker)).toBe(false);
  });

  it('needs passwordless sudo when it does not run as root', () => {
    const d = dir();
    const r = runInstall(stubsFor({ aptMarker: path.join(d, 'apt'), virshMarker: path.join(d, 'virsh'), uid: '1000', sudoOk: false }));
    expect(r.status).toBe(1);
    expect(r.stdout).toContain('passwordless sudo');
  });
});

/** Run package fragments plus a snippet in one PowerShell session (for a pure function of a fragment). */
function runPwshSnippet(files: string[], snippet: string) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'vm-pwsh-snippet-'));
  const file = path.join(dir, 'snippet.ps1');
  const text = files.map(f => fs.readFileSync(path.join(vmDir, f), 'utf8')).join('\n') + '\n' + snippet;
  fs.writeFileSync(file, text);
  return spawnSync('pwsh', ['-NoProfile', '-NonInteractive', '-File', file], {
    encoding: 'utf8', timeout: 60_000,
    env: { ...process.env, TEMP: os.tmpdir(), TMP: os.tmpdir(), DOTNET_SYSTEM_GLOBALIZATION_INVARIANT: '1' },
  });
}

describe('the Windows install offer', () => {
  const plan = (edition: string, capable: boolean, usable = 0, installed = false) => {
    const r = runPwshSnippet(['scripts/lib/hyperv_detect.ps1', 'scripts/lib/scan.ps1'], `
      (InstallPlan ${usable} $${installed} $false '${edition}' $${capable} $false $false 'Microsoft Windows ${edition}') | ConvertTo-Json -Compress
    `);
    expect(r.status, r.stderr).toBe(0);
    return JSON.parse(r.stdout);
  };

  it('uses the Server role command and the client optional-feature command', () => {
    if (!hasPwsh) return;
    expect(plan('Server', true)).toMatchObject({ offer: true, target: 'hyperv' });
    expect(plan('Server', true).summary).toContain('Install-WindowsFeature Hyper-V -IncludeManagementTools');
    expect(plan('Pro', true).summary).toContain('Enable-WindowsOptionalFeature -Online -FeatureName Microsoft-Hyper-V-All -All -NoRestart');
    const cmds = runPwshSnippet(['scripts/lib/hyperv_detect.ps1'], `HypervInstallCommand 'Server'; HypervInstallCommand 'Pro'`);
    expect(cmds.stdout.trim().split(/\r?\n/)).toEqual([
      'Install-WindowsFeature Hyper-V -IncludeManagementTools',
      'Enable-WindowsOptionalFeature -Online -FeatureName Microsoft-Hyper-V-All -All -NoRestart',
    ]);
  });

  it('refuses Windows Home and a PC that cannot virtualize, with the reason', () => {
    if (!hasPwsh) return;
    const home = plan('Home', false);
    expect(home).toMatchObject({ offer: false, target: '' });
    expect(home.blocker).toContain('Windows Home');
    expect(home.message).toContain('this host is Microsoft Windows Home');
    const off = plan('Pro', false);
    expect(off.offer).toBe(false);
    expect(off.blocker).toContain('BIOS');
  });

  it('offers nothing when a backend is usable or the target is already installed', () => {
    if (!hasPwsh) return;
    expect(plan('Server', true, 1).offer).toBe(false);
    expect(plan('Server', true, 0, true).reason).toContain('already installed');
  });

  it('says a restart is needed until Hyper-V answers', () => {
    if (!hasPwsh) return;
    const r = runPwshSnippet(['scripts/lib/hyperv_detect.ps1'], `HypervOutcome $true $false; HypervOutcome $false $true`);
    expect(r.stdout).toContain('Restart required to finish');
    expect(r.stdout).toContain('installed and is running');
  });
});

describe('vm install.ps1', () => {
  const BASE_STUB = `
$env:ProgramData = '${os.tmpdir()}/vm-programdata'
function Get-CimInstance { param($ClassName)
  switch ($ClassName) {
    'Win32_OperatingSystem' { [pscustomobject]@{ Caption = $env:OS_CAPTION } }
    'Win32_ComputerSystem' { [pscustomobject]@{ HypervisorPresent = $true } }
    'Win32_Processor' { [pscustomobject]@{ VirtualizationFirmwareEnabled = $false } }
  }
}
function Get-Service { param($Name) if ($Name -eq 'vmms') { if ($env:INSTALLED -eq '1') { [pscustomobject]@{ Status = 'Stopped' } } else { $null } } }
function Get-Item { param($Path) [pscustomobject]@{ VersionInfo = [pscustomobject]@{ ProductVersion = '10.0.26100.1' } } }
function Get-VM { param($ErrorAction) throw 'The Hyper-V Virtual Machine Management service is not running' }
function Get-Command { param($Name,$ErrorAction) if ($Name -eq 'Get-VM') { if ($env:INSTALLED -eq '1') { [pscustomobject]@{ Name = 'Get-VM' } } else { return } } else { Microsoft.PowerShell.Core\\Get-Command $Name } }
function Get-WindowsOptionalFeature { param([switch]$Online,$FeatureName) [pscustomobject]@{ State = $(if ($env:INSTALLED -eq '1') { 'EnablePending' } else { 'Disabled' }) } }
function Test-Path { param($Path) $Path -like '*vm-install-result.json' }
function Get-ChildItem { param($Path) }
function New-Item { param($ItemType,[switch]$Force,$Path) [void][System.IO.Directory]::CreateDirectory([string]$Path) }
function Remove-Item { param($Path,[switch]$Force,$ErrorAction) }
function Register-ScheduledTask { param($TaskName,$Action,$Principal,$Settings,[switch]$Force)
  $env:REGISTERED = '1'; $env:INSTALLED = '1'
  $d = Join-Path $env:ProgramData 'Bosun'; [void][System.IO.Directory]::CreateDirectory($d)
  Set-Content -Path (Join-Path $d 'vm-install-result.json') -Value '{"state":"done","restart_required":true}' -Encoding ASCII
}
function Start-ScheduledTask { param($TaskName) }
function Get-ScheduledTask { param($TaskName,$ErrorAction) [pscustomobject]@{ State = 'Ready' } }
function Unregister-ScheduledTask { param($TaskName,$Confirm,$ErrorAction) }
function New-ScheduledTaskAction { param($Execute,$Argument) [pscustomobject]@{} }
function New-ScheduledTaskPrincipal { param($UserId,$LogonType,$RunLevel) [pscustomobject]@{} }
function New-ScheduledTaskSettingsSet { param($ExecutionTimeLimit,[switch]$AllowStartIfOnBatteries,[switch]$DontStopIfGoingOnBatteries) [pscustomobject]@{} }
$env:INSTALLED = ''
$env:REGISTERED = ''
`;
  const runInstallPs = (caption: string, extra = '') => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'vm-pwsh-install-'));
    const file = path.join(dir, 'install-test.ps1');
    const parts = ['scripts/lib/hyperv_detect.ps1', 'scripts/lib/scan.ps1', 'scripts/install.ps1']
      .map(f => fs.readFileSync(path.join(vmDir, f), 'utf8'));
    fs.writeFileSync(file, `${BASE_STUB}\n$env:OS_CAPTION = '${caption}'\n${extra}\n${parts.join('\n')}`);
    return spawnSync('pwsh', ['-NoProfile', '-NonInteractive', '-File', file], {
      encoding: 'utf8', timeout: 60_000,
      env: { ...process.env, TEMP: os.tmpdir(), TMP: os.tmpdir(), DOTNET_SYSTEM_GLOBALIZATION_INVARIANT: '1' },
    });
  };

  it('installs with the Server role command and ends with Restart required', () => {
    if (!hasPwsh) return;
    const r = runInstallPs('Microsoft Windows Server 2025 Datacenter');
    expect(r.status, r.stderr).toBe(0);
    expect(r.stdout).toContain('Installing Hyper-V with Install-WindowsFeature Hyper-V -IncludeManagementTools');
    expect(r.stdout).toContain('Install started on the host');
    expect(r.stdout).toContain('Restart required to finish');
    const doc = JSON.parse(r.stdout.split(/\r?\n/).find(l => l.startsWith('{"scanned_at"'))!);
    expect(doc.restart_required).toBe(true);
    expect(doc.install.offer).toBe(false);
    expect(doc.install_result).toMatchObject({ ok: true, target: 'hyperv', restart_required: true });
    expect(r.stdout).not.toContain('Restart-Computer');
  });

  it('uses the client optional-feature command on Windows Pro', () => {
    if (!hasPwsh) return;
    const r = runInstallPs('Microsoft Windows 11 Pro');
    expect(r.status, r.stderr).toBe(0);
    expect(r.stdout).toContain('Installing Hyper-V with Enable-WindowsOptionalFeature -Online -FeatureName Microsoft-Hyper-V-All -All -NoRestart');
  });

  it('reports an existing Hyper-V and changes nothing', () => {
    if (!hasPwsh) return;
    const extra = `
function Get-VM { param($ErrorAction) @([pscustomobject]@{ Name = 'vm1'; State = 'Running' }) }
function Get-Service { param($Name) [pscustomobject]@{ Status = 'Running' } }
function Get-Command { param($Name,$ErrorAction) if ($Name -eq 'Get-VM') { [pscustomobject]@{ Name = 'Get-VM' } } else { Microsoft.PowerShell.Core\\Get-Command $Name } }
`;
    const r = runInstallPs('Microsoft Windows Server 2025 Datacenter', extra);
    expect(r.status, r.stderr).toBe(0);
    expect(r.stdout).toContain('already installed and usable; nothing was changed.');
    expect(r.stdout).not.toContain('Install started on the host');
  });

  it('refuses Windows Home before creating a scheduled task', () => {
    if (!hasPwsh) return;
    const r = runInstallPs('Microsoft Windows 11 Home');
    expect(r.status).toBe(1);
    expect(r.stdout).toContain('ERROR:');
    expect(r.stdout).toContain('Windows Home');
    expect(r.stdout).not.toContain('Install started on the host');
  });
});


describe('vm PowerShell scripts', () => {
  it.each(['detect.ps1', 'vms.ps1', 'control.ps1', 'settings.ps1', 'install.ps1', 'display.ps1', 'console-screenshot.ps1', 'console-input.ps1', 'snapshot-create.ps1', 'snapshot-revert.ps1', 'snapshot-delete.ps1', 'snapshot-rename.ps1', 'checkpoint-settings.ps1', 'networks.ps1', 'net-switch.ps1', 'net-switch-edit.ps1', 'net-confirm.ps1', 'lib/hyperv.ps1', 'lib/hyperv_detect.ps1', 'lib/hyperv_console.ps1', 'lib/hyperv_snapshots.ps1', 'lib/scan.ps1', 'lib/net_hyperv.ps1'])('%s parses', (file) => {
    if (!hasPwsh) return;
    const target = path.join(vmDir, 'scripts', file).replace(/'/g, "''");
    const r = spawnSync('pwsh', ['-NoProfile', '-Command',
      `$e=$null; $null=[System.Management.Automation.Language.Parser]::ParseFile('${target}', [ref]$null, [ref]$e); if ($e) { $e | ForEach-Object { $_.Message }; exit 1 }`],
    { encoding: 'utf8' });
    expect(r.status, r.stdout + r.stderr).toBe(0);
  });

  it('always scopes Get-VMNetworkAdapter to a VM, the management OS or -All', () => {
    for (const file of ['networks.ps1', 'net-switch.ps1', 'net-switch-edit.ps1', 'settings.ps1', 'create-iso.ps1', 'lib/hyperv.ps1']) {
      const text = fs.readFileSync(path.join(vmDir, 'scripts', file), 'utf8');
      const re = /Get-VMNetworkAdapter(?!Vlan)\b([^\n|;]*)/g;
      let m: RegExpExecArray | null;
      while ((m = re.exec(text))) {
        expect(m[1], file + ': ' + m[0]).toMatch(/-(All|VM|VMName|ManagementOS)\b/);
      }
    }
  });

  it('shapes Hyper-V rows the way the widget reads them, with the real autostart value', () => {
    const text = composed('vms.ps1');
    for (const key of ['Get-VM', 'MemoryAssigned', 'MemoryStartup', 'Uptime.TotalSeconds', 'KVPItems', 'ProcessorCount', 'AutomaticStartAction', 'Get-VMHardDiskDrive', 'Get-VHD', 'FmtUp']) {
      expect(text).toContain(key);
    }
    for (const value of ["'always'", "'if-running'", "'never'"]) expect(text).toContain(value);
    if (!hasPwsh) return;
    const r = runPwsh(HYPERV_STUB, 'vms.ps1', { backends: 'hyperv' });
    expect(r.status, r.stderr).toBe(0);
    const doc = JSON.parse(r.stdout);
    expect(doc.total).toBe(3);
    expect(doc.running).toBe(1);
    expect(doc.summary_text).toBe('Hyper-V 1/3 running');
    expect(doc.vms[0]).toMatchObject({
      backend: 'hyperv', backend_name: 'Hyper-V', id: UUID_A, name: 'test-nested-a', state: 'running',
      vcpus: 1, memory_mb: 128, memory_text: '128 MiB', disk_gb: 0, disk_text: '—', uptime: 3600, autostart: 'never', os: 'Ubuntu 24.04', kind: 'vm', access: '',
      console: 'snapshot', console_available: true, console_note: '', dynamic_memory: false,
      nics: [{ id: 'Network Adapter', name: 'Network Adapter', mac: '00-15-5D-00-00-01', network: 'switch=Lab', label: 'Network Adapter (switch=Lab) 00-15-5D-00-00-01' }],
    });
    expect(doc.vms[1]).toMatchObject({ state: 'shut off', vcpus: 2, memory_mb: 512, uptime: null, autostart: 'if-running', os: '' });
    expect(doc.vms[2]).toMatchObject({ autostart: 'always' });
    expect(doc.running_vms.map((v: { name: string }) => v.name)).toEqual(['test-nested-a']);
    expect(doc.backends).toEqual([{ id: 'hyperv', name: 'Hyper-V', ok: true, vm_count: 3, note: '' }]);
    expect(doc.missing).toEqual([]);
  });

  it('maps the real AutomaticStartAction values: Start is always, not never', () => {
    const text = composed('vms.ps1');
    expect(text).toContain("'^(Start|Always)$'");
    if (!hasPwsh) return;
    // The Hyper-V enum is Nothing / StartIfRunning / Start: a VM set to start with the host reported "never" before.
    const stub = `
function Get-Service { param($Name) [pscustomobject]@{ Status = 'Running' } }
function Get-VM { param($ErrorAction, $Id)
  [pscustomobject]@{ Id = [guid]'${UUID_A}'; Name = 'test-nested-a'; State = 'Off'; ProcessorCount = 1
    MemoryAssigned = 0; MemoryStartup = 134217728; Uptime = $null
    AutomaticStartAction = 'Start'; KVPItems = @() },
  [pscustomobject]@{ Id = [guid]'${UUID_B}'; Name = 'test-nested-b'; State = 'Off'; ProcessorCount = 1
    MemoryAssigned = 0; MemoryStartup = 134217728; Uptime = $null
    AutomaticStartAction = 'StartIfRunning'; KVPItems = @() },
  [pscustomobject]@{ Id = [guid]'${UUID_C}'; Name = 'test-nested-c'; State = 'Off'; ProcessorCount = 1
    MemoryAssigned = 0; MemoryStartup = 134217728; Uptime = $null
    AutomaticStartAction = 'Nothing'; KVPItems = @() }
}
function Get-VMHardDiskDrive { param($VM) }
`;
    const r = runPwsh(stub, 'vms.ps1', { backends: 'hyperv' });
    expect(r.status, r.stderr).toBe(0);
    const doc = JSON.parse(r.stdout);
    expect(doc.vms.map((v: { autostart: string }) => v.autostart)).toEqual(['always', 'if-running', 'never']);
  });

  it('says a Hyper-V host that stopped answering needs a rescan', () => {
    const text = composed('vms.ps1');
    expect(text).toContain('Hyper-V no longer answers for this account; Rescan to look again');
    if (!hasPwsh) return;
    const stubs = `function Get-Command { param($Name,$ErrorAction) if ($Name -eq 'Get-VM') { [pscustomobject]@{ Name = 'Get-VM' } } else { Microsoft.PowerShell.Core\\Get-Command $Name } }
function Get-Service { param($Name) [pscustomobject]@{ Status = 'Running' } }
function Get-VM { param($ErrorAction) throw 'Access denied' }
`;
    const r = runPwsh(stubs, 'vms.ps1', { backends: 'hyperv' });
    const doc = JSON.parse(r.stdout);
    expect(doc.missing).toEqual(['hyperv']);
    expect(doc.backends[0].note).toContain('Rescan');
    expect(doc.summary_text).toBe('Hyper-V not answering');
  });

  it('reports a missing or stopped Hyper-V as not answering, never as a stale list', () => {
    const text = composed('vms.ps1');
    expect(text).toContain('Hyper-V is no longer installed');
    expect(text).toContain('Hyper-V is not running');
    if (!hasPwsh) return;
    const cases = [
      ['Get-VM missing', `function Get-Command { param($Name,$ErrorAction) if ($Name -eq 'Get-VM') { return } else { Microsoft.PowerShell.Core\\Get-Command $Name } }
function Get-Service { param($Name) [pscustomobject]@{ Status = 'Running' } }
`, 'no longer installed'],
      ['vmms missing', `function Get-Command { param($Name,$ErrorAction) [pscustomobject]@{ Name = 'Get-VM' } }
function Get-Service { param($Name) $null }
`, 'no longer installed'],
      ['vmms stopped', `function Get-Command { param($Name,$ErrorAction) [pscustomobject]@{ Name = 'Get-VM' } }
function Get-Service { param($Name) [pscustomobject]@{ Status = 'Stopped' } }
`, 'not running'],
    ] as const;
    for (const [label, stubs, note] of cases) {
      const r = runPwsh(stubs, 'vms.ps1', { backends: 'hyperv' });
      expect(r.status, label + ': ' + r.stderr).toBe(0);
      const doc = JSON.parse(r.stdout);
      expect(doc.vms, label).toEqual([]);
      expect(doc.missing, label).toEqual(['hyperv']);
      expect(doc.backends[0].ok, label).toBe(false);
      expect(doc.backends[0].note, label).toContain(note);
      expect(doc.summary_text, label).toBe('Hyper-V not answering');
    }
  });

  it('scans Windows: Hyper-V usable with the vmms.exe version, WSL absent without a distribution', () => {
    const text = composed('detect.ps1');
    for (const key of ['vmms.exe', 'ProductVersion', 'Lxss', 'HypervisorPresent', 'usable_csv', 'VBoxManage.exe']) {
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

    // A VirtualBox that is installed is reported, with `usable` false, so nothing ever polls it.
    const installed = runPwsh(`${DETECT_STUB}
function Test-Path { param($Path) $Path -like '*Oracle\\VirtualBox\\VBoxManage.exe' }
`, 'detect.ps1');
    const vbox = JSON.parse(installed.stdout).backends.find((b: { id: string }) => b.id === 'virtualbox');
    expect(vbox).toMatchObject({ installed: true, usable: false, state: 'installed' });
    expect(vbox.note).toBe('VirtualBox was detected, not supported yet');
    expect(JSON.parse(installed.stdout).usable_csv).toBe('hyperv');
  });

  it('refuses a backend it does not manage on Windows, and never acts on a bad id', () => {
    const text = composed('control.ps1');
    expect(text).toContain('if ($id -notmatch');
    expect(text).toContain('HVControl $op');
    expect(text).not.toContain('VBoxControl');
    if (!hasPwsh) return;
    const parked = runPwsh('', 'control.ps1', { id: UUID_A, backend: 'virtualbox', op: 'start' });
    expect(parked.status).toBe(2);
    expect(parked.stdout.trim()).toBe('ERROR: unsupported backend');
    const bad = runPwsh('', 'control.ps1', { id: 'test-vbox-a', backend: 'hyperv', op: 'start' });
    expect(bad.status).toBe(2);
    expect(bad.stdout.trim()).toBe('ERROR: invalid VM id');
  });
});


// ---- host networks (VM 0.10.0) -----------------------------------------------------------------------------------
describe('vm host networks', () => {
  const { packages, errors } = readBundledPackages(root, ['vm']);
  const manifest = packages[0]?.manifest;
  const spec = manifest?.widgets[0].spec;
  const action = (id: string) => (spec?.actions ?? []).find(a => a.id === id);

  /** Run a Linux script with extra environment (SSH_CONNECTION) as well as the fake PATH. */
  function runWith(name: string, params: Record<string, string>, stubs: Record<string, string>, extraEnv: Record<string, string>) {
    const inv = buildScriptInvocation('linux', composed(name), params);
    return spawnSync('sh', ['-c', inv.command], {
      input: inv.stdin, encoding: 'utf8', timeout: 30_000,
      env: { ...process.env, PATH: fakePath(stubs), HOME: os.tmpdir(), BOSUN_TEST_ROOT: TEST_ROOT, BOSUN_NET_WAIT_SEC: '0', ...extraEnv },
    });
  }

  it('validates, declares vm.network and the cached networks dataset', () => {
    expect(errors).toEqual([]);
    expect(manifest?.permissions.find(p => p.id === 'vm.network')).toMatchObject({
      label: 'Manage host networks', group: 'Virtual Machines', defaultLevel: 'admin', risk: 'high', scope: 'server',
    });
    expect(manifest?.permissions.find(p => p.id === 'vm.network')?.description).toContain('cut Bosun');
    expect(spec?.datasets?.networks).toMatchObject({ script: 'networks', cacheSec: 15, permission: 'vm.view' });
    expect(scriptSpec('networks').linux).toBe('scripts/networks.sh');
    expect(scriptSpec('networks').windows).toBe('scripts/networks.ps1');
  });

  it('exposes every network action under vm.network, with a confirm and a dataset refresh', () => {
    const ids = ['net_create', 'net_start', 'net_stop', 'net_autostart', 'net_delete', 'net_edit',
      'bridge_create', 'bridge_delete', 'vlan_create', 'vlan_delete',
      'switch_create', 'switch_delete', 'switch_edit', 'nat_create', 'nat_delete'];
    for (const id of ids) {
      const a = action(id);
      expect(a, id).toBeTruthy();
      expect(a!.permission, id).toBe('vm.network');
      expect(a!.kind, id).toBe('script');
      expect(a!.confirm, id).toBeTruthy();
      expect(a!.confirm!.title, id).toContain('{');
      expect(a!.invalidates, id).toContain('networks');
    }
    expect(action('net_confirm')).toMatchObject({ permission: 'vm.network', kind: 'script' });
  });

  it('accepts direct=<nic> in the network pickers and offers a VLAN tag in settings', () => {
    for (const id of ['create_iso', 'create_cloud', 'settings']) {
      const net = (action(id)!.params as Record<string, { pattern?: string }>).network;
      expect(net.pattern, id).toContain('direct=');
      expect(net.pattern, id).toContain('switch=');
      expect(net.pattern, id).toContain('bridge=');
    }
    const vlan = (action('settings')!.params as Record<string, { linePattern?: string }>).vlan;
    expect(vlan.linePattern).toContain('trunk:');
    expect(JSON.stringify(spec?.screens?.settings)).toContain('"name":"vlan"');
  });

  it('adds a Networks page reachable from the menu, with tabs and the networks dataset', () => {
    const screen = spec?.screens?.networks as unknown as { kind: string; load: Record<string, { dataset: string }>; blocks: { type: string }[] };
    expect(screen.kind).toBe('page');
    expect(screen.load.networks).toMatchObject({ dataset: 'networks' });
    expect(screen.blocks.some(b => b.type === 'tabs')).toBe(true);
    expect(spec?.menu?.find(m => m.id === 'networks')).toMatchObject({ screen: 'networks', permission: 'vm.view', label: 'Networks' });
  });

  it('generates vm__networks and vm__net_create MCP tools', () => {
    if (!spec || !manifest) throw new Error('the vm spec did not validate');
    const tools = buildWidgetTools([{
      type: 'vm', displayName: 'Virtual Machines', packageId: 'vm', spec,
      permissionLabels: Object.fromEntries(manifest.permissions.map(p => [p.id, p.label])),
      permissionRisks: Object.fromEntries(manifest.permissions.map(p => [p.id, p.risk])),
    }], () => true);
    const byName = Object.fromEntries(tools.map(t => [t.name, t]));
    expect(byName.vm__networks).toMatchObject({ kind: 'dataset', datasetId: 'networks', permission: 'vm.view' });
    expect(byName.vm__net_create).toMatchObject({ kind: 'action', actionId: 'net_create', permission: 'vm.network', requiresConfirm: true });
  });

  it('reads the captured ip -j addr / ip -j link / ip -j route fixtures', () => {
    const lib = fs.readFileSync(path.join(vmDir, 'scripts/lib/common.sh'), 'utf8') + '\n'
      + fs.readFileSync(path.join(vmDir, 'scripts/lib/net_common.sh'), 'utf8');
    const snippet = lib + `
addr=$(nc_ip_addr_rows < ${JSON.stringify(path.join(fixtures, 'ip-addr.json'))})
printf 'eth0:%s\\n' "$(printf '%s\\n' "$addr" | grep '^eth0|')"
printf 'def:%s\\n' "$(nc_default_route_iface < ${JSON.stringify(path.join(fixtures, 'ip-route.json'))})"
printf 'ssh:%s\\n' "$(nc_ssh_iface 192.168.1.10 "$addr")"
printf 'cls:%s|%s|%s|%s|%s|%s\\n' "$(nc_classify docker0)" "$(nc_classify virbr0)" "$(nc_classify br-vlan100)" "$(nc_classify eth0)" "$(nc_classify br-0123456789ab)" "$(nc_classify br-lab)"
printf 'links:%s\\n' "$(nc_ip_link_rows < ${JSON.stringify(path.join(fixtures, 'ip-link.json'))} | grep '^eth0.100|')"
`;
    const r = runSh(snippet);
    expect(r.status, r.stderr).toBe(0);
    expect(r.stdout).toContain('eth0:eth0|52:54:00:12:34:56|UP|192.168.1.10/24');
    expect(r.stdout).toContain('def:eth0');
    expect(r.stdout).toContain('ssh:eth0');
    expect(r.stdout).toContain('cls:docker|libvirt|bosun|system|docker|system');
    expect(r.stdout).toContain('links:eth0.100|vlan|br-vlan100|100|eth0');
  });

  it('lists the host networks, marks Docker/libvirt ownership and the default-route/SSH NIC', () => {
    fs.mkdirSync(path.join(TEST_ROOT, 'etc/netplan'), { recursive: true });
    const ip = `#!/bin/sh
case "$*" in
  "-j addr") cat ${JSON.stringify(path.join(fixtures, 'ip-addr.json'))} ;;
  "-j link"|"-j -d link") cat ${JSON.stringify(path.join(fixtures, 'ip-link.json'))} ;;
  "-j route") cat ${JSON.stringify(path.join(fixtures, 'ip-route.json'))} ;;
esac
exit 1
`;
    const r = runWith('networks.sh', { access: 'direct' }, { ip, netplan: '#!/bin/sh\nexit 0\n' },
      { SSH_CONNECTION: '10.0.0.5 5555 192.168.1.10 22' });
    expect(r.status, r.stderr).toBe(0);
    const doc = JSON.parse(r.stdout);
    expect(doc.manager).toBe('netplan');
    expect(doc.has_docker).toBe(true);
    expect(doc.docker_interfaces).toContain('docker0');
    expect(doc.nics.find((n: { name: string }) => n.name === 'eth0')).toMatchObject({ default_route: true, ssh: true, protected: true, owned_by: 'system' });
    // vnet0 is a libvirt tap: it belongs with the virtual interfaces, not with the physical NICs.
    expect(doc.nics.some((n: { name: string }) => n.name === 'vnet0')).toBe(false);
    expect(doc.virtual.find((n: { name: string }) => n.name === 'vnet0')).toMatchObject({ owned_by: 'libvirt', protected: true });
    expect(doc.bridges.find((b: { name: string }) => b.name === 'docker0')).toMatchObject({ owned_by: 'docker', protected: true });
    expect(doc.vlans.find((v: { name: string }) => v.name === 'eth0.100')).toMatchObject({ parent: 'eth0', vlan_id: 100, master: 'br-vlan100' });
  });

  it('refuses Docker-owned interfaces and a protected parent without i_understand', () => {
    fs.mkdirSync(path.join(TEST_ROOT, 'etc/netplan'), { recursive: true });
    const stubs = {
      ip: `#!/bin/sh
case "$*" in
  "-j addr") cat ${JSON.stringify(path.join(fixtures, 'ip-addr.json'))} ;;
  "-j route") cat ${JSON.stringify(path.join(fixtures, 'ip-route.json'))} ;;
esac
exit 1
`,
      netplan: '#!/bin/sh\nexit 0\n',
    };
    const docker = runWith('net-host.sh', { op: 'vlan_create', parent: 'docker0', vlan_id: '100', i_understand: 'true' }, stubs,
      { SSH_CONNECTION: '10.0.0.5 5555 192.168.1.10 22' });
    expect(docker.status).toBe(1);
    expect(docker.stdout).toContain('ERROR: docker0 is owned by Docker');
    const risky = runWith('net-host.sh', { op: 'vlan_create', parent: 'eth0', vlan_id: '100', i_understand: 'false' }, stubs,
      { SSH_CONNECTION: '10.0.0.5 5555 192.168.1.10 22' });
    expect(risky.status).toBe(1);
    expect(risky.stdout).toContain('carries the default route or Bosun');
    const short = runWith('net-host.sh', { op: 'vlan_create', parent: 'eth0', vlan_id: '100', i_understand: 'true', confirm_sec: '10' }, stubs,
      { SSH_CONNECTION: '10.0.0.5 5555 192.168.1.10 22' });
    expect(short.status).toBe(1);
    expect(short.stdout).toContain('confirm_sec must be between 15 and 600');
  });

  it('creates a bridge without an uplink without staging a rollback', () => {
    fs.mkdirSync(path.join(TEST_ROOT, 'etc/netplan'), { recursive: true });
    fs.rmSync(path.join(TEST_ROOT, 'run/bosun-net/pending'), { force: true });
    const ip = `#!/bin/sh
case "$*" in
  "-j addr") cat ${JSON.stringify(path.join(fixtures, 'ip-addr.json'))} ;;
  "-j route") cat ${JSON.stringify(path.join(fixtures, 'ip-route.json'))} ;;
  "link show br-t6") exit 1 ;;
  "-o link show type bridge") exit 0 ;;
esac
exit 1
`;
    const r = runWith('net-host.sh', { op: 'bridge_create', name: 'br-t6', uplink: '', stp: 'false', vlan_filtering: 'false', i_understand: 'false', confirm_sec: '30' },
      { ip, netplan: '#!/bin/sh\nexit 0\n' }, { SSH_CONNECTION: '10.0.0.5 5555 192.168.1.10 22' });
    expect(r.status, r.stdout).toBe(0);
    expect(r.stdout).toContain('DONE The bridge br-t6 was created.');
    expect(r.stdout).not.toContain('PENDING');
    expect(fs.existsSync(path.join(TEST_ROOT, 'run/bosun-net/pending'))).toBe(false);
  });

  it('creates a VLAN with netplan, arms a rollback and keeps it when the host still answers', () => {
    fs.mkdirSync(path.join(TEST_ROOT, 'etc/netplan'), { recursive: true });
    const stateDir = path.join(TEST_ROOT, 'run/bosun-net');
    fs.mkdirSync(stateDir, { recursive: true });
    const staleMarker = path.join(stateDir, 'confirmed-stale');
    const staleScript = path.join(stateDir, 'rollback-stale.sh');
    fs.writeFileSync(staleMarker, '');
    fs.writeFileSync(staleScript, '#!/bin/sh\nexit 0\n');
    const old = new Date(Date.now() - 2 * 86400_000);
    fs.utimesSync(staleMarker, old, old);
    fs.utimesSync(staleScript, old, old);
    const stubs = {
      ip: `#!/bin/sh
case "$*" in
  "-j addr") cat ${JSON.stringify(path.join(fixtures, 'ip-addr.json'))} ;;
  "-j route") cat ${JSON.stringify(path.join(fixtures, 'ip-route.json'))} ;;
esac
exit 1
`,
      netplan: '#!/bin/sh\nexit 0\n',
      'systemd-run': '#!/bin/sh\nexit 0\n',
    };
    const r = runWith('net-host.sh', { op: 'vlan_create', parent: 'eth0', vlan_id: '321', bridge: 'br-vlan321', i_understand: 'true', confirm_sec: '30' }, stubs,
      { SSH_CONNECTION: '10.0.0.5 5555 192.168.1.10 22' });
    expect(r.status, r.stdout).toBe(0);
    // Every host-network action prunes old state, not only net_confirm.
    expect(fs.existsSync(staleMarker)).toBe(false);
    expect(fs.existsSync(staleScript)).toBe(false);
    expect(r.stdout).toContain('DONE The VLAN interface eth0.321 was created');
    expect(r.stdout).toContain('kept');
    const file = path.join(TEST_ROOT, 'etc/netplan/90-bosun-eth0.321.yaml');
    const yaml = fs.readFileSync(file, 'utf8');
    expect(yaml).toContain('eth0.321:');
    expect(yaml).toContain('link: eth0');
    expect(yaml).toContain('br-vlan321:');
    const state = path.join(TEST_ROOT, 'run/bosun-net');
    expect(fs.existsSync(path.join(state, 'pending'))).toBe(true);
    const pendingText = fs.readFileSync(path.join(state, 'pending'), 'utf8');
    expect(pendingText).toContain('vlan_create');
    const token = pendingText.split('|')[0];
    expect(r.stdout).toContain(`PENDING ${token} 30`);
    const body = fs.readFileSync(path.join(state, `rollback-${token}.sh`), 'utf8');
    // The change is not confirmed by the session that made it: a separate action (over a new connection) does that.
    const wrong = runWith('net-confirm.sh', { token: 'nope', access: 'direct' }, stubs,
      { SSH_CONNECTION: '10.0.0.5 5555 192.168.1.10 22' });
    expect(wrong.status).toBe(1);
    expect(wrong.stdout).toContain('not confirming');
    expect(fs.existsSync(path.join(state, 'pending'))).toBe(true);
    const confirm = runWith('net-confirm.sh', { access: 'direct' }, stubs,
      { SSH_CONNECTION: '10.0.0.5 5555 192.168.1.10 22' });
    expect(confirm.status, confirm.stdout).toBe(0);
    expect(confirm.stdout).toContain('Kept the pending network change');
    expect(fs.existsSync(path.join(state, 'pending'))).toBe(false);
    expect(fs.readdirSync(state).some(n => n.startsWith('confirmed-'))).toBe(true);
    // A confirmed change no longer needs its restore script.
    expect(fs.existsSync(path.join(state, `rollback-${token}.sh`))).toBe(false);
    const delBridge = body.indexOf("ip link delete 'br-vlan321' type bridge");
    const delVlan = body.indexOf("ip link delete 'eth0.321'");
    const apply = body.indexOf('netplan apply');
    expect(delBridge).toBeGreaterThan(-1);
    expect(delVlan).toBeGreaterThan(delBridge);
    expect(apply).toBeGreaterThan(delVlan);
    expect(fs.existsSync(path.join(state, `rollback-${token}.sh`))).toBe(false);
  });

  it('reports a late confirmation as already rolled back', () => {
    const state = path.join(TEST_ROOT, 'run/bosun-net');
    fs.mkdirSync(state, { recursive: true });
    fs.rmSync(path.join(state, 'pending'), { force: true });
    fs.writeFileSync(path.join(state, 'rolledback-late-token'), 'rolled back\n');
    const stubs = {
      ip: `#!/bin/sh
case "$*" in
  "-j addr") cat ${JSON.stringify(path.join(fixtures, 'ip-addr.json'))} ;;
  "-j route") cat ${JSON.stringify(path.join(fixtures, 'ip-route.json'))} ;;
esac
exit 1
`,
      systemctl: '#!/bin/sh\nexit 0\n',
    };
    const r = runWith('net-confirm.sh', { token: 'late-token', access: 'direct' }, stubs,
      { SSH_CONNECTION: '10.0.0.5 5555 192.168.1.10 22' });
    expect(r.status).toBe(1);
    expect(r.stdout).toContain('already rolled back');
    expect(fs.existsSync(path.join(state, 'confirmed-late-token'))).toBe(false);
    expect(fs.existsSync(path.join(state, 'rolledback-late-token'))).toBe(false);
  });

  it('prunes confirmed markers and restore scripts older than a day', () => {
    const state = path.join(TEST_ROOT, 'run/bosun-net');
    fs.mkdirSync(state, { recursive: true });
    fs.rmSync(path.join(state, 'pending'), { force: true });
    const marker = path.join(state, 'confirmed-old-token');
    const script = path.join(state, 'rollback-old-token.sh');
    const backup = path.join(state, 'backup-bridge-old.yaml');
    const dropin = path.join(state, 'dropin-bridge-old');
    fs.writeFileSync(marker, '');
    fs.writeFileSync(script, '#!/bin/sh\nexit 0\n');
    fs.writeFileSync(backup, 'network: {}\n');
    fs.mkdirSync(dropin, { recursive: true });
    fs.writeFileSync(path.join(dropin, '50-bosun-dhcp.conf'), '');
    const old = new Date(Date.now() - 2 * 86400_000);
    for (const p of [marker, script, backup, dropin]) fs.utimesSync(p, old, old);
    const stubs = {
      ip: `#!/bin/sh
case "$*" in
  "-j addr") cat ${JSON.stringify(path.join(fixtures, 'ip-addr.json'))} ;;
  "-j route") cat ${JSON.stringify(path.join(fixtures, 'ip-route.json'))} ;;
esac
exit 1
`,
      systemctl: '#!/bin/sh\nexit 0\n',
    };
    const r = runWith('net-confirm.sh', { access: 'direct' }, stubs,
      { SSH_CONNECTION: '10.0.0.5 5555 192.168.1.10 22' });
    expect(r.status).toBe(1);
    expect(r.stdout).toContain('No network change is waiting');
    expect(fs.existsSync(marker)).toBe(false);
    expect(fs.existsSync(script)).toBe(false);
    expect(fs.existsSync(backup)).toBe(false);
    expect(fs.existsSync(dropin)).toBe(false);
  });

  it('removes a bridge_delete backup when the delete is confirmed', () => {
    const state = path.join(TEST_ROOT, 'run/bosun-net');
    fs.mkdirSync(state, { recursive: true });
    fs.rmSync(path.join(state, 'pending'), { force: true });
    fs.writeFileSync(path.join(state, 'pending'), 'tok-bdel|bridge_delete br-old|9999999999\n');
    const backup = path.join(state, 'backup-bridge-br-old.yaml');
    const dropin = path.join(state, 'dropin-bridge-br-old');
    fs.writeFileSync(backup, 'network: {}\n');
    fs.mkdirSync(dropin, { recursive: true });
    fs.writeFileSync(path.join(dropin, '50-bosun-dhcp.conf'), '');
    const stubs = {
      ip: `#!/bin/sh
case "$*" in
  "-j addr") cat ${JSON.stringify(path.join(fixtures, 'ip-addr.json'))} ;;
  "-j route") cat ${JSON.stringify(path.join(fixtures, 'ip-route.json'))} ;;
esac
exit 1
`,
      systemctl: '#!/bin/sh\nexit 0\n',
    };
    const r = runWith('net-confirm.sh', { token: 'tok-bdel', access: 'direct' }, stubs,
      { SSH_CONNECTION: '10.0.0.5 5555 192.168.1.10 22' });
    expect(r.status, r.stdout).toBe(0);
    expect(r.stdout).toContain('Kept the pending network change');
    expect(fs.existsSync(backup)).toBe(false);
    expect(fs.existsSync(dropin)).toBe(false);
  });

  it('with an explicit token ignores an unrelated old rolledback marker', () => {
    const state = path.join(TEST_ROOT, 'run/bosun-net');
    fs.mkdirSync(state, { recursive: true });
    fs.rmSync(path.join(state, 'pending'), { force: true });
    fs.writeFileSync(path.join(state, 'rolledback-old-token'), '');
    const stubs = {
      ip: `#!/bin/sh
case "$*" in
  "-j addr") cat ${JSON.stringify(path.join(fixtures, 'ip-addr.json'))} ;;
  "-j route") cat ${JSON.stringify(path.join(fixtures, 'ip-route.json'))} ;;
esac
exit 1
`,
      systemctl: '#!/bin/sh\nexit 0\n',
    };
    const r = runWith('net-confirm.sh', { token: 'wanted-token', access: 'direct' }, stubs,
      { SSH_CONNECTION: '10.0.0.5 5555 192.168.1.10 22' });
    expect(r.status).toBe(1);
    expect(r.stdout).toContain('No network change is waiting');
    expect(r.stdout).not.toContain('already rolled back');
    fs.rmSync(path.join(state, 'rolledback-old-token'), { force: true });
  });

  it('reads a pending network change through sudo when the state directory is not readable by the SSH user', () => {
    const state = path.join(TEST_ROOT, 'run/bosun-net');
    fs.mkdirSync(state, { recursive: true });
    fs.rmSync(path.join(state, 'pending'), { force: true });
    const sudoLog = path.join(TEST_ROOT, 'sudo.log');
    fs.rmSync(sudoLog, { force: true });
    const stubs = {
      id: '#!/bin/sh\necho 1000\n',
      sudo: `#!/bin/sh
shift
case "$*" in
  "test -e "*"/pending"|"test -f "*"/pending") exit 0 ;;
  "test -e "*|"test -f "*) exit 1 ;;
  "cat "*) printf 'tok|vlan_create eth0.321|9999999999\\n' ;;
  "systemctl stop "*) echo "$*" >> ${JSON.stringify(sudoLog)} ;;
esac
exit 0
`,
      systemctl: '#!/bin/sh\nexit 0\n',
      ip: `#!/bin/sh
case "$*" in
  "-j addr") cat ${JSON.stringify(path.join(fixtures, 'ip-addr.json'))} ;;
  "-j route") cat ${JSON.stringify(path.join(fixtures, 'ip-route.json'))} ;;
esac
exit 1
`,
      netplan: '#!/bin/sh\nexit 0\n',
    };
    const r = runWith('net-confirm.sh', { access: 'direct' }, stubs,
      { SSH_CONNECTION: '10.0.0.5 5555 192.168.1.10 22' });
    expect(r.status, r.stdout).toBe(0);
    expect(r.stdout).toContain('Kept the pending network change');
    expect(fs.readFileSync(sudoLog, 'utf8')).toContain('systemctl stop bosun-net-tok.timer bosun-net-tok.service');
  });

  it('creates a libvirt network once and treats an identical create as a no-op', () => {
    // direct= only accepts a physical NIC: the script checks for the device link under the host root.
    fs.mkdirSync(path.join(TEST_ROOT, 'sys/class/net/eth0/device'), { recursive: true });
    const state = fs.mkdtempSync(path.join(os.tmpdir(), 'virsh-net-'));
    const virsh = `#!/bin/sh
S=${JSON.stringify(state)}
case "$*" in
  *"net-dumpxml"*) n=$(echo "$*" | sed 's/.*net-dumpxml //'); [ -f "$S/$n.xml" ] && { cat "$S/$n.xml"; exit 0; }; exit 1 ;;
  *"net-info"*) n=$(echo "$*" | sed 's/.*net-info //'); [ -f "$S/$n.info" ] && { cat "$S/$n.info"; exit 0; }; exit 1 ;;
  *"net-define"*) f=$(echo "$*" | sed 's/.*net-define //'); n=$(sed -n 's:.*<name>\\(.*\\)</name>.*:\\1:p' "$f" | head -1); cp "$f" "$S/$n.xml"; printf 'Name: %s\\nActive: no\\nPersistent: yes\\nAutostart: no\\n' "$n" > "$S/$n.info"; exit 0 ;;
  *"net-autostart"*|*"net-start"*|*"net-destroy"*|*"net-undefine"*) exit 0 ;;
  *"list --all"*) exit 0 ;;
esac
exit 1
`;
    const params = { op: 'net_create', name: 'lan100', mode: 'direct', nic: 'eth0', autostart: 'false', start: 'false' };
    const first = runWith('net-libvirt.sh', params, { virsh }, {});
    expect(first.status, first.stdout).toBe(0);
    expect(first.stdout).toContain('The direct network lan100 was defined');
    const xml = fs.readFileSync(path.join(state, 'lan100.xml'), 'utf8');
    expect(xml).toContain("<forward mode='bridge'>");
    expect(xml).toContain("<interface dev='eth0'/>");
    const again = runWith('net-libvirt.sh', params, { virsh }, {});
    expect(again.status, again.stdout).toBe(0);
    expect(again.stdout).toContain('already exists with the same configuration');
  });

  it('defines an isolated network without IPv4 as a pure layer-2 switch', () => {
    const state = fs.mkdtempSync(path.join(os.tmpdir(), 'virsh-iso-'));
    const virsh = `#!/bin/sh
S=${JSON.stringify(state)}
case "$*" in
  *--version*) echo 10.0.0; exit 0 ;;
  *"net-info iso2"*) [ -f "$S/iso2.info" ] && { cat "$S/iso2.info"; exit 0; }; exit 1 ;;
  *"net-define"*) f=$(echo "$*" | sed 's/.*net-define //'); n=$(sed -n 's:.*<name>\\(.*\\)</name>.*:\\1:p' "$f" | head -1); cp "$f" "$S/$n.xml"; printf 'Name: %s\\nActive: no\\nPersistent: yes\\nAutostart: no\\n' "$n" > "$S/$n.info"; exit 0 ;;
  *"net-autostart"*|*"net-start"*|*"list --all"*) exit 0 ;;
esac
exit 1
`;
    const r = runWith('net-libvirt.sh', { op: 'net_create', name: 'iso2', mode: 'isolated', autostart: 'false', start: 'false' }, { virsh }, {});
    expect(r.status, r.stdout).toBe(0);
    const xml = fs.readFileSync(path.join(state, 'iso2.xml'), 'utf8');
    expect(xml).not.toContain('<forward');
    expect(xml).not.toContain('<ip ');
    expect(xml).not.toContain('<dhcp>');
  });

  it('keeps a space before a dnsmasq error and explains how to install it', () => {
    const state = fs.mkdtempSync(path.join(os.tmpdir(), 'virsh-dnsmasq-'));
    const virsh = `#!/bin/sh
S=${JSON.stringify(state)}
case "$*" in
  *--version*) echo 10.0.0; exit 0 ;;
  *"net-info t-nat"*) exit 1 ;;
  *"net-define"*) cp "$(echo "$*" | sed 's/.*net-define //')" "$S/t-nat.xml"; exit 0 ;;
  *"net-start t-nat"*) echo "error: Unable to find 'dnsmasq'" >&2; exit 1 ;;
  *"list --all"*) exit 0 ;;
esac
exit 1
`;
    const r = runWith('net-libvirt.sh', { op: 'net_create', name: 't-nat', mode: 'nat', ipv4: '10.99.0.1/24', autostart: 'false', start: 'true' }, { virsh }, {});
    expect(r.status).toBe(1);
    expect(r.stdout).toContain("could not start: error: Unable to find 'dnsmasq'");
    expect(r.stdout).not.toContain('t-naterror');
    expect(r.stdout).toContain('Install dnsmasq-base');
  });

  it('removes every old DHCP range when a network has more than one', () => {
    const state = fs.mkdtempSync(path.join(os.tmpdir(), 'virsh-edit-'));
    const updates = path.join(state, 'updates');
    fs.writeFileSync(path.join(state, 't-nat.xml'), "<network><name>t-nat</name><forward mode='nat'/><ip address='10.88.0.1' netmask='255.255.255.0'><dhcp><range start='10.88.0.10' end='10.88.0.50'/><range start='10.88.0.70' end='10.88.0.90'/></dhcp></ip></network>\n");
    fs.writeFileSync(path.join(state, 't-nat.info'), 'Name: t-nat\nActive: no\nPersistent: yes\nAutostart: no\n');
    const virsh = `#!/bin/sh
S=${JSON.stringify(state)}
case "$*" in
  *--version*) echo 10.0.0; exit 0 ;;
  *"net-info t-nat"*) cat "$S/t-nat.info"; exit 0 ;;
  *"net-dumpxml t-nat"*) cat "$S/t-nat.xml"; exit 0 ;;
  *"net-update t-nat"*) echo "$*" >> "$S/updates"; exit 0 ;;
  *"list --all"*) exit 0 ;;
esac
exit 1
`;
    const r = runWith('net-libvirt.sh', { op: 'net_edit', name: 't-nat', dhcp_start: '10.88.0.20', dhcp_end: '10.88.0.60', autostart: 'false' }, { virsh }, {});
    expect(r.status, r.stdout).toBe(0);
    const lines = fs.readFileSync(updates, 'utf8').trim().split('\n');
    expect(lines.filter(l => l.includes('delete ip-dhcp-range'))).toHaveLength(2);
    expect(lines.some(l => l.includes("delete ip-dhcp-range <range start='10.88.0.10' end='10.88.0.50'/>"))).toBe(true);
    expect(lines.some(l => l.includes("delete ip-dhcp-range <range start='10.88.0.70' end='10.88.0.90'/>"))).toBe(true);
    expect(lines.some(l => l.includes("add ip-dhcp-range <range start='10.88.0.20' end='10.88.0.60'/>"))).toBe(true);
  });

  it('has shell syntax that parses for every network script', () => {
    const scripts = ['networks.sh', 'net-libvirt.sh', 'net-host.sh', 'net-confirm.sh'];
    for (const name of scripts) {
      const r = spawnSync('sh', ['-n', path.join(vmDir, 'scripts', name)], { encoding: 'utf8' });
      expect(r.status, name + ': ' + r.stderr).toBe(0);
    }
    const bash = spawnSync('bash', ['--version'], { encoding: 'utf8' }).status === 0;
    if (!bash) return;
    for (const name of scripts) {
      const r = spawnSync('bash', ['-n', path.join(vmDir, 'scripts', name)], { encoding: 'utf8' });
      expect(r.status, name + ': ' + r.stderr).toBe(0);
    }
  });

  it('ships captured PowerShell JSON fixtures and the Windows scripts read them', () => {
    const adapters = JSON.parse(fs.readFileSync(path.join(fixtures, 'net-adapters.json'), 'utf8'));
    expect(adapters.map((a: { Name: string }) => a.Name)).toContain('Ethernet');
    const switches = JSON.parse(fs.readFileSync(path.join(fixtures, 'net-switches.json'), 'utf8'));
    expect(switches.find((s: { SwitchType: string }) => s.SwitchType === 'External')).toMatchObject({ AllowManagementOS: true });
    const nat = JSON.parse(fs.readFileSync(path.join(fixtures, 'net-nat.json'), 'utf8'));
    expect(nat[0].InternalIPInterfaceAddressPrefix).toBe('192.168.100.0/24');
    const vm = JSON.parse(fs.readFileSync(path.join(fixtures, 'net-vm-adapters.json'), 'utf8'));
    expect(vm.find((a: { OperationMode: string }) => a.OperationMode === 'Trunk')).toMatchObject({ AllowedVlanIdListString: '100,200', NativeVlanId: 100 });
    const text = composed('networks.ps1');
    expect(text).toContain('Get-VMSwitch');
    expect(text).toContain('Get-NetNat');
    expect(text).toContain('Get-VMNetworkAdapterVlan');
    const sw = composed('net-switch.ps1');
    expect(sw).toContain('New-VMSwitch');
    expect(sw).toContain('New-NetNat');
    expect(sw).toContain('Set-VMNetworkAdapterVlan');
    expect(sw).toContain('schtasks.exe');
    expect(composed('net-confirm.ps1')).toContain('NwConfirm');
  });

  it('lists both adapters of a VM and their VLAN modes, and the NIC a switch is bound to', () => {
    if (!hasPwsh) return;
    const stubs = `
$env:SSH_CONNECTION = '10.0.0.5 5555 192.168.1.10 22'
function Get-Service { param($Name) [pscustomobject]@{ Status = 'Running' } }
function Get-NetRoute { param($DestinationPrefix, $ErrorAction)
  if ($DestinationPrefix -eq '0.0.0.0/0') { [pscustomobject]@{ InterfaceIndex = 5; RouteMetric = 0; InterfaceMetric = 10 } }
}
function Get-NetAdapter { param([switch]$Physical, $Name, $InterfaceGuid, $ErrorAction)
  if ($Physical) {
    [pscustomobject]@{ Name = 'Ethernet'; ifIndex = 5; MacAddress = '00-15-5D-00-00-01'; Status = 'Up'; LinkSpeed = '1 Gbps'; InterfaceGuid = [guid]'11111111-1111-1111-1111-111111111111'; InterfaceDescription = 'Intel(R) Ethernet' }
  } elseif ($InterfaceGuid) {
    [pscustomobject]@{ Name = 'Ethernet'; InterfaceGuid = [guid]'11111111-1111-1111-1111-111111111111'; InterfaceDescription = 'Intel(R) Ethernet' }
  } else {
    [pscustomobject]@{ Name = 'Ethernet'; ifIndex = 5; MacAddress = '00-15-5D-00-00-01'; Status = 'Up'; LinkSpeed = '1 Gbps'; InterfaceGuid = [guid]'11111111-1111-1111-1111-111111111111'; InterfaceDescription = 'Intel(R) Ethernet' }
  }
}
function Get-NetIPAddress { param($InterfaceIndex, $AddressFamily, $ErrorAction)
  if ($InterfaceIndex -eq 5) {
    [pscustomobject]@{ AddressFamily = 2; IPAddress = '192.168.1.10'; PrefixLength = 24 },
    [pscustomobject]@{ AddressFamily = 23; IPAddress = 'fe80::1'; PrefixLength = 64 }
  }
}
function Get-VMSwitch { param($ErrorAction)
  [pscustomobject]@{ Name = 'bosun-int'; SwitchType = 'Internal'; AllowManagementOS = $false; NetAdapterInterfaceGuid = $null; NetAdapterInterfaceDescription = '' },
  [pscustomobject]@{ Name = 'External'; SwitchType = 'External'; AllowManagementOS = $true; NetAdapterInterfaceGuid = [guid]'11111111-1111-1111-1111-111111111111'; NetAdapterInterfaceDescription = 'Intel(R) Ethernet' }
}
function Get-NetNat { param($ErrorAction)
  [pscustomobject]@{ Name = 'bosun-nat'; InternalIPInterfaceAddressPrefix = '192.168.100.0/24' }
}
function Get-VMNetworkAdapter { param($VMName, [switch]$ManagementOS, $ErrorAction)
  if ($ManagementOS) {
    [pscustomobject]@{ Name = 'vEthernet (bosun-int)'; SwitchName = 'bosun-int'; IsManagementOs = $true }
  } elseif ($VMName -eq 'test-hv-c') {
    [pscustomobject]@{ Name = 'Network Adapter'; SwitchName = 'bosun-int'; IsManagementOs = $false },
    [pscustomobject]@{ Name = 'Network Adapter 2'; SwitchName = 'bosun-int'; IsManagementOs = $false }
  }
}
function Get-VMNetworkAdapterVlan { param($VMName, $VMNetworkAdapter, $ErrorAction)
  if ($VMName) { throw 'Parameter set cannot be resolved using the specified named parameters' }
  if ($VMNetworkAdapter.Name -eq 'vEthernet (bosun-int)') { [pscustomobject]@{ OperationMode = 'Access'; AccessVlanId = 10; AllowedVlanIdListString = ''; NativeVlanId = 0 } }
  elseif ($VMNetworkAdapter.Name -eq 'Network Adapter') { [pscustomobject]@{ OperationMode = 'Access'; AccessVlanId = 100; AllowedVlanIdListString = ''; NativeVlanId = 0 } }
  elseif ($VMNetworkAdapter.Name -eq 'Network Adapter 2') { [pscustomobject]@{ OperationMode = 'Trunk'; AccessVlanId = 0; AllowedVlanIdListString = '100,200'; NativeVlanId = 100 } }
}
function Get-VM { param($ErrorAction) [pscustomobject]@{ Name = 'test-hv-c'; State = 'Off' } }
`;
    const r = runPwsh(stubs, 'networks.ps1', {});
    expect(r.status, r.stderr).toBe(0);
    const doc = JSON.parse(r.stdout);
    expect(doc.platform_label).toBe('Hyper-V');
    expect(doc.nics[0]).toMatchObject({ name: 'Ethernet', default_route_text: 'Yes', ssh_text: 'Yes' });
    expect(doc.switches.find((s: { name: string }) => s.name === 'External')).toMatchObject({ bound_nic: 'Ethernet', allow_management_os_text: 'Yes' });
    expect(doc.management_nics[0]).toMatchObject({ name: 'vEthernet (bosun-int)', vlan_mode: 'Access', vlan_id: 10 });
    expect(doc.vm_adapters.map((a: { name: string }) => a.name)).toEqual(['Network Adapter', 'Network Adapter 2']);
    expect(doc.vm_adapters.find((a: { name: string }) => a.name === 'Network Adapter')).toMatchObject({ vlan_mode: 'Access', vlan_id: 100, note: '' });
    expect(doc.vm_adapters.find((a: { name: string }) => a.name === 'Network Adapter 2')).toMatchObject({ vlan_mode: 'Trunk', trunk: '100,200', native: 100, note: '' });
  });

  it('finds an External switch adapter without Get-NetAdapter -InterfaceGuid', () => {
    if (!hasPwsh) return;
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'vm-netswitch-adapter-'));
    const log = path.join(dir, 'schtasks.log');
    fs.writeFileSync(path.join(dir, 'schtasks.exe'), `#!/bin/sh\necho "$*" >> ${JSON.stringify(log)}\nexit 0\n`, { mode: 0o755 });
    // This fake accepts only the parameters Get-NetAdapter really has on Server 2025. A call with -InterfaceGuid fails.
    const stubs = `
$env:ProgramData = ${JSON.stringify(dir)}
$env:PATH = ${JSON.stringify(dir)} + [IO.Path]::PathSeparator + $env:PATH
function Get-VMSwitch { param($Name, $ErrorAction)
  [pscustomobject]@{ Name='Ext'; SwitchType='External'; AllowManagementOS=$true; NetAdapterInterfaceGuid=[guid]'22222222-2222-2222-2222-222222222222'; NetAdapterInterfaceDescription='Intel' }
}
function Get-NetAdapter { param($Name, $ErrorAction)
  [pscustomobject]@{ Name='Ethernet'; InterfaceGuid=[guid]'22222222-2222-2222-2222-222222222222'; InterfaceDescription='Intel' }
}
function Get-VMNetworkAdapter { param([switch]$All, $ErrorAction) }
function Remove-VMSwitch { param($Name, [switch]$Force) }
`;
    const r = runPwsh(stubs, 'net-switch.ps1', { op: 'switch_delete', name: 'Ext', force: 'false', i_understand: 'true', confirm_sec: '30', access: 'direct' });
    expect(r.status, r.stdout + r.stderr).toBe(0);
    expect(r.stdout).toContain('PENDING');
    const rollback = fs.readdirSync(path.join(dir, 'Bosun')).find(n => n.startsWith('net-rollback-'));
    expect(rollback).toBeTruthy();
    expect(fs.readFileSync(path.join(dir, 'Bosun', rollback!), 'utf8')).toContain("New-VMSwitch -Name 'Ext' -NetAdapterName 'Ethernet'");
  });

  it('recreates a deleted External switch unless a new connection confirms it', () => {
    if (!hasPwsh) return;
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'vm-netswitch-'));
    const log = path.join(dir, 'schtasks.log');
    fs.writeFileSync(path.join(dir, 'schtasks.exe'), `#!/bin/sh\necho "$*" >> ${JSON.stringify(log)}\nexit 0\n`, { mode: 0o755 });
    const stubs = `
$env:ProgramData = ${JSON.stringify(dir)}
$env:PATH = ${JSON.stringify(dir)} + [IO.Path]::PathSeparator + $env:PATH
$script:log = @()
function Get-VMSwitch { param($Name, $ErrorAction)
  if ($Name -eq 'Ext') { [pscustomobject]@{ Name='Ext'; SwitchType='External'; AllowManagementOS=$true; NetAdapterInterfaceGuid=[guid]'22222222-2222-2222-2222-222222222222'; NetAdapterInterfaceDescription='Intel' } }
}
function Get-NetAdapter { param($Name, $ErrorAction) [pscustomobject]@{ Name='Ethernet'; InterfaceGuid=[guid]'22222222-2222-2222-2222-222222222222'; InterfaceDescription='Intel' } }
function Get-VMNetworkAdapter { param($SwitchName, $ErrorAction) }
function Remove-VMSwitch { param($Name, $SwitchType, [switch]$Force) $script:log += 'Remove-VMSwitch' }
function New-VMSwitch { param($Name, $NetAdapterName, $AllowManagementOS) $script:log += 'New-VMSwitch' }
`;
    const r = runPwsh(stubs, 'net-switch.ps1', { op: 'switch_delete', name: 'Ext', force: 'false', i_understand: 'true', confirm_sec: '30', access: 'direct' });
    expect(r.status, r.stdout + r.stderr).toBe(0);
    expect(r.stdout).toContain('recreated unless');
    expect(fs.readFileSync(log, 'utf8')).toContain('/create');
    const pending = path.join(dir, 'Bosun', 'net-pending');
    expect(fs.existsSync(pending)).toBe(true);
    expect(fs.readFileSync(pending, 'utf8')).toContain('switch_delete Ext');
    const token = fs.readFileSync(pending, 'utf8').trim().split('|')[0];
    expect(r.stdout).toContain(`PENDING ${token} 30`);
  });

  it('creates an Internal switch without staging a rollback or printing PENDING', () => {
    if (!hasPwsh) return;
    const stubs = `
$env:SSH_CONNECTION = '10.0.0.5 5555 192.168.1.10 22'
function Get-VMSwitch { param($Name, $ErrorAction) }
function New-VMSwitch { param($Name, $NetAdapterName, $AllowManagementOS, $SwitchType) }
`;
    const r = runPwsh(stubs, 'net-switch.ps1', {
      op: 'switch_create', name: 'bosun-t5', type: 'Internal', nic: '', allow_mgmt: 'true', mgmt_vlan: '',
      i_understand: 'false', confirm_sec: '30', access: 'direct',
    });
    expect(r.status, r.stdout + r.stderr).toBe(0);
    expect(r.stdout).toContain('DONE The Internal switch bosun-t5 was created.');
    expect(r.stdout).not.toContain('PENDING');
  });

  it('renames the management vNIC with the switch and applies its VLAN after the rename', () => {
    if (!hasPwsh) return;
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'vm-switchedit-'));
    const log = path.join(dir, 'log.txt');
    fs.writeFileSync(log, '');
    const stubs = `
$script:log = ${JSON.stringify(log)}
$script:switchName = 't-int'
$script:mgmtName = 'vEthernet (t-int)'
function Add-Log { param($m) Add-Content -LiteralPath $script:log -Value $m }
function Get-VMSwitch { param($Name, $ErrorAction)
  if ($Name -eq $script:switchName) { [pscustomobject]@{ Name=$script:switchName; SwitchType='Internal'; AllowManagementOS=$false } }
}
function Get-VMNetworkAdapter { param([switch]$ManagementOS, $ErrorAction)
  if ($ManagementOS) { [pscustomobject]@{ Name=$script:mgmtName; SwitchName=$script:switchName; IsManagementOs=$true } }
}
function Set-VMSwitch { param($Name, $AllowManagementOS) Add-Log ('Set-VMSwitch ' + $Name + ' ' + $AllowManagementOS) }
function Rename-VMSwitch { param($Name, $NewName) Add-Log ('Rename-VMSwitch ' + $Name + ' ' + $NewName); $script:switchName = $NewName }
function Rename-VMNetworkAdapter { param([switch]$ManagementOS, $Name, $NewName, $ErrorAction) Add-Log ('Rename-VMNetworkAdapter ' + $Name + ' ' + $NewName); $script:mgmtName = $NewName }
function Set-VMNetworkAdapterVlan { param($VMNetworkAdapter, [switch]$Access, $VlanId) Add-Log ('VLAN ' + $VMNetworkAdapter.Name + ' ' + $VlanId) }
`;
    const r = runPwsh(stubs, 'net-switch-edit.ps1', {
      op: 'switch_edit', name: 't-int', new_name: 't-int2', allow_mgmt: '', mgmt_vlan: '42', access: 'direct',
    });
    expect(r.status, r.stdout + r.stderr).toBe(0);
    expect(r.stdout).toContain('was renamed to t-int2');
    const text = fs.readFileSync(log, 'utf8');
    expect(text).toContain('Rename-VMSwitch t-int t-int2');
    expect(text).toContain('Rename-VMNetworkAdapter vEthernet (t-int) vEthernet (t-int2)');
    expect(text).toContain('VLAN vEthernet (t-int2) 42');
  });

  it('requires i_understand before editing an External switch that carries the host network', () => {
    if (!hasPwsh) return;
    const stubs = `
$env:SSH_CONNECTION = '10.0.0.5 5555 192.168.1.10 22'
$script:log = @()
function Get-VMSwitch { param($Name, $ErrorAction)
  [pscustomobject]@{ Name='Ext'; SwitchType='External'; AllowManagementOS=$true; NetAdapterInterfaceGuid=[guid]'22222222-2222-2222-2222-222222222222'; NetAdapterInterfaceDescription='Ethernet' }
}
function Get-NetAdapter { param($Name, $InterfaceGuid, $ErrorAction) [pscustomobject]@{ Name='Ethernet'; ifIndex=5 } }
function Get-NetIPAddress { param($InterfaceIndex, $IPAddress, $AddressFamily, $InterfaceAlias, $ErrorAction) if ($InterfaceIndex -eq 5) { [pscustomobject]@{ IPAddress='192.168.1.10' } } }
function Get-VMNetworkAdapter { param([switch]$ManagementOS, $ErrorAction) if ($ManagementOS) { [pscustomobject]@{ Name='vEthernet (Ext)'; SwitchName='Ext'; IsManagementOs=$true } } }
function Get-VMNetworkAdapterVlan { param($VMNetworkAdapter, $VMName, $ErrorAction) [pscustomobject]@{ OperationMode='Access'; AccessVlanId=7 } }
function Set-VMNetworkAdapterVlan { param($VMNetworkAdapter, [switch]$Access, $VlanId) $script:log += 'VLAN' }
function Set-VMSwitch { param($Name, $AllowManagementOS) $script:log += 'Set-VMSwitch' }
`;
    const r = runPwsh(stubs, 'net-switch-edit.ps1', { op: 'switch_edit', name: 'Ext', mgmt_vlan: '42', i_understand: 'false', confirm_sec: '30', access: 'direct' });
    expect(r.status).not.toBe(0);
    expect(r.stdout).toContain('i_understand');
    expect(r.stdout).not.toContain('Set-VMNetworkAdapterVlan');
  });

  it('refuses a NAT prefix that overlaps an existing NAT or address before creating a switch', () => {
    if (!hasPwsh) return;
    const stubs = `
$script:created = $false
function Get-NetNat { param($Name, $ErrorAction)
  if (-not $Name) { [pscustomobject]@{ Name='existing'; InternalIPInterfaceAddressPrefix='192.168.100.0/24' } }
}
function Get-NetIPAddress { param($AddressFamily, $IPAddress, $InterfaceAlias, $ErrorAction) if ($AddressFamily -eq 'IPv4') { @() } }
function Get-VMSwitch { param($Name, $ErrorAction) }
function New-VMSwitch { param($Name, $SwitchType) $script:created = $true }
`;
    const r = runPwsh(stubs, 'net-switch.ps1', { op: 'nat_create', name: 'bosun-nat', prefix: '192.168.100.0/24', access: 'direct' });
    expect(r.status).not.toBe(0);
    expect(r.stdout).toContain('overlaps the NAT network existing');
    expect(r.stdout).not.toContain('New-VMSwitch');
  });

  it('refuses a NAT prefix that overlaps an address already on the host', () => {
    if (!hasPwsh) return;
    const stubs = `
$script:created = $false
function Get-NetNat { param($Name, $ErrorAction) if (-not $Name) { @() } }
function Get-NetIPAddress { param($AddressFamily, $IPAddress, $InterfaceAlias, $ErrorAction) if ($AddressFamily -eq 'IPv4') { [pscustomobject]@{ IPAddress='10.88.0.5'; InterfaceAlias='Ethernet' } } }
function Get-VMSwitch { param($Name, $ErrorAction) }
function New-VMSwitch { param($Name, $SwitchType) $script:created = $true }
`;
    const r = runPwsh(stubs, 'net-switch.ps1', { op: 'nat_create', name: 'bosun-nat', prefix: '10.88.0.0/24', access: 'direct' });
    expect(r.status).not.toBe(0);
    expect(r.stdout).toContain('overlaps the existing address 10.88.0.5');
    expect(r.stdout).not.toContain('New-VMSwitch');
  });

  it('removes the switch and address it created when New-NetNat fails', () => {
    if (!hasPwsh) return;
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'vm-natrollback-'));
    const log = path.join(dir, 'log.txt');
    fs.writeFileSync(log, '');
    const stubs = `
$script:log = ${JSON.stringify(log)}
function Add-Log { param($m) Add-Content -LiteralPath $script:log -Value $m }
function Get-NetNat { param($Name, $ErrorAction) if (-not $Name) { @() } }
function Get-NetIPAddress { param($AddressFamily, $IPAddress, $InterfaceAlias, $ErrorAction) if ($AddressFamily -eq 'IPv4') { @() } }
function Get-VMSwitch { param($Name, $ErrorAction) }
function New-VMSwitch { param($Name, $SwitchType) Add-Log 'New-VMSwitch' }
function Get-NetAdapter { param($Name, $ErrorAction) [pscustomobject]@{ Name=$Name } }
function New-NetIPAddress { param($IPAddress, $PrefixLength, $InterfaceAlias) Add-Log ('New-NetIPAddress ' + $IPAddress) }
function New-NetNat { param($Name, $InternalIPInterfaceAddressPrefix) throw 'nat failed' }
function Remove-NetIPAddress { param($IPAddress, $InterfaceAlias, [switch]$Confirm, $ErrorAction) Add-Log ('Remove-NetIPAddress ' + $IPAddress) }
function Remove-VMSwitch { param($Name, [switch]$Force, $ErrorAction) Add-Log ('Remove-VMSwitch ' + $Name) }
`;
    const r = runPwsh(stubs, 'net-switch.ps1', { op: 'nat_create', name: 'bosun-nat', prefix: '10.77.0.0/24', access: 'direct' });
    expect(r.status).not.toBe(0);
    expect(r.stdout).toContain('nat failed');
    const text = fs.readFileSync(log, 'utf8');
    expect(text).toContain('New-VMSwitch');
    expect(text).toContain('New-NetIPAddress 10.77.0.1');
    expect(text).toContain('Remove-NetIPAddress 10.77.0.1');
    expect(text).toContain('Remove-VMSwitch bosun-nat');
  });

  it('refuses an External switch on the SSH NIC without i_understand', () => {
    if (!hasPwsh) return;
    const stubs = `
$env:SSH_CONNECTION = '10.0.0.5 5555 192.168.1.10 22'
$script:log = @()
function Get-VMSwitch { param($Name, $ErrorAction) }
function Get-NetAdapter { param($Name, $InterfaceGuid, $ErrorAction) if ($Name -eq 'Ethernet') { [pscustomobject]@{ Name='Ethernet'; ifIndex=5 } } }
function Get-NetIPAddress { param($InterfaceIndex, $ErrorAction) [pscustomobject]@{ IPAddress='192.168.1.10' } }
function New-VMSwitch { param($Name, $NetAdapterName, $AllowManagementOS, $SwitchType) $script:log += 'New-VMSwitch' }
`;
    const r = runPwsh(stubs, 'net-switch.ps1', {
      op: 'switch_create', name: 'Ext', type: 'External', nic: 'Ethernet', allow_mgmt: 'false', mgmt_vlan: '',
      i_understand: 'false', confirm_sec: '30', access: 'direct',
    });
    expect(r.status).not.toBe(0);
    expect(r.stdout).toContain('i_understand');
    expect(r.stdout).not.toContain('New-VMSwitch');
  });

  it('reads a stopped network that autostarts from net-info, not from a yes in another line', () => {
    fs.mkdirSync(path.join(TEST_ROOT, 'etc/netplan'), { recursive: true });
    const ip = `#!/bin/sh
case "$*" in
  "-j addr") echo '[]' ;;
  "-j -d link") echo '[]' ;;
  "-j route") echo '[]' ;;
esac
exit 1
`;
    const virsh = `#!/bin/sh
case "$*" in
  *--version*) echo 10.0.0; exit 0 ;;
  *"net-list --all --name"*) echo default; exit 0 ;;
  *"list --all"*) exit 0 ;;
  *"net-dumpxml default"*) printf "<network><name>default</name><forward mode='nat'/><bridge name='virbr0' stp='on' delay='0'/><ip address='192.168.122.1' netmask='255.255.255.0'><dhcp><range start='192.168.122.2' end='192.168.122.254'/></dhcp></ip></network>\\n"; exit 0 ;;
  *"net-info default"*) printf 'Name: default\\nActive: no\\nPersistent: yes\\nAutostart: yes\\n'; exit 0 ;;
esac
exit 1
`;
    const r = runWith('networks.sh', { access: 'direct' }, { ip, virsh, netplan: '#!/bin/sh\nexit 0\n' },
      { SSH_CONNECTION: '10.0.0.5 5555 192.168.1.10 22' });
    expect(r.status, r.stderr).toBe(0);
    const doc = JSON.parse(r.stdout);
    expect(doc.libvirt_networks.find((n: { name: string }) => n.name === 'default')).toMatchObject({
      active: false, active_text: 'Inactive', autostart: true, autostart_text: 'Yes', persistent: true,
      forward: 'nat', bridge: 'virbr0', dhcp_start: '192.168.122.2', dhcp_end: '192.168.122.254',
    });
  });

  it('removes the VLAN link after netplan apply, which does not delete a virtual interface on its own', () => {
    const dir = path.join(TEST_ROOT, 'etc/netplan');
    fs.mkdirSync(dir, { recursive: true });
    const file = path.join(dir, '90-bosun-eth0.321.yaml');
    fs.writeFileSync(file, 'network:\n  version: 2\n  vlans:\n    eth0.321:\n      id: 321\n      link: eth0\n');
    const log = path.join(TEST_ROOT, 'ip-link-delete.log');
    const gone = path.join(TEST_ROOT, 'ip-link-delete.done');
    fs.rmSync(log, { force: true });
    fs.rmSync(gone, { force: true });
    const addr = JSON.parse(fs.readFileSync(path.join(fixtures, 'ip-addr.json'), 'utf8'));
    const vlanRow = JSON.parse(JSON.stringify(addr.find((r: { ifname: string }) => r.ifname === 'eth0')));
    vlanRow.ifname = 'eth0.321'; vlanRow.ifindex = 9;
    vlanRow.addr_info = vlanRow.addr_info.map((a: { family: string; local: string }) => a.family === 'inet' ? { ...a, local: '192.168.1.11' } : a);
    addr.push(vlanRow);
    const addrFile = path.join(TEST_ROOT, 'ip-addr-vlan-delete.json');
    fs.writeFileSync(addrFile, JSON.stringify(addr));
    const ip = `#!/bin/sh
case "$*" in
  "link show eth0.321") [ -f ${JSON.stringify(gone)} ] && exit 1; exit 0 ;;
  "link delete eth0.321") echo "$*" >> ${JSON.stringify(log)}; : > ${JSON.stringify(gone)}; exit 0 ;;
  "-j addr") cat ${JSON.stringify(addrFile)} ;;
  "-j route") cat ${JSON.stringify(path.join(fixtures, 'ip-route.json'))} ;;
esac
exit 1
`;
    const r = runWith('net-host.sh', { op: 'vlan_delete', parent: 'eth0', vlan_id: '321', i_understand: 'true', confirm_sec: '30' },
      { ip, netplan: '#!/bin/sh\nexit 0\n' }, { SSH_CONNECTION: '10.0.0.5 5555 192.168.1.11 22' });
    expect(r.status, r.stdout).toBe(0);
    expect(r.stdout).toContain('The VLAN interface eth0.321 was deleted');
    expect(fs.existsSync(file)).toBe(false);
    expect(fs.readFileSync(log, 'utf8')).toContain('link delete eth0.321');
    const state = path.join(TEST_ROOT, 'run/bosun-net');
    const token = fs.readFileSync(path.join(state, 'pending'), 'utf8').split('|')[0];
    const rollback = fs.readFileSync(path.join(state, `rollback-${token}.sh`), 'utf8');
    expect(rollback).toContain("cp '");
    expect(rollback).toContain("name 'eth0.321' type vlan id 321");
    const restored = spawnSync('sh', [path.join(state, `rollback-${token}.sh`)], { encoding: 'utf8' });
    expect(restored.status, restored.stderr).toBe(0);
    expect(fs.existsSync(file)).toBe(true);
  });

  it('fails a VLAN delete when the live link is still present', () => {
    const dir = path.join(TEST_ROOT, 'etc/netplan');
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, '90-bosun-eth0.399.yaml'), 'network:\n  version: 2\n  vlans:\n    eth0.399:\n      id: 399\n      link: eth0\n');
    const ip = `#!/bin/sh
case "$*" in
  "link show eth0.399") exit 0 ;;
  "link delete eth0.399") exit 0 ;;
  "-j addr") cat ${JSON.stringify(path.join(fixtures, 'ip-addr.json'))} ;;
  "-j route") cat ${JSON.stringify(path.join(fixtures, 'ip-route.json'))} ;;
esac
exit 1
`;
    const r = runWith('net-host.sh', { op: 'vlan_delete', parent: 'eth0', vlan_id: '399', i_understand: 'true', confirm_sec: '30' },
      { ip, netplan: '#!/bin/sh\nexit 0\n' }, { SSH_CONNECTION: '10.0.0.5 5555 192.168.1.10 22' });
    expect(r.status).toBe(1);
    expect(r.stdout).toContain('could not delete the interface eth0.399');
  });

  it('creates a VLAN without a bridge when make_bridge is false', () => {
    fs.mkdirSync(path.join(TEST_ROOT, 'etc/netplan'), { recursive: true });
    const stubs = {
      ip: `#!/bin/sh
case "$*" in
  "-j addr") cat ${JSON.stringify(path.join(fixtures, 'ip-addr.json'))} ;;
  "-j route") cat ${JSON.stringify(path.join(fixtures, 'ip-route.json'))} ;;
esac
exit 1
`,
      netplan: '#!/bin/sh\nexit 0\n',
      'systemd-run': '#!/bin/sh\nexit 0\n',
    };
    const r = runWith('net-host.sh', { op: 'vlan_create', parent: 'eth0', vlan_id: '322', make_bridge: 'false', bridge: 'br-ignored', i_understand: 'true', confirm_sec: '30' }, stubs,
      { SSH_CONNECTION: '10.0.0.5 5555 192.168.1.10 22' });
    expect(r.status, r.stdout).toBe(0);
    const yaml = fs.readFileSync(path.join(TEST_ROOT, 'etc/netplan/90-bosun-eth0.322.yaml'), 'utf8');
    expect(yaml).toContain('eth0.322:');
    expect(yaml).not.toContain('bridges:');
    expect(r.stdout).not.toContain('br-ignored');
  });

  it('refuses to delete a VLAN whose bridge carries the SSH session', () => {
    fs.mkdirSync(path.join(TEST_ROOT, 'etc/netplan'), { recursive: true });
    const addr = JSON.parse(fs.readFileSync(path.join(fixtures, 'ip-addr.json'), 'utf8'));
    for (const row of addr) {
      if (row.ifname === 'eth0' || row.ifname === 'br0') row.addr_info = row.addr_info.filter((a: { local?: string }) => a.local !== '192.168.1.10');
      if (row.ifname === 'br-vlan100') row.addr_info.push({ family: 'inet', local: '192.168.1.10', prefixlen: 24 });
    }
    const addrFile = path.join(TEST_ROOT, 'ip-addr-br-vlan.json');
    fs.writeFileSync(addrFile, JSON.stringify(addr));
    const stubs = {
      ip: `#!/bin/sh
case "$*" in
  "-j addr") cat ${JSON.stringify(addrFile)} ;;
  "-j route") cat ${JSON.stringify(path.join(fixtures, 'ip-route.json'))} ;;
esac
exit 1
`,
      netplan: '#!/bin/sh\nexit 0\n',
      'systemd-run': '#!/bin/sh\nexit 0\n',
    };
    const r = runWith('net-host.sh', { op: 'vlan_delete', parent: 'eth0', vlan_id: '100', bridge: 'br-vlan100', i_understand: 'false' }, stubs,
      { SSH_CONNECTION: '10.0.0.5 5555 192.168.1.10 22' });
    expect(r.status).toBe(1);
    expect(r.stdout).toContain('br-vlan100 carries the default route or Bosun');
  });

  it('keeps the DHCP identity and disables the uplink DHCP when a bridge takes over', () => {
    const dir = path.join(TEST_ROOT, 'etc/netplan');
    fs.mkdirSync(dir, { recursive: true });
    const uplinkFile = path.join(dir, '40-dhcp-fixture.yaml');
    fs.writeFileSync(uplinkFile, [
      'network:', '  version: 2', '  ethernets:', '    eth0:', '      dhcp4: true', '      dhcp6: true', '',
    ].join('\n'));
    const ip = `#!/bin/sh
case "$*" in
  "-j addr") cat ${JSON.stringify(path.join(fixtures, 'ip-addr.json'))} ;;
  "-j route") cat ${JSON.stringify(path.join(fixtures, 'ip-route.json'))} ;;
  "route show default") echo 'default via 192.168.1.1 dev eth0' ;;
  "link show br-dhcp") exit 1 ;;
  "link show eth0") exit 0 ;;
  "-o link show type bridge") exit 0 ;;
esac
exit 1
`;
    try {
      const r = runWith('net-host.sh', { op: 'bridge_create', name: 'br-dhcp', uplink: 'eth0', stp: 'false', vlan_filtering: 'false', i_understand: 'true', confirm_sec: '30' },
        { ip, netplan: '#!/bin/sh\nexit 0\n' }, { SSH_CONNECTION: '10.0.0.5 5555 192.168.1.10 22' });
      expect(r.status, r.stdout).toBe(0);
      const yaml = fs.readFileSync(path.join(dir, '90-bosun-br-dhcp.yaml'), 'utf8');
      expect(yaml).toContain('dhcp4: true');
      expect(yaml).toContain('dhcp-identifier: mac');
      expect(yaml).toContain('dhcp6: true');
      expect(yaml).toContain('ethernets:\n    eth0:\n      dhcp4: false\n      dhcp6: false');
    } finally {
      fs.rmSync(uplinkFile, { force: true });
    }
  });

  it('sets the NetworkManager bridge DHCP client id to the MAC when the uplink has none', () => {
    fs.mkdirSync(path.join(TEST_ROOT, 'run/NetworkManager'), { recursive: true });
    const log = path.join(TEST_ROOT, 'nm-bridge.log');
    fs.rmSync(log, { force: true });
    const nmcli = `#!/bin/sh
echo "$*" >> ${JSON.stringify(log)}
case "$*" in
  "-t -f NAME,DEVICE connection show --active") echo 'Wired connection 1:eth0' ;;
esac
exit 0
`;
    const ip = `#!/bin/sh
case "$*" in
  "-j addr") cat ${JSON.stringify(path.join(fixtures, 'ip-addr.json'))} ;;
  "-j route") cat ${JSON.stringify(path.join(fixtures, 'ip-route.json'))} ;;
  "route show default") echo 'default via 192.168.1.1 dev eth0' ;;
  "link show br-nm") exit 1 ;;
  "link show eth0") exit 0 ;;
  "-o link show type bridge") exit 0 ;;
esac
exit 1
`;
    const r = runWith('net-host.sh', { op: 'bridge_create', name: 'br-nm', uplink: 'eth0', stp: 'false', vlan_filtering: 'false', i_understand: 'true', confirm_sec: '30' },
      { ip, nmcli }, { SSH_CONNECTION: '10.0.0.5 5555 192.168.1.10 22' });
    expect(r.status, r.stdout).toBe(0);
    expect(fs.readFileSync(log, 'utf8')).toContain('ipv4.dhcp-client-id mac');
  });

  it('starts the real confirm window after the action, not before it', () => {
    fs.mkdirSync(path.join(TEST_ROOT, 'etc/netplan'), { recursive: true });
    const log = path.join(TEST_ROOT, 'systemd-run-rearm.log');
    fs.rmSync(log, { force: true });
    const systemdRun = `#!/bin/sh
echo "$*" >> ${JSON.stringify(log)}
exit 0
`;
    const ip = `#!/bin/sh
case "$*" in
  "-j addr") cat ${JSON.stringify(path.join(fixtures, 'ip-addr.json'))} ;;
  "-j route") cat ${JSON.stringify(path.join(fixtures, 'ip-route.json'))} ;;
  "route show default") echo 'default via 192.168.1.1 dev eth0' ;;
  "link show br-rearm") exit 1 ;;
  "link show eth0") exit 0 ;;
  "-o link show type bridge") exit 0 ;;
esac
exit 1
`;
    const r = runWith('net-host.sh', { op: 'bridge_create', name: 'br-rearm', uplink: 'eth0', stp: 'false', vlan_filtering: 'false', i_understand: 'true', confirm_sec: '30' },
      { ip, netplan: '#!/bin/sh\nexit 0\n', 'systemd-run': systemdRun, systemctl: '#!/bin/sh\nexit 0\n' },
      { SSH_CONNECTION: '10.0.0.5 5555 192.168.1.10 22' });
    expect(r.status, r.stdout).toBe(0);
    const calls = fs.readFileSync(log, 'utf8').trim().split('\n');
    expect(calls.some(c => c.includes('--on-active=390s'))).toBe(true);
    expect(calls.some(c => c.includes('--on-active=30s') && c.includes('-keep'))).toBe(true);
    expect(calls.some(c => c.includes("test ! -f"))).toBe(true);
    const pending = fs.readFileSync(path.join(TEST_ROOT, 'run/bosun-net/pending'), 'utf8').trim().split('|');
    expect(Number(pending[2])).toBeGreaterThan(Math.floor(Date.now() / 1000) + 20);
  });

  it('copies every static uplink address into the netplan bridge file', () => {
    const dir = path.join(TEST_ROOT, 'etc/netplan');
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, '50-cloud-init.yaml'), [
      'network:', '  version: 2', '  ethernets:', '    eth0:', '      dhcp4: false', '      addresses:',
      '        - 192.168.1.10/24', '        - 10.0.0.5/24', '',
    ].join('\n'));
    const ip = `#!/bin/sh
case "$*" in
  "-j addr") cat ${JSON.stringify(path.join(fixtures, 'ip-addr.json'))} ;;
  "-j route") cat ${JSON.stringify(path.join(fixtures, 'ip-route.json'))} ;;
  "route show default") echo 'default via 192.168.1.1 dev eth0' ;;
  "link show br-lab") exit 1 ;;
  "link show eth0") exit 0 ;;
  "-o link show type bridge") exit 0 ;;
esac
exit 1
`;
    const r = runWith('net-host.sh', { op: 'bridge_create', name: 'br-lab', uplink: 'eth0', stp: 'false', vlan_filtering: 'false', i_understand: 'true', confirm_sec: '30' },
      { ip, netplan: '#!/bin/sh\nexit 0\n' }, { SSH_CONNECTION: '10.0.0.5 5555 192.168.1.10 22' });
    expect(r.status, r.stdout).toBe(0);
    const yaml = fs.readFileSync(path.join(dir, '90-bosun-br-lab.yaml'), 'utf8');
    expect(yaml).toContain('addresses: [192.168.1.10/24, 10.0.0.5/24]');
    expect(yaml).toContain('macaddress: 52:54:00:12:34:56');
    expect(yaml).toContain('via: 192.168.1.1');
    const state = path.join(TEST_ROOT, 'run/bosun-net');
    const token = fs.readFileSync(path.join(state, 'pending'), 'utf8').split('|')[0];
    const body = fs.readFileSync(path.join(state, `rollback-${token}.sh`), 'utf8');
    const removeFile = body.indexOf('rm -f');
    const delBridge = body.indexOf("ip link delete 'br-lab' type bridge");
    const apply = body.indexOf('netplan apply');
    expect(delBridge).toBeGreaterThan(removeFile);
    expect(apply).toBeGreaterThan(delBridge);
  });

  it('reuses a systemd-networkd DUID client identifier and its IAID for the bridge', () => {
    const dir = path.join(TEST_ROOT, 'etc/netplan');
    fs.mkdirSync(dir, { recursive: true });
    const leases = path.join(TEST_ROOT, 'run/systemd/netif/leases');
    fs.mkdirSync(leases, { recursive: true });
    fs.writeFileSync(path.join(leases, '9'), 'CLIENTID=ff12345678aabbccdd\n');
    const drop = path.join(TEST_ROOT, 'etc/systemd/network/10-netplan-br-duid.network.d/50-bosun-dhcp.conf');
    const ip = `#!/bin/sh
case "$*" in
  "-j addr") cat ${JSON.stringify(path.join(fixtures, 'ip-addr.json'))} ;;
  "-j route") cat ${JSON.stringify(path.join(fixtures, 'ip-route.json'))} ;;
  "-o link show dev eth9") echo '9: eth9: <BROADCAST,MULTICAST,UP,LOWER_UP> mtu 1500 state UP' ;;
  "link show br-duid") exit 1 ;;
  "link show eth9") exit 0 ;;
  "-o link show type bridge") exit 0 ;;
esac
exit 1
`;
    try {
      const r = runWith('net-host.sh', { op: 'bridge_create', name: 'br-duid', uplink: 'eth9', stp: 'false', vlan_filtering: 'false', i_understand: 'false', confirm_sec: '30' },
        { ip, netplan: `#!/bin/sh\n[ -f ${JSON.stringify(drop)} ] || exit 1\nexit 0\n` }, { SSH_CONNECTION: '10.0.0.5 5555 192.168.1.10 22' });
      expect(r.status, r.stdout).toBe(0);
      expect(fs.readFileSync(drop, 'utf8')).toBe('[DHCPv4]\nClientIdentifier=duid\nIAID=305419896\n');
      expect(fs.statSync(drop).mode & 0o777).toBe(0o644);
      expect(fs.statSync(path.dirname(drop)).mode & 0o777).toBe(0o755);
      expect(fs.readFileSync(path.join(dir, '90-bosun-br-duid.yaml'), 'utf8')).toContain('dhcp-identifier: mac');
    } finally {
      fs.rmSync(path.join(dir, '90-bosun-br-duid.yaml'), { force: true });
      fs.rmSync(path.join(TEST_ROOT, 'etc/systemd/network/10-netplan-br-duid.network.d'), { recursive: true, force: true });
      fs.rmSync(path.join(leases, '9'), { force: true });
      fs.rmSync(path.join(TEST_ROOT, 'run/bosun-net/pending'), { force: true });
    }
  });

  it('keeps dhcp-identifier: mac when the lease used a MAC client identifier', () => {
    const dir = path.join(TEST_ROOT, 'etc/netplan');
    fs.mkdirSync(dir, { recursive: true });
    const leases = path.join(TEST_ROOT, 'run/systemd/netif/leases');
    fs.mkdirSync(leases, { recursive: true });
    fs.writeFileSync(path.join(leases, '9'), 'CLIENTID=01525400123456\n');
    const ip = `#!/bin/sh
case "$*" in
  "-j addr") cat ${JSON.stringify(path.join(fixtures, 'ip-addr.json'))} ;;
  "-j route") cat ${JSON.stringify(path.join(fixtures, 'ip-route.json'))} ;;
  "-o link show dev eth9") echo '9: eth9: <BROADCAST,MULTICAST,UP,LOWER_UP> mtu 1500 state UP' ;;
  "link show br-mac") exit 1 ;;
  "link show eth9") exit 0 ;;
  "-o link show type bridge") exit 0 ;;
esac
exit 1
`;
    try {
      const r = runWith('net-host.sh', { op: 'bridge_create', name: 'br-mac', uplink: 'eth9', stp: 'false', vlan_filtering: 'false', i_understand: 'false', confirm_sec: '30' },
        { ip, netplan: '#!/bin/sh\nexit 0\n' }, { SSH_CONNECTION: '10.0.0.5 5555 192.168.1.10 22' });
      expect(r.status, r.stdout).toBe(0);
      expect(fs.existsSync(path.join(TEST_ROOT, 'etc/systemd/network/10-netplan-br-mac.network.d'))).toBe(false);
      expect(fs.readFileSync(path.join(dir, '90-bosun-br-mac.yaml'), 'utf8')).toContain('dhcp-identifier: mac');
    } finally {
      fs.rmSync(path.join(dir, '90-bosun-br-mac.yaml'), { force: true });
      fs.rmSync(path.join(leases, '9'), { force: true });
      fs.rmSync(path.join(TEST_ROOT, 'run/bosun-net/pending'), { force: true });
    }
  });

  it('copies the NetworkManager DHCP client id and IAID to the bridge', () => {
    fs.mkdirSync(path.join(TEST_ROOT, 'run/NetworkManager'), { recursive: true });
    const log = path.join(TEST_ROOT, 'nm-bridge-id.log');
    fs.rmSync(log, { force: true });
    const nmcli = `#!/bin/sh
echo "$*" >> ${JSON.stringify(log)}
case "$*" in
  "-t -f NAME,DEVICE connection show --active") echo 'Wired connection 1:eth0' ;;
  "-g ipv4.dhcp-client-id connection show Wired connection 1") echo 'duid' ;;
  "-g ipv4.dhcp-iaid connection show Wired connection 1") echo '0x12345678' ;;
esac
exit 0
`;
    const ip = `#!/bin/sh
case "$*" in
  "-j addr") cat ${JSON.stringify(path.join(fixtures, 'ip-addr.json'))} ;;
  "-j route") cat ${JSON.stringify(path.join(fixtures, 'ip-route.json'))} ;;
  "route show default") echo 'default via 192.168.1.1 dev eth0' ;;
  "link show br-nm-id") exit 1 ;;
  "link show eth0") exit 0 ;;
  "-o link show type bridge") exit 0 ;;
esac
exit 1
`;
    const r = runWith('net-host.sh', { op: 'bridge_create', name: 'br-nm-id', uplink: 'eth0', stp: 'false', vlan_filtering: 'false', i_understand: 'true', confirm_sec: '30' },
      { ip, nmcli }, { SSH_CONNECTION: '10.0.0.5 5555 192.168.1.10 22' });
    expect(r.status, r.stdout).toBe(0);
    const calls = fs.readFileSync(log, 'utf8');
    expect(calls).toContain('ipv4.dhcp-client-id duid');
    expect(calls).toContain('ipv4.dhcp-iaid 0x12345678');
  });

  it('rolls back immediately when the bridge gets a different address than the uplink', () => {
    const dir = path.join(TEST_ROOT, 'etc/netplan');
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, '50-cloud-init.yaml'), [
      'network:', '  version: 2', '  ethernets:', '    eth0:', '      dhcp4: true', '',
    ].join('\n'));
    const marker = path.join(TEST_ROOT, 'br-wrong.applied');
    const applied = path.join(TEST_ROOT, 'ip-addr-applied.json');
    const syslog = path.join(TEST_ROOT, 'br-wrong-systemctl.log');
    fs.rmSync(syslog, { force: true });
    const systemctl = `#!/bin/sh
echo "$*" >> ${JSON.stringify(syslog)}
exit 0
`;
    const addr = JSON.parse(fs.readFileSync(path.join(fixtures, 'ip-addr.json'), 'utf8'));
    const row = JSON.parse(JSON.stringify(addr.find((r: { ifname: string }) => r.ifname === 'eth0')));
    row.ifname = 'br-wrong'; row.ifindex = 10; row.addr_info = [{ family: 'inet', local: '192.168.1.94', prefixlen: 24 }];
    addr.push(row);
    fs.writeFileSync(applied, JSON.stringify(addr));
    const ip = `#!/bin/sh
case "$*" in
  "-j addr") if [ -f ${JSON.stringify(marker)} ]; then cat ${JSON.stringify(applied)}; else cat ${JSON.stringify(path.join(fixtures, 'ip-addr.json'))}; fi ;;
  "-j route") cat ${JSON.stringify(path.join(fixtures, 'ip-route.json'))} ;;
  "route show default") echo 'default via 192.168.1.1 dev eth0' ;;
  "link show br-wrong") [ -f ${JSON.stringify(marker)} ] && exit 0; exit 1 ;;
  "link show eth0") exit 0 ;;
  "-o link show type bridge") exit 0 ;;
  "link delete br-wrong type bridge") exit 0 ;;
esac
exit 1
`;
    try {
      const r = runWith('net-host.sh', { op: 'bridge_create', name: 'br-wrong', uplink: 'eth0', stp: 'false', vlan_filtering: 'false', i_understand: 'true', confirm_sec: '30' },
        { ip, netplan: `#!/bin/sh\n: > ${JSON.stringify(marker)}\nexit 0\n`, systemctl },
        { SSH_CONNECTION: '10.0.0.5 5555 192.168.1.10 22', BOSUN_NET_WAIT_SEC: '1' });
      expect(r.status).toBe(1);
      expect(r.stdout).toContain('the bridge got 192.168.1.94/24 instead of 192.168.1.10/24; rolled back');
      expect(fs.existsSync(path.join(dir, '90-bosun-br-wrong.yaml'))).toBe(false);
      expect(fs.existsSync(path.join(TEST_ROOT, 'run/bosun-net/pending'))).toBe(false);
      expect(fs.readdirSync(path.join(TEST_ROOT, 'run/bosun-net')).some(n => n.startsWith('rolledback-'))).toBe(true);
      const calls = fs.readFileSync(syslog, 'utf8');
      expect(calls).toContain('stop bosun-net-');
      expect(calls).toContain('reset-failed bosun-net-');
    } finally {
      fs.rmSync(marker, { force: true });
      fs.rmSync(applied, { force: true });
    }
  });

  it('reports networkctl state when the bridge has no address', () => {
    const dir = path.join(TEST_ROOT, 'etc/netplan');
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, '50-cloud-init.yaml'), [
      'network:', '  version: 2', '  ethernets:', '    eth0:', '      dhcp4: true', '',
    ].join('\n'));
    const marker = path.join(TEST_ROOT, 'br-unmanaged.applied');
    const ip = `#!/bin/sh
case "$*" in
  "-j addr") cat ${JSON.stringify(path.join(fixtures, 'ip-addr.json'))} ;;
  "-j route") cat ${JSON.stringify(path.join(fixtures, 'ip-route.json'))} ;;
  "route show default") echo 'default via 192.168.1.1 dev eth0' ;;
  "link show br-unmanaged") exit 1 ;;
  "link show eth0") exit 0 ;;
  "-o link show type bridge") exit 0 ;;
  "link delete br-unmanaged type bridge") exit 0 ;;
esac
exit 1
`;
    const networkctl = `#!/bin/sh
case "$*" in
  *"list br-unmanaged"*) echo '3 br-unmanaged bridge off unmanaged' ;;
esac
exit 0
`;
    try {
      const r = runWith('net-host.sh', { op: 'bridge_create', name: 'br-unmanaged', uplink: 'eth0', stp: 'false', vlan_filtering: 'false', i_understand: 'true', confirm_sec: '30' },
        { ip, netplan: `#!/bin/sh\n: > ${JSON.stringify(marker)}\nexit 0\n`, networkctl },
        { SSH_CONNECTION: '10.0.0.5 5555 192.168.1.10 22', BOSUN_NET_WAIT_SEC: '1' });
      expect(r.status).toBe(1);
      expect(r.stdout).toContain('br-unmanaged is unmanaged by systemd-networkd and has no IPv4 address (expected 192.168.1.10/24); rolled back');
      expect(fs.existsSync(path.join(dir, '90-bosun-br-unmanaged.yaml'))).toBe(false);
    } finally {
      fs.rmSync(marker, { force: true });
    }
  });

  it('refuses to change a static uplink when a 0600 netplan file cannot be read', () => {
    const dir = path.join(TEST_ROOT, 'etc/netplan');
    fs.mkdirSync(dir, { recursive: true });
    const file = path.join(dir, '50-root-only.yaml');
    fs.writeFileSync(file, [
      'network:', '  version: 2', '  ethernets:', '    eth8:', '      dhcp4: false', '      addresses:', '        - 192.168.1.20/24', '',
    ].join('\n'));
    fs.chmodSync(file, 0o600);
    // Run as root in CI, where a 0600 file is still readable. A cat stub fails only for the netplan file, so the
    // script's read path is exercised exactly as it is for an unprivileged SSH user.
    const cat = `#!/bin/sh
case "$1" in
  *50-root-only.yaml) exit 1 ;;
esac
exec /bin/cat "$@"
`;
    const ip = `#!/bin/sh
case "$*" in
  "-j addr") cat ${JSON.stringify(path.join(fixtures, 'ip-addr.json'))} ;;
  "-j route") cat ${JSON.stringify(path.join(fixtures, 'ip-route.json'))} ;;
  "link show br-static") exit 1 ;;
  "link show eth8") exit 0 ;;
  "-o link show type bridge") exit 0 ;;
esac
exit 1
`;
    try {
      const r = runWith('net-host.sh', { op: 'bridge_create', name: 'br-static', uplink: 'eth8', stp: 'false', vlan_filtering: 'false', i_understand: 'false', confirm_sec: '30', access: 'direct' },
        { ip, netplan: '#!/bin/sh\nexit 0\n', cat }, { SSH_CONNECTION: '10.0.0.5 5555 192.168.1.10 22' });
      expect(r.status).toBe(1);
      expect(r.stdout).toContain('cannot read the netplan files for eth8');
      expect(fs.existsSync(path.join(dir, '90-bosun-br-static.yaml'))).toBe(false);
    } finally {
      fs.rmSync(file, { force: true });
    }
  });

  it('validates CIDRs and DHCP ranges before a network action runs', () => {
    const lib = fs.readFileSync(path.join(vmDir, 'scripts/lib/common.sh'), 'utf8') + '\n'
      + fs.readFileSync(path.join(vmDir, 'scripts/lib/net_common.sh'), 'utf8');
    const snippet = lib + `
for c in 192.168.1.1/24 10.0.0.1/8 192.168.1.1/33 300.1.1.1/24 192.168.1.1; do
  if nc_valid_cidr4 "$c"; then echo "cidr-ok:$c"; else echo "cidr-bad:$c"; fi
done
for r in '192.168.1.10 192.168.1.20 192.168.1.1/24' '192.168.1.20 192.168.1.10 192.168.1.1/24' '10.0.0.10 10.0.0.20 192.168.1.1/24' '192.168.1.0 192.168.1.20 192.168.1.1/24'; do
  set -- $r
  if nc_dhcp_ok "$1" "$2" "$3"; then echo "dhcp-ok:$1-$2"; else echo "dhcp-bad:$1-$2"; fi
done
`;
    const r = runSh(snippet);
    expect(r.status, r.stderr).toBe(0);
    expect(r.stdout).toContain('cidr-ok:192.168.1.1/24');
    expect(r.stdout).toContain('cidr-ok:10.0.0.1/8');
    expect(r.stdout).toContain('cidr-bad:192.168.1.1/33');
    expect(r.stdout).toContain('cidr-bad:300.1.1.1/24');
    expect(r.stdout).toContain('cidr-bad:192.168.1.1');
    expect(r.stdout).toContain('dhcp-ok:192.168.1.10-192.168.1.20');
    expect(r.stdout).toContain('dhcp-bad:192.168.1.20-192.168.1.10');
    expect(r.stdout).toContain('dhcp-bad:10.0.0.10-10.0.0.20');
    expect(r.stdout).toContain('dhcp-bad:192.168.1.0-192.168.1.20');
  });
});

describe('vm on an Unraid host', () => {
  const unraidDir = fs.mkdtempSync(path.join(os.tmpdir(), 'unraid-vm-'));
  const domains = path.join(unraidDir, 'domains');
  const isos = path.join(unraidDir, 'isos');
  const markerFile = path.join(TEST_ROOT, 'etc/unraid-version');
  const cfgFile = path.join(TEST_ROOT, 'boot/config/domain.cfg');
  const log = (name: string) => path.join(TEST_ROOT, name);
  const readLog = (name: string) => { try { return fs.readFileSync(log(name), 'utf8'); } catch { return ''; } };
  const setUnraid = (service = 'enable') => {
    fs.writeFileSync(markerFile, 'version="7.4.1"\n');
    fs.mkdirSync(path.dirname(cfgFile), { recursive: true });
    fs.writeFileSync(cfgFile, `SERVICE="${service}"\nDOMAINDIR="${domains}/"\nMEDIADIR="${isos}/"\n`);
    fs.mkdirSync(path.join(TEST_ROOT, 'proc/sys/kernel/random'), { recursive: true });
    fs.writeFileSync(path.join(TEST_ROOT, 'proc/sys/kernel/random/uuid'), '22222222-2222-4222-8222-222222222222\n');
  };
  const unsetUnraid = () => { fs.rmSync(markerFile, { force: true }); fs.rmSync(path.dirname(cfgFile), { recursive: true, force: true }); };
  beforeEach(() => { fs.mkdirSync(domains, { recursive: true }); fs.mkdirSync(isos, { recursive: true }); for (const f of ['virsh.log', 'define.xml', 'qemu-img.args']) fs.rmSync(log(f), { force: true }); });
  afterEach(() => { unsetUnraid(); fs.rmSync(domains, { recursive: true, force: true }); fs.rmSync(isos, { recursive: true, force: true }); });
  afterAll(() => fs.rmSync(unraidDir, { recursive: true, force: true }));

  // virsh that records its calls and keeps the XML given to `define`; no virt-install anywhere on the PATH.
  const virsh = (state = 'shut off', name = 'lab') => `#!/bin/sh
echo "$*" >> "$BOSUN_TEST_ROOT/virsh.log"
case "$*" in
  *net-list*) echo default; exit 0 ;;
  *pool-list*) exit 0 ;;
  *"list --all"*) echo " Id Name"; exit 0 ;;
  *dominfo*) exit 1 ;;
  *domname*) echo "${name}"; exit 0 ;;
  *domstate*) echo "${state}"; exit 0 ;;
  *dumpxml*) cat "$BOSUN_TEST_ROOT/dumpxml.xml"; exit 0 ;;
  *define*) for a in "$@"; do f=$a; done; cp "$f" "$BOSUN_TEST_ROOT/define.xml"; exit 0 ;;
esac
exit 0
`;
  const qemuImg = `#!/bin/sh
printf '%s\\n' "$*" >> "$BOSUN_TEST_ROOT/qemu-img.args"
for a in "$@"; do f=$a; done
case "$f" in *.qcow2) ;; *) shift; f=$2 ;; esac
for a in "$@"; do case "$a" in /*.qcow2) : > "$a" ;; esac; done
exit 0
`;
  const iso = () => { const f = path.join(isos, 'debian.iso'); fs.writeFileSync(f, 'iso'); return f; };
  const params = (over: Record<string, string> = {}) => ({ name: 'lab', vcpus: '2', memory: '2048', disk: '20', iso: iso(), ostype: 'linux', network: 'bridge=br0', start: 'false', access: 'direct', ...over });

  it('creates a VM in the VM folder without virt-install, with Unraid template metadata', () => {
    setUnraid();
    const r = runScript('create-iso.sh', params(), { virsh: virsh(), 'qemu-img': qemuImg });
    expect(r.status, r.stdout + r.stderr).toBe(0);
    expect(r.stdout).toContain('DONE');
    expect(readLog('qemu-img.args')).toContain(path.join(domains, 'lab', 'vdisk1.qcow2'));
    const xml = readLog('define.xml');
    expect(xml).toContain("<vmtemplate xmlns='http://unraid' name='Linux' icon='linux.png' os='linux'/>");
    expect(xml).toContain('<uuid>22222222-2222-4222-8222-222222222222</uuid>');
    expect(xml).toContain(`<source file='${path.join(domains, 'lab', 'vdisk1.qcow2')}'/>`);
    expect(xml).toContain(`<source file='${path.join(isos, 'debian.iso')}'/>`);
    expect(xml).toContain("<nvram template='/usr/share/qemu/ovmf-x64/OVMF_VARS-pure-efi.fd'>/etc/libvirt/qemu/nvram/22222222-2222-4222-8222-222222222222_VARS-pure-efi.fd</nvram>");
    expect(fs.existsSync(path.join(TEST_ROOT, 'etc/libvirt/qemu/nvram'))).toBe(true);
    expect(xml).toContain("<interface type='bridge'><source bridge='br0'/>");
    expect(xml).toContain("listen='127.0.0.1'");
    expect(xml).not.toContain('<tpm');
    expect(readLog('virsh.log')).toContain('define');
    expect(readLog('virsh.log')).not.toContain('start lab');
  });

  it('gives Windows 11 its TPM firmware, a tpm-tis device and the Windows 11 template', () => {
    setUnraid();
    const r = runScript('create-iso.sh', params({ ostype: 'win11', network: 'none', start: 'true' }), { virsh: virsh(), 'qemu-img': qemuImg, swtpm: '#!/bin/sh\nexit 0\n' });
    expect(r.status, r.stdout + r.stderr).toBe(0);
    const xml = readLog('define.xml');
    expect(xml).toContain("name='Windows 11' icon='windows11.png' os='windowstpm'");
    expect(xml).toContain('OVMF_CODE-pure-efi-tpm.fd');
    expect(xml).toContain("<tpm model='tpm-tis'>");
    expect(xml).not.toContain('<interface');
    expect(readLog('virsh.log')).toContain('start lab');
  });

  it('refuses when the VM folder is missing (array not started) instead of making one in RAM', () => {
    setUnraid();
    fs.rmSync(domains, { recursive: true, force: true });
    const r = runScript('create-iso.sh', params(), { virsh: virsh(), 'qemu-img': qemuImg });
    expect(r.status).not.toBe(0);
    expect(r.stdout).toContain('does not exist');
    expect(fs.existsSync(domains)).toBe(false);
  });

  it('says the VM service is off instead of a generic permission error', () => {
    setUnraid('disable');
    const off = '#!/bin/sh\ncase "$*" in *--version*) echo 12.2.0; exit 0 ;; esac\nexit 1\n';
    const r = runScript('create-iso.sh', params(), { virsh: off, 'qemu-img': qemuImg });
    expect(r.status).not.toBe(0);
    expect(r.stdout).toContain("Unraid's VM service is off");
  });

  it('lists the media folder ISOs, reports Unraid and turns cloud images off', () => {
    setUnraid();
    iso();
    const r = runScript('inventory.sh', { access: 'direct' }, { virsh: virsh(), ip: '#!/bin/sh\nexit 0\n', swtpm: '#!/bin/sh\nexit 0\n' });
    expect(r.status, r.stderr).toBe(0);
    const doc = JSON.parse(r.stdout.trim());
    expect(doc.unraid).toBe(true);
    expect(doc.cloud_supported).toBe(false);
    expect(doc.vm_path).toBe(domains);
    expect(doc.isos.map((x: { name: string }) => x.name)).toContain('debian.iso');
    expect(doc.storage_note).toBe('');
  });

  it('inventory names the service when it is off', () => {
    setUnraid('disable');
    const off = '#!/bin/sh\ncase "$*" in *--version*) echo 12.2.0; exit 0 ;; esac\nexit 1\n';
    const r = runScript('inventory.sh', { access: 'direct' }, { virsh: off, ip: '#!/bin/sh\nexit 0\n' });
    const doc = JSON.parse(r.stdout.trim());
    expect(doc.usable).toBe(false);
    expect(doc.note).toContain("Unraid's VM service is off");
  });

  it('delete removes disks in the VM folder and keeps ones outside it', () => {
    setUnraid();
    const dir = path.join(domains, 'lab');
    fs.mkdirSync(dir, { recursive: true });
    const inside = path.join(dir, 'vdisk1.qcow2');
    const outside = path.join(unraidDir, 'elsewhere.img');
    fs.writeFileSync(inside, 'd'); fs.writeFileSync(outside, 'd');
    fs.writeFileSync(log('dumpxml.xml'), `<domain><devices><disk type='file' device='disk'><source file='${inside}'/></disk><disk type='file' device='disk'><source file='${outside}'/></disk></devices></domain>`);
    const r = runScript('delete-vm.sh', { id: '11111111-1111-4111-8111-111111111111', typed_name: 'lab', force: 'false', delete_disks: 'true', access: 'direct' }, { virsh: virsh() });
    expect(r.status, r.stdout + r.stderr).toBe(0);
    expect(fs.existsSync(inside)).toBe(false);
    expect(fs.existsSync(dir)).toBe(false);
    expect(fs.existsSync(outside)).toBe(true);
    expect(r.stdout).toContain('outside the VM folder');
  });
});
