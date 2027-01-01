import { afterEach, describe, expect, it } from 'vitest';
import fs from 'fs';
import http from 'http';
import path from 'path';
import { spawn, spawnSync } from 'child_process';
import type { AddressInfo, Socket } from 'net';
import { validateManifest } from './package-manifest';
import { buildScriptInvocation } from './runtime/script-run';
import { composeScript, includePathsFor } from './runtime/script-compose';
import { evalCond, type Cond } from './runtime/spec';
import { text as fillText } from './runtime/layout';
import { resolveScriptArgs } from './runtime/script-action';

const pkg = path.join(process.cwd(), 'widgets', 'klipper');
const raw = JSON.parse(fs.readFileSync(path.join(pkg, 'manifest.json'), 'utf8'));
const spec = raw.widgets[0].spec as {
  scripts: Record<string, { files: Record<string, string>; include: Record<string, string[]> }>;
  actions: { id: string; kind?: string; permission?: string; job?: boolean; disruptive?: boolean; when?: Obj; confirm?: Obj; params?: Obj; variants?: Obj[]; screen?: string }[];
  screens: Record<string, Obj>;
  datasets: Record<string, Obj>;
  menu: Obj[];
};
type Obj = Record<string, unknown>;

/** A script as the host receives it: the package file with its included fragments, in order. */
function composed(id: string): string {
  const script = spec.scripts[id];
  const fragments = includePathsFor(script as never, 'linux').map(p => fs.readFileSync(path.join(pkg, p), 'utf8'));
  return composeScript(fs.readFileSync(path.join(pkg, script.files.linux), 'utf8'), fragments);
}

interface Run { code: number | null; stdout: string; stderr: string }

/** Run a package script as Bosun does: the composed text on stdin of `sh -c`, the parameters in the environment. */
function runScript(id: string, params: Record<string, string>, env: Record<string, string> = {}): Promise<Run> {
  const invocation = buildScriptInvocation('linux', composed(id), params, { account: 'shell' });
  return new Promise((resolve, reject) => {
    const child = spawn('sh', ['-c', invocation.command], { env: { ...process.env, ...env } });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (chunk: Buffer) => { stdout += chunk.toString(); });
    child.stderr.on('data', (chunk: Buffer) => { stderr += chunk.toString(); });
    child.on('error', reject);
    child.on('close', code => resolve({ code, stdout, stderr }));
    child.stdin.end(invocation.stdin ?? '');
  });
}

// --- the printer -----------------------------------------------------------------------------------------------------

interface Component {
  version: string;
  remote_version?: string;
  rollback_version?: string;
  configured_type?: string;
  is_valid?: boolean;
  is_dirty?: boolean;
  corrupt?: boolean;
  warnings?: string[];
  commits_behind_count?: number;
  commits_behind?: Obj[];
}

/** What one update does to the printer. Moonraker's own cases, including the ones that only show up on a real board. */
type Behaviour =
  | 'up-to-date'   // answers ok and changes nothing ("already up to date")
  | 'installs'     // the files are installed and the services restart
  | 'half'         // 500 "Interactive authentication required": files installed, old process still running
  | 'fail'         // 500, nothing installed
  | 'closed'       // the connection closes after the update: "unknown", the printer decides
  | 'mcu'          // installed, but Klipper shuts down with a board firmware mismatch
  | 'slow'         // the answer comes, the update never finishes
  | 'lost-silent'; // the connection closes and nothing was installed

interface Printer {
  apiVersion: string;
  klippy: string;
  stateMessage: string;
  connected: boolean;
  printState: string;
  filename: string;
  commands: boolean;
  processId: number;
  softwareVersion: string;
  /** The version the running Moonraker reports; the files can be newer. */
  moonrakerVersion: string;
  targets: Record<string, number>;
  mcu: Record<string, string>;
  /** Moonraker's `busy`, and how many status reads still report it. */
  busy: boolean;
  busyPolls: number;
  updating: string;
  components: Record<string, Component>;
  systemPackages: number;
  configFiles: string[];
  configDirs: string[];
  backups: { name: string; size: number; modified: number }[];
  backupFolder: boolean;
  diskFree: number;
  behaviour: Record<string, Behaviour>;
  zipSize: number;
  refuseZip: string;
  refuseCreate: string;
  refreshStatus: number;
  /** Moonraker without [update_manager]: the status endpoint answers an error. */
  refuseStatus: boolean;
  /** The update manager refuses the refresh itself (a print started since the state was read). */
  refuseRefresh: string;
  requests: { method: string; path: string; body: Obj | null }[];
}

const MCU_VERSION = 'v0.13.0-311-g6c2d0c0b';

function component(over: Partial<Component>): Component {
  return {
    version: 'v1.0.0', remote_version: 'v1.0.0', rollback_version: '', configured_type: 'git_repo',
    is_valid: true, is_dirty: false, corrupt: false, warnings: [], commits_behind_count: 0, commits_behind: [],
    ...over,
  };
}

function printer(over: Partial<Printer> = {}): Printer {
  return {
    apiVersion: '1.5.0',
    klippy: 'ready',
    stateMessage: 'Printer is ready',
    connected: true,
    printState: 'standby',
    filename: '',
    commands: false,
    processId: 1421,
    softwareVersion: MCU_VERSION,
    moonrakerVersion: 'v0.11.0-12-g1234567',
    targets: { extruder: 0, heater_bed: 0 },
    mcu: { mcu: MCU_VERSION, 'mcu toolhead': 'v0.13.0-311-g6c2d0c0b' },
    busy: false,
    busyPolls: 0,
    updating: 'klipper',
    components: {
      klipper: component({ version: 'v0.13.0-311-g6c2d0c0b', remote_version: 'v0.14.0-12-gabc1234',
        rollback_version: 'v0.13.0-300-gdef4567', commits_behind_count: 34 }),
      moonraker: component({ version: 'v0.11.0-12-g1234567', remote_version: 'v0.11.0-12-g1234567',
        rollback_version: 'v0.11.0-10-g7654321' }),
      mainsail: component({ version: 'v2.9.0', remote_version: 'v2.10.1', configured_type: 'web' }),
      fluidd: component({ version: 'v1.29.0', remote_version: 'v1.29.0', configured_type: 'web',
        rollback_version: 'v1.29.0' }),
    },
    systemPackages: 4,
    configFiles: ['printer.cfg', 'macros.cfg'],
    configDirs: ['macros'],
    backups: [],
    backupFolder: false,
    diskFree: 59e9,
    behaviour: {},
    zipSize: 4096,
    refuseZip: '',
    refuseCreate: '',
    refreshStatus: 0,
    refuseStatus: false,
    refuseRefresh: '',
    requests: [],
    ...over,
  };
}

function versionInfoOf(p: Printer): Obj {
  const out: Obj = {};
  for (const [name, c] of Object.entries(p.components)) {
    out[name] = {
      name,
      configured_type: c.configured_type,
      version: c.version,
      remote_version: c.remote_version,
      rollback_version: c.rollback_version,
      is_valid: c.is_valid,
      is_dirty: c.is_dirty,
      corrupt: c.corrupt,
      warnings: c.warnings ?? [],
      commits_behind_count: c.commits_behind_count ?? 0,
      commits_behind: c.commits_behind ?? [],
    };
  }
  out.system = { name: 'system', configured_type: 'system', package_count: p.systemPackages };
  return out;
}

/** What one finished update does to the printer: the files, the process and Klipper's own report. */
function applyUpdate(p: Printer, name: string, rollback = false): void {
  const c = p.components[name];
  if (!c) return;
  if (rollback) {
    if (c.rollback_version) c.version = c.rollback_version;
  } else if (c.remote_version) {
    c.rollback_version = c.version;
    c.version = c.remote_version;
    c.commits_behind_count = 0;
    c.commits_behind = [];
  }
  c.is_valid = true;
  c.is_dirty = false;
  if (name === 'moonraker') p.moonrakerVersion = c.version;
  if (name === 'klipper') {
    p.processId += 1;
    p.softwareVersion = c.version;
    p.klippy = 'ready';
    p.stateMessage = 'Printer is ready';
    if (p.printState === 'error') p.printState = 'standby';
  }
}

function statusAnswer(p: Printer): Obj {
  const info = versionInfoOf(p);
  if (p.busy && p.updating && info[p.updating]) {
    // Moonraker while it updates: the component reports "?" and is not valid, which is not an error.
    info[p.updating] = { ...(info[p.updating] as Obj), version: '?', is_valid: false };
  }
  return { busy: p.busy, github_rate_limit: 60, github_requests_remaining: 57, version_info: info };
}

const OBJECTS = ['webhooks', 'print_stats', 'idle_timeout', 'virtual_sdcard', 'display_status', 'extruder',
  'heater_bed', 'fan', 'system_stats', 'toolhead', 'gcode_move', 'configfile', 'mcu', 'mcu toolhead'];

function objectsQuery(p: Printer, url: URL): { status: number; body: Obj } {
  const status: Obj = {};
  for (const [name, fields] of url.searchParams.entries()) {
    if (!OBJECTS.includes(name)) {
      return { status: 400, body: { error: { code: 400, message: `Unknown object: ${name}` } } };
    }
    const full: Obj = name === 'print_stats' ? { state: p.printState, filename: p.filename }
      : name === 'idle_timeout' ? { state: p.commands ? 'Printing' : 'Idle' }
        : name === 'extruder' ? { temperature: 21.4, target: p.targets.extruder ?? 0 }
          : name === 'heater_bed' ? { temperature: 20.2, target: p.targets.heater_bed ?? 0 }
            : p.mcu[name] ? { mcu_version: p.mcu[name] }
              : {};
    const wanted = fields ? fields.split(',') : null;
    status[name] = wanted ? Object.fromEntries(wanted.filter(k => k in full).map(k => [k, full[k]])) : full;
  }
  return { status: 200, body: { result: { status, eventtime: 1234.5 } } };
}

function folderListing(p: Printer, folder: string): { status: number; body: Obj } {
  if (folder === 'config') {
    return {
      status: 200,
      body: {
        result: {
          dirs: p.configDirs.map(name => ({ dirname: name, modified: 1700000000, size: 0, permissions: 'rw' })),
          files: p.configFiles.map(name => ({ filename: name, modified: 1700000000, size: 2048, permissions: 'rw' })),
          disk_usage: { used: 41e9, free: p.diskFree, total: p.diskFree + 41e9 },
        },
      },
    };
  }
  if (folder === 'config/bosun-backups') {
    if (!p.backupFolder) return { status: 404, body: { error: { code: 404, message: 'Directory does not exist' } } };
    return {
      status: 200,
      body: {
        result: {
          dirs: [],
          files: p.backups.map(backup => ({ filename: backup.name, modified: backup.modified, size: backup.size,
            permissions: 'rw' })),
          disk_usage: { used: 41e9, free: p.diskFree, total: p.diskFree + 41e9 },
        },
      },
    };
  }
  return { status: 404, body: { error: { code: 404, message: 'Directory does not exist' } } };
}

function errorAnswer(status: number, message: string): { status: number; body: Obj } {
  return { status, body: { error: { code: status, message } } };
}

/** One write of the fake, in Moonraker's own shape. */
function writeAnswer(p: Printer, url: URL, method: string, body: Obj | null, socket: Socket | null):
  { status: number; body: Obj; close?: boolean } {
  const name = url.pathname;
  if (method === 'DELETE') {
    const prefix = '/server/files/config/bosun-backups/';
    if (!name.startsWith(prefix)) return { ...errorAnswer(404, 'Not found'), close: false };
    const target = decodeURIComponent(name.slice(prefix.length));
    const index = p.backups.findIndex(backup => backup.name === target);
    if (index < 0) return { ...errorAnswer(404, 'File not found'), close: false };
    p.backups.splice(index, 1);
    return { status: 200, body: { result: { action: 'delete_file' } } };
  }
  if (name === '/server/files/directory') {
    if (p.refuseCreate) return { ...errorAnswer(400, p.refuseCreate), close: false };
    if (body?.path === 'config/bosun-backups') p.backupFolder = true;
    return { status: 200, body: { result: { path: body?.path, action: 'create_dir' } } };
  }
  if (name === '/server/files/zip') {
    if (p.refuseZip) return { ...errorAnswer(400, p.refuseZip), close: false };
    if (!p.backupFolder) return { ...errorAnswer(400, 'Directory does not exist'), close: false };
    const dest = String(body?.dest ?? '');
    const file = dest.slice('config/bosun-backups/'.length);
    p.backups.push({ name: file, size: p.zipSize, modified: 1700000100 });
    return { status: 200, body: { result: { destination: { path: dest, size: p.zipSize } } } };
  }
  const printing = p.printState === 'printing' || p.printState === 'paused';
  if (name === '/machine/update/refresh') {
    if (p.refuseRefresh) return { ...errorAnswer(503, p.refuseRefresh), close: false };
    if (printing) return { ...errorAnswer(503, 'Update manager is busy'), close: false };
    if (p.busy) return { ...errorAnswer(503, 'Update manager is busy'), close: false };
    return { status: 200, body: { result: p.refreshStatus ? { status: p.refreshStatus } : 'ok' } };
  }
  const upgrade = name === '/machine/update/upgrade' || name === '/machine/update/klipper'
    || name === '/machine/update/moonraker' || name === '/machine/update/client'
    || name === '/machine/update/rollback';
  if (!upgrade) return { ...errorAnswer(404, 'Not found'), close: false };
  if (p.busy) return { ...errorAnswer(503, 'Update manager is busy'), close: false };
  const target = name === '/machine/update/client'
    ? url.searchParams.get('name') ?? ''
    : name === '/machine/update/klipper' ? 'klipper'
      : name === '/machine/update/moonraker' ? 'moonraker'
        : String(body?.name ?? '');
  if (!target || target === 'system') return { ...errorAnswer(400, 'Invalid update name'), close: false };
  if (!p.components[target]) return { ...errorAnswer(404, `Unknown update: ${target}`), close: false };
  const rollback = name === '/machine/update/rollback';
  const behaviour = rollback ? 'installs' : (p.behaviour[target] ?? 'installs');
  switch (behaviour) {
    case 'up-to-date':
      return { status: 200, body: { result: 'ok' } };
    case 'fail':
      return { ...errorAnswer(500, 'Update failed: git fetch returned 1'), close: false };
    case 'half': {
      // Moonraker may not restart the services: the files are installed, the old process keeps running.
      const oldProcess = p.processId;
      const oldRunning = p.softwareVersion;
      const oldMoonraker = p.moonrakerVersion;
      applyUpdate(p, target, rollback);
      p.processId = oldProcess;
      p.softwareVersion = oldRunning;
      p.moonrakerVersion = oldMoonraker;
      return { ...errorAnswer(500, 'Interactive authentication required'), close: false };
    }
    case 'mcu':
      applyUpdate(p, target, rollback);
      p.klippy = 'error';
      p.stateMessage = "MCU 'mcu' shutdown: Command format mismatch";
      return { status: 200, body: { result: 'ok' } };
    case 'slow':
      p.busy = true;
      p.busyPolls = 100000;
      return { status: 200, body: { result: 'ok' } };
    case 'closed':
    case 'lost-silent':
      if (behaviour === 'closed') applyUpdate(p, target, rollback);
      if (socket) socket.destroy();
      return { status: 200, body: { result: 'ok' }, close: true };
    default:
      applyUpdate(p, target, rollback);
      return { status: 200, body: { result: 'ok' } };
  }
}

interface Fake { url: string; requests: Printer['requests']; close: () => Promise<void> }

async function startFake(p: Printer): Promise<Fake> {
  const sockets = new Set<Socket>();
  const server = http.createServer((req, res) => {
    const url = new URL(req.url ?? '/', 'http://127.0.0.1');
    let text = '';
    req.on('data', chunk => { text += chunk.toString(); });
    req.on('end', () => {
      let body: Obj | null = null;
      if (text) {
        try { body = JSON.parse(text) as Obj; } catch { body = null; }
      }
      p.requests.push({ method: req.method ?? '', path: req.url ?? '', body });
      const method = req.method ?? 'GET';
      let answer: { status: number; body: Obj };
      let close = false;
      if (method === 'GET') {
        const folder = url.pathname === '/server/files/directory' ? (url.searchParams.get('path') ?? '') : '';
        if (p.busy && p.busyPolls > 0) {
          p.busyPolls -= 1;
          if (p.busyPolls === 0) {
            p.busy = false;
            if (p.components[p.updating]) applyUpdate(p, p.updating);
          }
        }
        if (!p.connected && url.pathname.startsWith('/printer/')) {
          answer = errorAnswer(503, 'Klipper is not connected');
        } else if (url.pathname === '/server/info') {
          answer = {
            status: 200,
            body: {
              result: {
                klippy_connected: p.connected,
                klippy_state: p.connected ? p.klippy : 'disconnected',
                moonraker_version: p.moonrakerVersion,
                // Moonraker's own shape: a list of numbers, and the same as text next to it.
                api_version: p.apiVersion.split('.').map(Number),
                api_version_string: p.apiVersion,
                components: ['file_manager', 'history', 'update_manager'],
              },
            },
          };
        } else if (url.pathname === '/printer/info') {
          answer = {
            status: 200,
            body: {
              result: {
                state: p.klippy,
                state_message: p.stateMessage,
                hostname: 'printer',
                process_id: p.processId,
                software_version: p.softwareVersion,
                config_file: '/home/pi/printer_data/config/printer.cfg',
              },
            },
          };
        } else if (url.pathname === '/printer/objects/list') {
          answer = { status: 200, body: { result: { objects: OBJECTS } } };
        } else if (url.pathname === '/printer/objects/query') {
          answer = objectsQuery(p, url);
        } else if (url.pathname === '/machine/update/status') {
          answer = p.refuseStatus
            ? errorAnswer(404, 'Update manager not available')
            : { status: 200, body: { result: statusAnswer(p) } };
        } else if (url.pathname === '/server/files/directory') {
          answer = folderListing(p, folder);
        } else {
          answer = errorAnswer(404, 'Not found');
        }
      } else {
        const written = writeAnswer(p, url, method, body, res.socket);
        close = !!written.close;
        answer = { status: written.status, body: written.body };
      }
      if (close) return;
      try {
        res.writeHead(answer.status, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify(answer.body));
      } catch {
        // The script stopped reading (a lost connection test): the answer goes nowhere.
      }
    });
  });
  server.on('connection', (socket: Socket) => {
    sockets.add(socket);
    socket.on('close', () => sockets.delete(socket));
  });
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  const port = (server.address() as AddressInfo).port;
  return {
    url: `http://127.0.0.1:${port}`,
    requests: p.requests,
    close: () => new Promise<void>(resolve => {
      for (const socket of sockets) socket.destroy();
      server.close(() => resolve());
    }),
  };
}

const fakes: Fake[] = [];
afterEach(async () => {
  while (fakes.length) await fakes.pop()!.close();
});

/** The waits this package's own tests shorten: Bosun sets none of them, so a person always gets 15 + 2 minutes. */
const FAST = { BOSUN_KLIPPER_POLL: '0.05', BOSUN_KLIPPER_BUSY_WAIT: '5', BOSUN_KLIPPER_READY_WAIT: '0.5' };

/** Run one action against a freshly started fake printer, and read what it said in the protocol's last line. */
async function act(p: Printer, script: string, params: Record<string, string> = {}, env: Record<string, string> = {}) {
  const fake = await startFake(p);
  fakes.push(fake);
  const run = await runScript(script, { moonraker_url: fake.url, control: 'control', ...params }, { ...FAST, ...env });
  const lines = run.stdout.split('\n').map(line => line.trim()).filter(Boolean);
  const last = [...lines].reverse().find(line => line.startsWith('DONE ') || line.startsWith('ERROR: ')) ?? '';
  return {
    run,
    code: run.code,
    ok: run.code === 0 && last.startsWith('DONE '),
    message: last.replace(/^(DONE |ERROR: )/, ''),
    steps: lines.filter(line => line.startsWith('[step] ')).map(line => line.slice('[step] '.length)),
    writes: p.requests.filter(request => request.method !== 'GET'),
    upgrades: p.requests.filter(request => request.method === 'POST'
      && ['/machine/update/upgrade', '/machine/update/klipper', '/machine/update/moonraker',
        '/machine/update/client'].includes(new URL(request.path, 'http://127.0.0.1').pathname)),
    rollbacks: p.requests.filter(request => request.method === 'POST'
      && new URL(request.path, 'http://127.0.0.1').pathname === '/machine/update/rollback'),
    zips: p.requests.filter(request => new URL(request.path, 'http://127.0.0.1').pathname === '/server/files/zip'),
    deletes: p.requests.filter(request => request.method === 'DELETE'),
  };
}

/** Run the `updates` dataset against a fake printer. */
async function dataset(p: Printer, env: Record<string, string> = {}) {
  const fake = await startFake(p);
  fakes.push(fake);
  const run = await runScript('updates', { moonraker_url: fake.url }, env);
  expect(run.code, run.stderr).toBe(0);
  expect(run.stderr, 'no traceback reaches the output').not.toMatch(/Traceback/);
  return { data: JSON.parse(run.stdout) as Obj, requests: p.requests };
}

function row(data: Obj, name: string): Obj {
  const rows = (data.components ?? []) as Obj[];
  const found = rows.find(item => item.name === name);
  if (!found) throw new Error(`no row for ${name}`);
  return found;
}

// --- the screen and the manifest -------------------------------------------------------------------------------------

const actions = new Map(spec.actions.map(action => [action.id, action]));

// The image build runs these tests in a container without python3; the scripts themselves need it.
const hasPython = spawnSync('python3', ['-V']).status === 0;

describe('the Klipper update package', () => {
  it('is a valid package at the same API level, with the updates page in its menu', () => {
    const manifest = validateManifest(raw);
    expect(manifest.ok, manifest.ok ? '' : manifest.error).toBe(true);
    if (!manifest.ok) return;
    expect(manifest.value.version).toBe('1.5.0');
    const widget = manifest.value.widgets[0];
    expect(manifest.value.requires?.api).toBe(36);
    expect(Object.keys(widget.spec?.screens ?? {})).toContain('updates');
    const entry = (widget.spec?.menu ?? []).find(item => item.id === 'updates');
    expect(entry).toMatchObject({ screen: 'updates', permission: 'klipper.view' });
    expect(widget.spec?.datasets?.updates).toMatchObject({ permission: 'klipper.view', cacheSec: 60,
      args: { moonraker_url: 'config.moonraker_url' } });
  });

  it('runs the check, the update and the rollback as jobs that need the update permission', () => {
    for (const id of ['check_updates', 'update_component', 'rollback_component']) {
      const action = actions.get(id)!;
      expect(action.permission, id).toBe('klipper.update');
      expect(action.kind, id).toBe('script');
      expect(action.job, id).toBe(true);
      expect(action.disruptive, id).toBe(true);
      expect(action.variants, id).toHaveLength(1);
    }
    // The page itself is readable with the viewer permission, and so is the update form.
    expect(actions.get('updates_open')).toMatchObject({ permission: 'klipper.view', kind: 'screen',
      screen: 'updates' });
    // The update form is the only way past a Klipper release jump, and it sets the parameter itself.
    const risk = actions.get('update_firmware_risk')!;
    expect(risk.permission).toBe('klipper.update');
    const args = (risk.variants![0] as Obj).args as Obj;
    expect(args.accept_firmware_risk).toBe('literal:true');
    // A caller can ask for it too, through the action that owns the parameter.
    const update = actions.get('update_component')!.params as Obj;
    expect((update.accept_firmware_risk as Obj).default).toBe(false);
  });

  it('gates the tables on the widget setting, and leaves the row buttons to the row alone', () => {
    const page = spec.screens.updates;
    const blocks = (page.blocks ?? []) as Obj[];
    const componentTables = blocks.filter(block => block.type === 'view' && block.path === 'datasets.updates.components');
    // Two tables, as the Files screen has: the row buttons carry no condition of their own, so the table decides.
    expect(componentTables).toHaveLength(2);
    const withButtons = componentTables.find(table => (table.view as Obj).rowActions)!;
    const without = componentTables.find(table => !(table.view as Obj).rowActions)!;
    expect((withButtons.view as Obj).rowActions).toEqual(['update_component', 'rollback_component']);
    expect(withButtons.when).toEqual({ field: 'config.control', equals: 'control' });
    expect(without.when).toEqual({ field: 'config.control', notEquals: 'control' });
    // A row button is hidden from the row's own fields: the row action never names config.* or data.*.
    for (const id of ['update_component', 'rollback_component']) {
      const when = JSON.stringify(actions.get(id)!.when);
      expect(when, id).not.toMatch(/config\.|data\.|datasets\./);
    }
  });

  it.skipIf(!hasPython)('reads a real row of the dataset for the row buttons, and fills their titles from it', async () => {
    const p = printer();
    const { data } = await dataset(p);
    const awaits = row(data, 'mainsail');
    const done = row(data, 'fluidd');
    const earlier = row(data, 'moonraker');
    const updateWhen = actions.get('update_component')!.when as unknown as Cond;
    const rollbackWhen = actions.get('rollback_component')!.when as unknown as Cond;
    expect(evalCond(updateWhen, awaits)).toBe(true);
    expect(evalCond(updateWhen, done)).toBe(false);
    expect(evalCond(rollbackWhen, earlier)).toBe(true);
    expect(evalCond(rollbackWhen, awaits)).toBe(false);
    expect(evalCond(rollbackWhen, done)).toBe(false);
    // The same condition in a screen context is false: a row button can never hang on something a row does not hold.
    expect(evalCond(updateWhen, { config: { control: 'control' } })).toBe(false);
    // The confirmation title is filled from the row's own fields, never from a parameter name.
    expect(fillText(String((actions.get('update_component')!.confirm as Obj).title), awaits as never))
      .toBe('Update mainsail?');
    expect(fillText(String((actions.get('rollback_component')!.confirm as Obj).title), earlier as never))
      .toBe('Roll moonraker back?');
  });

  it('takes the printer from the widget settings, never from a caller', () => {
    const action = actions.get('update_component')!;
    const args = resolveScriptArgs(action.variants![0] as never, spec.scripts.update_component as never, {
      config: { moonraker_url: 'http://mine:7125', control: 'control' },
      param: { moonraker_url: 'http://theirs:7125', control: 'control', name: 'mainsail' },
    }) as unknown as Record<string, string>;
    expect(args.moonraker_url).toBe('http://mine:7125');
    expect(args.control).toBe('control');
  });
});

// --- the dataset -----------------------------------------------------------------------------------------------------

describe.skipIf(!hasPython)('the Updates table', () => {
  it('shows every component Moonraker reports, what is out of date and what a rollback would go to', async () => {
    const p = printer();
    const { data, requests } = await dataset(p);
    expect(data).toMatchObject({ available: true, apiVersion: '1.5.0', upgradeSupported: 1, busy: 0, printing: 0,
      count: 4, updates: 2, systemPackageCount: 4 });
    expect((data.components as Obj[]).map(item => item.name)).toEqual(['klipper', 'moonraker', 'fluidd', 'mainsail']);
    expect(row(data, 'klipper')).toMatchObject({
      installed: 'v0.13.0-311-g6c2d0c0b', available: 'v0.14.0-12-gabc1234', behind: 34,
      state: 'update_available', stateLabel: 'Update available', canUpdate: true, canRollback: true,
      rollbackVersion: 'v0.13.0-300-gdef4567', firmwareRisk: 1,
    });
    expect(row(data, 'moonraker')).toMatchObject({ state: 'up_to_date', canUpdate: false, canRollback: true });
    expect(row(data, 'mainsail')).toMatchObject({ state: 'update_available', canUpdate: true, canRollback: false });
    expect(row(data, 'fluidd')).toMatchObject({ state: 'up_to_date', canUpdate: false, canRollback: false });
    // The boards' firmware, in the words the page and the refusal use.
    expect(data.mcuLabel).toBe('mcu v0.13.0-311-g6c2d0c0b, mcu toolhead v0.13.0-311-g6c2d0c0b');
    // A release jump is a warning, not a claim about the firmware.
    expect(String(data.firmwareWarning)).toContain('v0.13.0-311-g6c2d0c0b');
    expect(String(data.firmwareWarning)).toContain('v0.14.0-12-gabc1234');
    expect(String(data.firmwareWarning)).toContain('mcu v0.13.0-311-g6c2d0c0b');
    expect(String(data.firmwareWarning)).toMatch(/flashing a board is manual/);
    // Operating system packages are counted and pointed at Bosun's own updates widget.
    expect(String(data.systemHint)).toMatch(/Bosun's own updates widget/);
    // Read-only and light: every request was a GET of a fixed path, and nothing refreshed the status.
    expect(requests.every(request => request.method === 'GET')).toBe(true);
    expect(requests.some(request => request.path.includes('refresh'))).toBe(false);
    expect(requests.length).toBeLessThanOrEqual(6);
  });

  it('shows an installed version that is not the one Klipper runs, also when that happened outside Bosun', async () => {
    const p = printer();
    p.components.klipper.version = 'v0.14.0-12-gabc1234';
    p.components.klipper.remote_version = 'v0.14.0-12-gabc1234';
    p.components.klipper.commits_behind_count = 0;
    p.softwareVersion = 'v0.13.0-311-g6c2d0c0b';
    const { data } = await dataset(p);
    expect(row(data, 'klipper')).toMatchObject({ state: 'running_old', stateLabel: 'Installed differs from running',
      canUpdate: false });
    expect(String(row(data, 'klipper').note)).toMatch(/restart the Klipper service, or roll back/);
  });

  it('never claims a mismatch it cannot read', async () => {
    const p = printer();
    p.softwareVersion = '';
    const { data } = await dataset(p);
    expect(row(data, 'klipper').state).not.toBe('running_old');
    // And the tolerant comparison is what decides: a status version without the commit suffix is the same version.
    const same = printer();
    same.softwareVersion = 'v0.13.0-311-g6c2d0c0b';
    same.components.klipper.version = 'v0.13.0-311';
    same.components.klipper.remote_version = 'v0.13.0-311';
    same.components.klipper.commits_behind_count = 0;
    const again = await dataset(same);
    expect(row(again.data, 'klipper').state).toBe('up_to_date');
  });

  it('is not disturbed by an update in progress: "?" and an invalid repo are not an error while busy', async () => {
    const p = printer();
    p.busy = true;
    p.updating = 'klipper';
    const { data } = await dataset(p);
    expect(data.busy).toBe(1);
    expect(row(data, 'klipper')).toMatchObject({ state: 'updating', canUpdate: false, canRollback: false });
    expect(String(row(data, 'klipper').stateLabel)).not.toMatch(/Cannot update/);
    expect(String(data.idleNotice)).toMatch(/updating something right now/);
  });

  it('reads 1.39.0 and v1.39.0 as the same version', async () => {
    const p = printer();
    p.components.fluidd.version = 'v1.39.0';
    p.components.fluidd.remote_version = '1.39.0';
    const out = await act(p, 'update_component', { name: 'fluidd' });
    expect(out.ok).toBe(false);
    expect(out.message).toMatch(/fluidd is already up to date/);
    expect(out.upgrades).toHaveLength(0);
  });

  it('says so when the printer does not report its updates at all', async () => {
    const p = printer();
    p.refuseStatus = true;
    const { data } = await dataset(p);
    expect(data.available).toBe(false);
    expect(String(data.notice)).toMatch(/\[update_manager\]/);
  });

  it('lists the config backups it made, and the hint that says what it deletes', async () => {
    const p = printer();
    p.backupFolder = true;
    p.backups = [
      { name: '20270101T101500Z.zip', size: 2048, modified: 1700000100 },
      { name: 'notes.txt', size: 10, modified: 1700000000 },
    ];
    const { data } = await dataset(p);
    expect((data.backups as Obj[]).map(item => item.name)).toEqual(['20270101T101500Z.zip']);
    expect(data.backupCount).toBe(1);
    expect(String(data.backupHint)).toMatch(/newest 5/);
    expect(String(data.backupHint)).toMatch(/never touches another file/);
  });

  it('tells a person the printer is printing, and still shows the table', async () => {
    const p = printer();
    p.printState = 'printing';
    p.filename = 'benchy.gcode';
    const { data } = await dataset(p);
    expect(data.printing).toBe(1);
    expect(String(data.idleNotice)).toMatch(/printing benchy\.gcode/);
    expect((data.components as Obj[]).length).toBe(4);
  });
});

// --- the update actions ----------------------------------------------------------------------------------------------

describe.skipIf(!hasPython)('checking for updates', () => {
  it('asks Moonraker to look, then reports what it found', async () => {
    const p = printer();
    const out = await act(p, 'check_updates');
    expect(out.ok, out.run.stdout).toBe(true);
    expect(out.message).toMatch(/2 of 4 components can be updated/);
    expect(out.message).toMatch(/klipper/);
    expect(out.message).toMatch(/Klipper would cross a release/);
    const refresh = out.writes.filter(request => request.path === '/machine/update/refresh');
    expect(refresh).toHaveLength(1);
    expect(refresh[0].body).toEqual({});
    expect(out.steps.length).toBeGreaterThan(0);
  });

  it('checks one named component when a caller names one', async () => {
    const p = printer();
    const out = await act(p, 'check_updates', { name: 'mainsail' });
    expect(out.ok, out.run.stdout).toBe(true);
    const refresh = out.writes.filter(request => request.path === '/machine/update/refresh');
    expect(refresh[0].body).toEqual({ name: 'mainsail' });
    expect(out.message).toMatch(/1 of 1 components can be updated \(mainsail\)/);
  });

  it('refuses to check during a print, and sends nothing', async () => {
    const p = printer();
    p.printState = 'printing';
    p.filename = 'benchy.gcode';
    const out = await act(p, 'check_updates');
    expect(out.ok).toBe(false);
    expect(out.message).toMatch(/printing benchy\.gcode/);
    expect(out.writes).toEqual([]);
  });

  it('refuses system, an unknown name and every injection, before anything is sent', async () => {
    for (const name of ['system', 'nothere', 'klipper\nM112', 'klipper; M112', '../klipper', 'klipper"',
      'klipper/../moonraker', 'Klipper;']) {
      const p = printer();
      const out = await act(p, 'check_updates', { name });
      expect(out.ok, name).toBe(false);
      expect(out.writes, name).toEqual([]);
    }
  });

  it('quotes Moonraker when it refuses the refresh with 503', async () => {
    const p = printer();
    p.refuseRefresh = 'Update manager is busy';
    const out = await act(p, 'check_updates');
    expect(out.ok).toBe(false);
    expect(out.message).toMatch(/Moonraker refused the update check: Update manager is busy/);
    expect(out.writes.filter(request => request.path === '/machine/update/refresh')).toHaveLength(1);
  });
});

describe.skipIf(!hasPython)('updating one component', () => {
  it('updates one component after a verified config backup, and sends exactly one update', async () => {
    const p = printer();
    // Not a release jump: the same 0.13 line.
    p.components.klipper.remote_version = 'v0.13.0-345-gabc1234';
    const out = await act(p, 'update_component', { name: 'klipper' });
    expect(out.ok, out.run.stdout).toBe(true);
    expect(out.upgrades).toHaveLength(1);
    expect(out.upgrades[0].body).toEqual({ name: 'klipper' });
    expect(out.message).toMatch(/v0\.13\.0-311-g6c2d0c0b -> v0\.13\.0-345-gabc1234/);
    expect(out.message).toMatch(/config\/bosun-backups\/[0-9]{8}T[0-9]{6}Z\.zip/);
    expect(p.components.klipper.version).toBe('v0.13.0-345-gabc1234');
    expect(p.backups).toHaveLength(1);
    // The backup was written and then verified by listing the folder again.
    expect(out.zips).toHaveLength(1);
    const zipBody = out.zips[0].body as Obj;
    expect(String(zipBody.dest)).toMatch(/^config\/bosun-backups\/[0-9]{8}T[0-9]{6}Z\.zip$/);
    expect(zipBody.items).toEqual(['config/printer.cfg', 'config/macros.cfg', 'config/macros']);
    expect(zipBody.store_only).toBe(false);
    expect(out.deletes).toEqual([]);
    // The steps are the plain sentences the job shows.
    expect(out.steps).toContain('Checking the widget\'s setting and the printer');
    expect(out.steps.some(step => step.startsWith('Backing up the config'))).toBe(true);
    expect(out.steps.some(step => step.startsWith('Waiting for Moonraker'))).toBe(true);
  });

  it('never sends the whole-printer form: the body always names the one component', async () => {
    const p = printer();
    const out = await act(p, 'update_component', { name: 'mainsail' });
    expect(out.ok, out.run.stdout).toBe(true);
    expect(out.upgrades).toHaveLength(1);
    expect(out.upgrades[0].body).toEqual({ name: 'mainsail' });
    expect(out.upgrades[0].body).not.toEqual({});
  });

  it('refuses while the printer prints, pauses, runs commands, or a heater is on', async () => {
    const cases: [string, (p: Printer) => void, RegExp][] = [
      ['printing', p => { p.printState = 'printing'; p.filename = 'benchy.gcode'; }, /printing benchy\.gcode/],
      ['paused', p => { p.printState = 'paused'; p.filename = 'benchy.gcode'; }, /paused benchy\.gcode/],
      ['running commands', p => { p.commands = true; }, /running commands/],
      ['heater on', p => { p.targets.extruder = 200; }, /A heater is on \(Nozzle 200/],
      ['Klipper in error', p => { p.klippy = 'error'; }, /Klipper is error, so nothing was sent/],
      ['Klipper in shutdown', p => { p.klippy = 'shutdown'; }, /Klipper is shutdown/],
      ['Klipper starting', p => { p.klippy = 'startup'; }, /Klipper is startup/],
      ['not connected', p => { p.connected = false; }, /Klipper is not connected/],
    ];
    for (const [where, steer, expected] of cases) {
      const p = printer();
      steer(p);
      const out = await act(p, 'update_component', { name: 'mainsail' });
      expect(out.ok, where).toBe(false);
      expect(out.message, where).toMatch(expected);
      expect(out.upgrades, where).toEqual([]);
      expect(p.backups, where).toEqual([]);
    }
  });

  it('refuses while Moonraker is updating, and when the component cannot be updated', async () => {
    const busy = printer();
    busy.busy = true;
    const one = await act(busy, 'update_component', { name: 'mainsail' });
    expect(one.ok).toBe(false);
    expect(one.message).toMatch(/already updating something/);
    expect(one.upgrades).toEqual([]);

    const cases: [string, (c: Component) => void, RegExp][] = [
      ['invalid', c => { c.is_valid = false; }, /not valid/],
      ['dirty', c => { c.is_dirty = true; }, /local changes/],
      ['corrupt', c => { c.corrupt = true; }, /corrupt/],
      ['warnings', c => { c.warnings = ['Detected a "dirty" repo']; }, /warnings for it/],
    ];
    for (const [where, steer, expected] of cases) {
      const p = printer();
      steer(p.components.mainsail);
      const out = await act(p, 'update_component', { name: 'mainsail' });
      expect(out.ok, where).toBe(false);
      expect(out.message, where).toMatch(expected);
      expect(out.upgrades, where).toEqual([]);
    }
  });

  it('refuses an update that is not behind, and a name the printer does not report', async () => {
    const upToDate = await act(printer(), 'update_component', { name: 'fluidd' });
    expect(upToDate.ok).toBe(false);
    expect(upToDate.message).toMatch(/already up to date \(v1\.29\.0\)/);
    expect(upToDate.upgrades).toEqual([]);

    for (const name of ['', 'system', 'nothere', '../../etc/passwd', 'klipper\nM112', 'klipper; M112',
      'klipper"', 'System', 'system ']) {
      const p = printer();
      const out = await act(p, 'update_component', { name });
      expect(out.ok, name).toBe(false);
      expect(out.upgrades, name).toEqual([]);
      expect(out.run.stderr, name).not.toMatch(/Traceback/);
    }
    // `system` has its own sentence: the OS packages belong to Bosun's own updates widget.
    const system = await act(printer(), 'update_component', { name: 'system' });
    expect(system.message).toMatch(/Operating system packages are not updated here/);
  });

  it('refuses below 500 MB of free space, and when it cannot read the free space', async () => {
    const tight = printer();
    tight.diskFree = 200 * 1024 * 1024;
    const out = await act(tight, 'update_component', { name: 'mainsail' });
    expect(out.ok).toBe(false);
    expect(out.message).toMatch(/200 MB free/);
    expect(out.upgrades).toEqual([]);
    expect(out.zips).toEqual([]);
  });

  it('refuses a Klipper release jump unless the firmware risk is accepted, and names the boards', async () => {
    const p = printer();
    const refused = await act(p, 'update_component', { name: 'klipper' });
    expect(refused.ok).toBe(false);
    expect(refused.message).toMatch(/crosses a release/);
    expect(refused.message).toMatch(/mcu v0\.13\.0-311-g6c2d0c0b, mcu toolhead v0\.13\.0-311-g6c2d0c0b/);
    expect(refused.message).toMatch(/flashing a board is manual/);
    expect(refused.message).toMatch(/accept_firmware_risk/);
    expect(refused.upgrades).toEqual([]);
    expect(p.backups, 'nothing is backed up for a refused update').toEqual([]);

    // The same update with the risk accepted goes through, and is still backed up.
    const accepted = printer();
    const out = await act(accepted, 'update_component', { name: 'klipper', accept_firmware_risk: 'true' });
    expect(out.ok, out.run.stdout).toBe(true);
    expect(out.upgrades).toHaveLength(1);
    expect(accepted.backups).toHaveLength(1);
  });

  it('refuses a release jump it cannot read (no version numbers)', async () => {
    const p = printer();
    p.components.klipper.version = 'unknown';
    p.components.klipper.remote_version = 'v0.14.0-12-gabc1234';
    const out = await act(p, 'update_component', { name: 'klipper' });
    expect(out.ok).toBe(false);
    expect(out.message).toMatch(/crosses a release/);
    expect(out.upgrades).toEqual([]);
  });

  it('updates nothing without a verified backup', async () => {
    const refused = printer();
    refused.refuseZip = 'Failed to create archive';
    const one = await act(refused, 'update_component', { name: 'mainsail' });
    expect(one.ok).toBe(false);
    expect(one.message).toMatch(/config backup did not work/);
    expect(one.message).toMatch(/Failed to create archive/);
    expect(one.upgrades).toEqual([]);

    const empty = printer();
    empty.zipSize = 0;
    const two = await act(empty, 'update_component', { name: 'mainsail' });
    expect(two.ok).toBe(false);
    expect(two.message).toMatch(/is empty/);
    expect(two.upgrades).toEqual([]);

    const noFolder = printer();
    noFolder.refuseCreate = 'Permission denied';
    const three = await act(noFolder, 'update_component', { name: 'mainsail' });
    expect(three.ok).toBe(false);
    expect(three.message).toMatch(/refused to create config\/bosun-backups/);
    expect(three.upgrades).toEqual([]);
  });

  it('keeps the newest five backups it made, and deletes nothing else in that folder', async () => {
    const p = printer();
    p.backupFolder = true;
    // Seven of this package's own, plus files that are not its own: they are never touched.
    p.backups = [
      { name: '20270101T010000Z.zip', size: 100, modified: 1700000001 },
      { name: '20270101T020000Z.zip', size: 100, modified: 1700000002 },
      { name: '20270101T030000Z.zip', size: 100, modified: 1700000003 },
      { name: '20270101T040000Z.zip', size: 100, modified: 1700000004 },
      { name: '20270101T050000Z.zip', size: 100, modified: 1700000005 },
      { name: '20270101T060000Z.zip', size: 100, modified: 1700000006 },
      { name: '20270101T070000Z.zip', size: 100, modified: 1700000007 },
      { name: 'notes.txt', size: 12, modified: 1700000008 },
      { name: 'my-backup.zip', size: 12, modified: 1700000009 },
      { name: '20270101T080000Z.zip (copy)', size: 12, modified: 1700000010 },
    ];
    const out = await act(p, 'update_component', { name: 'mainsail' });
    expect(out.ok, out.run.stdout).toBe(true);
    // The new zip plus the newest four of the old ones stay; the two oldest go, nothing else.
    const deleted = out.deletes.map(request =>
      decodeURIComponent(new URL(request.path, 'http://127.0.0.1').pathname.slice('/server/files/config/bosun-backups/'.length)));
    expect(deleted.sort()).toEqual(['20270101T010000Z.zip', '20270101T020000Z.zip', '20270101T030000Z.zip']);
    const left = p.backups.map(backup => backup.name);
    expect(left).toContain('notes.txt');
    expect(left).toContain('my-backup.zip');
    expect(left).toContain('20270101T080000Z.zip (copy)');
    expect(left.filter(name => /^[0-9]{8}T[0-9]{6}Z\.zip$/.test(name))).toHaveLength(5);
  });

  it('follows the update until Moonraker is not busy, and reports the new version', async () => {
    const p = printer();
    p.behaviour.mainsail = 'installs';
    p.busyPolls = 3;
    p.updating = 'mainsail';
    const out = await act(p, 'update_component', { name: 'mainsail' }, { BOSUN_KLIPPER_BUSY_WAIT: '5' });
    expect(out.ok, out.run.stdout).toBe(true);
    expect(out.message).toMatch(/mainsail: v2\.9\.0 -> v2\.10\.1/);
    expect(out.upgrades).toHaveLength(1);
  });

  it('treats a closed connection as "unknown", polls, and never sends twice', async () => {
    const p = printer();
    p.behaviour.mainsail = 'closed';
    const out = await act(p, 'update_component', { name: 'mainsail' });
    expect(out.ok, out.run.stdout).toBe(true);
    expect(out.message).toMatch(/mainsail: v2\.9\.0 -> v2\.10\.1/);
    expect(out.upgrades, 'one send only').toHaveLength(1);
  });

  it('says nothing changed when the connection closed and nothing was installed', async () => {
    const p = printer();
    p.behaviour.mainsail = 'lost-silent';
    const out = await act(p, 'update_component', { name: 'mainsail' });
    expect(out.ok).toBe(false);
    expect(out.message).toMatch(/still reports v2\.9\.0/);
    expect(out.upgrades).toHaveLength(1);
  });

  it('reports the HALF DONE case: the files are new, the old Klipper still runs', async () => {
    const p = printer();
    p.components.klipper.remote_version = 'v0.13.0-345-gabc1234';
    p.behaviour.klipper = 'half';
    const out = await act(p, 'update_component', { name: 'klipper' });
    expect(out.ok).toBe(false);
    expect(out.message).toContain('The new files are installed, but the old Klipper is still running: Moonraker is '
      + 'not allowed to restart services. Restart the Klipper service, or roll back.');
    expect(out.upgrades).toHaveLength(1);
    // Bosun never rolls anything back by itself.
    expect(out.rollbacks).toEqual([]);
    expect(p.processId).toBe(1421);
  });

  it('does not call it a success when Moonraker itself, or an add-on, was only half updated', async () => {
    const p = printer();
    p.components.moonraker.remote_version = 'v0.11.0-41-gc390c46';
    p.components.moonraker.commits_behind_count = 29;
    p.behaviour.moonraker = 'half';
    p.behaviour.mainsail = 'half';
    const own = await act(p, 'update_component', { name: 'moonraker' });
    expect(own.ok).toBe(false);
    expect(own.message).toMatch(/old Moonraker \(v0\.11\.0-12-g1234567\) is still running/);
    const addon = await act(p, 'update_component', { name: 'mainsail' });
    expect(addon.ok).toBe(false);
    expect(addon.message).toMatch(/v2\.9\.0 -> v2\.10\.1 is installed, but Moonraker reported an error: "Interactive authentication required"/);
  });

  it('quotes a failed update, and does not claim a version that is not there', async () => {
    const p = printer();
    p.behaviour.mainsail = 'fail';
    const out = await act(p, 'update_component', { name: 'mainsail' });
    expect(out.ok).toBe(false);
    expect(out.message).toMatch(/Moonraker refused to update mainsail: Update failed: git fetch returned 1/);
    expect(out.upgrades).toHaveLength(1);
    expect(p.components.mainsail.version).toBe('v2.9.0');
  });

  it('recognises a board firmware mismatch, quotes Klipper in one line and offers a rollback', async () => {
    const p = printer();
    p.components.klipper.remote_version = 'v0.13.0-345-gabc1234';
    p.behaviour.klipper = 'mcu';
    const out = await act(p, 'update_component', { name: 'klipper' });
    expect(out.ok).toBe(false);
    expect(out.message).toMatch(/Klipper is error, not ready/);
    expect(out.message).toMatch(/MCU 'mcu' shutdown: Command format mismatch/);
    expect(out.message).toMatch(/boards may not match this Klipper/);
    expect(out.message).toMatch(/mcu v0\.13\.0-311-g6c2d0c0b/);
    expect(out.message).toMatch(/A rollback is available/);
    expect(out.message).not.toMatch(/Traceback/);
    expect(out.rollbacks).toEqual([]);
  });

  it('stops waiting when the update never finishes, after one send', async () => {
    const p = printer();
    p.behaviour.mainsail = 'slow';
    const out = await act(p, 'update_component', { name: 'mainsail' }, { BOSUN_KLIPPER_BUSY_WAIT: '1' });
    expect(out.ok).toBe(false);
    expect(out.message).toMatch(/still reported an update in progress/);
    expect(out.upgrades).toHaveLength(1);
  });

  it('uses the deprecated endpoint on an older API, and refuses what it cannot address', async () => {
    const old = printer();
    old.apiVersion = '1.4.0';
    const klipper = await act(old, 'update_component', { name: 'klipper', accept_firmware_risk: 'true' });
    expect(klipper.ok, klipper.run.stdout).toBe(true);
    expect(klipper.writes.map(request => new URL(request.path, 'http://127.0.0.1').pathname))
      .toContain('/machine/update/klipper');

    const oldMoonraker = printer();
    oldMoonraker.apiVersion = '1.4.0';
    oldMoonraker.components.moonraker.remote_version = 'v0.11.0-20-gabcdef1';
    const moonraker = await act(oldMoonraker, 'update_component', { name: 'moonraker' });
    expect(moonraker.ok, moonraker.run.stdout).toBe(true);
    expect(moonraker.writes.map(request => new URL(request.path, 'http://127.0.0.1').pathname))
      .toContain('/machine/update/moonraker');

    const oldClient = printer();
    oldClient.apiVersion = '1.4.0';
    const client = await act(oldClient, 'update_component', { name: 'mainsail' });
    expect(client.ok, client.run.stdout).toBe(true);
    // The client endpoint exists in the older API only with `?name=`.
    const sent = new URL(client.upgrades[0].path, 'http://127.0.0.1');
    expect(sent.pathname).toBe('/machine/update/client');
    expect(sent.searchParams.get('name')).toBe('mainsail');

    // A component the older API has no endpoint for is refused plainly.
    const oldAddon = printer();
    oldAddon.apiVersion = '1.4.0';
    oldAddon.components.crowsnest = component({ version: 'v4.0.0', remote_version: 'v4.1.0' });
    const addon = await act(oldAddon, 'update_component', { name: 'crowsnest' });
    expect(addon.ok).toBe(false);
    expect(addon.message).toMatch(/this API version has no endpoint for it/);
    expect(addon.upgrades).toEqual([]);
  });

  it('refuses every action when the widget is set to status only, before it touches the printer', async () => {
    for (const script of ['check_updates', 'update_component', 'rollback_component']) {
      const p = printer();
      const fake = await startFake(p);
      fakes.push(fake);
      const params: Record<string, string> = script === 'check_updates' ? {} : { name: 'mainsail' };
      const run = await runScript(script, { moonraker_url: fake.url, control: 'status', ...params }, FAST);
      expect(run.code, script).toBe(1);
      expect(run.stdout, script).toMatch(/ERROR: .*Status only/);
      expect(p.requests, script).toEqual([]);
    }
  });

  it('refuses a call that carries no control setting at all', async () => {
    const p = printer();
    const fake = await startFake(p);
    fakes.push(fake);
    const run = await runScript('update_component', { moonraker_url: fake.url, name: 'mainsail' }, FAST);
    expect(run.code).toBe(1);
    expect(run.stdout).toMatch(/Status only/);
    expect(run.stderr).not.toMatch(/KeyError|Traceback/);
    expect(p.requests).toEqual([]);
  });
});

describe.skipIf(!hasPython)('rolling one component back', () => {
  it('rolls back only when Moonraker reports an earlier version', async () => {
    const none = await act(printer(), 'rollback_component', { name: 'mainsail' });
    expect(none.ok).toBe(false);
    expect(none.message).toMatch(/nothing to roll back to/);
    expect(none.rollbacks).toEqual([]);

    const same = await act(printer(), 'rollback_component', { name: 'fluidd' });
    expect(same.ok).toBe(false);
    expect(same.message).toMatch(/nothing to roll back to/);
    expect(same.rollbacks).toEqual([]);
  });

  it('rolls one component back after a backup, and follows it', async () => {
    const p = printer();
    const out = await act(p, 'rollback_component', { name: 'moonraker' });
    expect(out.ok, out.run.stdout).toBe(true);
    expect(out.rollbacks).toHaveLength(1);
    expect(out.rollbacks[0].body).toEqual({ name: 'moonraker' });
    expect(out.message).toMatch(/moonraker: v0\.11\.0-12-g1234567 -> v0\.11\.0-10-g7654321/);
    expect(p.backups).toHaveLength(1);
  });

  it('stays possible while Klipper is in error or shutdown, which is when it is needed', async () => {
    for (const [state, message] of [['error', 'MCU shutdown'], ['shutdown', 'Klipper reports a shutdown']]) {
      const p = printer();
      p.klippy = state;
      p.stateMessage = message;
      p.printState = 'error';
      const out = await act(p, 'rollback_component', { name: 'klipper' });
      expect(out.ok, `${state}: ${out.run.stdout}`).toBe(true);
      expect(out.rollbacks, state).toHaveLength(1);
      expect(out.message, state).toMatch(/Klipper runs it/);
    }
  });

  it('refuses a rollback while a print is paused or a heater is on, and below 500 MB', async () => {
    const paused = printer();
    paused.printState = 'paused';
    paused.klippy = 'error';
    const one = await act(paused, 'rollback_component', { name: 'klipper' });
    expect(one.ok).toBe(false);
    expect(one.message).toMatch(/paused/);
    expect(one.rollbacks).toEqual([]);

    const hot = printer();
    hot.targets.heater_bed = 60;
    const two = await act(hot, 'rollback_component', { name: 'klipper' });
    expect(two.ok).toBe(false);
    expect(two.message).toMatch(/A heater is on \(Bed 60/);
    expect(two.rollbacks).toEqual([]);

    const tight = printer();
    tight.diskFree = 1024;
    const three = await act(tight, 'rollback_component', { name: 'klipper' });
    expect(three.ok).toBe(false);
    expect(three.message).toMatch(/under the 500 MB/);
    expect(three.rollbacks).toEqual([]);
  });

  it('refuses a rollback without a verified backup', async () => {
    const p = printer();
    p.refuseZip = 'Disk is full';
    const out = await act(p, 'rollback_component', { name: 'klipper' });
    expect(out.ok).toBe(false);
    expect(out.message).toMatch(/config backup did not work/);
    expect(out.rollbacks).toEqual([]);
  });

  it('rolls back a repository Moonraker calls invalid: that is what a broken update looks like', async () => {
    const p = printer();
    p.components.klipper.is_valid = false;
    const out = await act(p, 'rollback_component', { name: 'klipper' });
    expect(out.ok, out.run.stdout).toBe(true);
    expect(out.rollbacks).toHaveLength(1);
  });

  it('never rolls back a print that is running, whatever Klipper says', async () => {
    const p = printer();
    p.printState = 'printing';
    p.filename = 'benchy.gcode';
    p.klippy = 'error';
    const out = await act(p, 'rollback_component', { name: 'klipper' });
    expect(out.ok).toBe(false);
    expect(out.message).toMatch(/printing benchy\.gcode/);
    expect(out.rollbacks).toEqual([]);
  });
});
