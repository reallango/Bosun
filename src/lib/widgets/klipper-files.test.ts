import { afterEach, describe, expect, it } from 'vitest';
import crypto from 'crypto';
import fs from 'fs';
import http from 'http';
import os from 'os';
import path from 'path';
import { spawn, spawnSync } from 'child_process';
import type { AddressInfo, Socket } from 'net';
import { validateManifest } from './package-manifest';
import { buildScriptInvocation, buildStreamInvocation } from './runtime/script-run';
import { composeScript, includePathsFor } from './runtime/script-compose';

/**
 * The Klipper package's file actions (widget API level 36): `upload_file`, `download_file` and `thumbnail`.
 *
 * Everything here runs the package's real scripts, composed as the host receives them, against a fake Moonraker that
 * parses the multipart upload the way Moonraker does. Nothing is mocked: what the tests read is what the printer's own
 * Moonraker would see.
 */
const pkg = path.join(process.cwd(), 'widgets', 'klipper');
const raw = JSON.parse(fs.readFileSync(path.join(pkg, 'manifest.json'), 'utf8'));
const hasSh = spawnSync('sh', ['-c', 'exit 0']).status === 0;
const hasPython = spawnSync('python3', ['-V']).status === 0;

type Obj = Record<string, unknown>;

/** A script as the host receives it: the package file with its included fragment. */
function composed(id: string): string {
  const script = raw.widgets[0].spec.scripts[id] as { files: Record<string, string>; include: Record<string, string[]> };
  const fragments = includePathsFor(script as never, 'linux').map(p => fs.readFileSync(path.join(pkg, p), 'utf8'));
  return composeScript(fs.readFileSync(path.join(pkg, script.files.linux), 'utf8'), fragments);
}

interface Run { code: number | null; stdout: string; stderr: string; bytes: Buffer }

/**
 * Run a stream action as the host does. An upload's body is the request body, so it arrives on stdin and the script
 * travels on the command line (`buildStreamInvocation`); a download's body is its stdout.
 */
function runStream(id: string, params: Record<string, string>, options: { body?: Buffer; declaredSize?: number; env?: Record<string, string> } = {}): Promise<Run> {
  const jobId = crypto.randomUUID();
  const invocation = id === 'upload_file'
    ? buildStreamInvocation('linux', composed(id), params, { jobId, account: 'shell', declaredSize: options.declaredSize })
    : buildScriptInvocation('linux', composed(id), params, { account: 'shell' });
  return new Promise((resolve, reject) => {
    const child = spawn('sh', ['-c', invocation.command], { env: { ...process.env, ...(options.env ?? {}) } });
    const stdout: Buffer[] = [];
    let stderr = '';
    child.stdout.on('data', (chunk: Buffer) => stdout.push(chunk));
    child.stderr.on('data', (chunk: Buffer) => { stderr += chunk.toString(); });
    child.on('error', reject);
    child.on('close', code => {
      const bytes = Buffer.concat(stdout);
      resolve({ code, stdout: bytes.toString('utf8'), stderr, bytes });
    });
    if (id === 'upload_file') {
      child.stdin.end(options.body ?? Buffer.alloc(0));
    } else {
      child.stdin.end((invocation as { stdin?: string }).stdin ?? '');
    }
  });
}

// ---------------------------------------------------------------------------------------------------------------
// A fake Moonraker: the file endpoints of the printer, with a real multipart parse of the upload.
// ---------------------------------------------------------------------------------------------------------------

interface FakeFile { path: string; size: number; modified: number }
interface World {
  files: FakeFile[];
  content?: Record<string, Buffer>;
  disk: { used: number; free: number; total: number };
  state?: string;
  printing?: string;
  thumbnails?: Obj[];
  /** Answers a test forces, by path. */
  over?: Record<string, { status: number; body?: Obj }>;
  /** Milliseconds before every answer. */
  delayMs?: number;
}

interface Upload { fields: Record<string, string>; name: string; bytes: number; content: Buffer }
interface Req { method: string; path: string }

interface Fake {
  url: string;
  requests: Req[];
  uploads: Upload[];
  aborted: number;
  close: () => Promise<void>;
}

const DISK = { used: 41e9, free: 59e9, total: 100e9 };

function world(over: Partial<World> = {}): World {
  const base: World = {
    files: [{ path: 'benchy.gcode', size: 1048576, modified: 1700000000 }],
    content: { 'benchy.gcode': Buffer.from('G28\nG1 X10 Y10\n', 'utf8') },
    disk: { ...DISK },
    state: 'standby',
  };
  return { ...base, ...over };
}

/** Moonraker's `modified` is a Unix time with microseconds; the package reads the seconds. */
function listItem(file: FakeFile, name?: string): Obj {
  return { path: name ?? file.path, size: file.size, modified: file.modified };
}

/** The directory answer: the files of one folder, named without it, and the disk usage. */
function directoryOf(w: World, folder: string): Obj {
  const inside = w.files.filter(file => {
    const dir = file.path.includes('/') ? file.path.slice(0, file.path.lastIndexOf('/')) : '';
    return dir === folder;
  });
  return {
    dirs: [],
    files: inside.map(file => listItem(file, file.path.split('/').pop())),
    disk_usage: w.disk,
  };
}

/** One multipart body, parsed the way Moonraker's own parser reads it. */
function parseMultipart(body: Buffer, boundary: string): { fields: Record<string, string>; name: string; content: Buffer } {
  const fields: Record<string, string> = {};
  let name = '';
  let content = Buffer.alloc(0);
  const marker = Buffer.from(`--${boundary}`);
  let at = body.indexOf(marker);
  while (at >= 0) {
    const start = at + marker.length;
    if (body.slice(start, start + 2).toString() === '--') break;
    const next = body.indexOf(marker, start);
    if (next < 0) break;
    // One part: its headers, a blank line, then its bytes (the CRLF before the next marker belongs to the boundary).
    const part = body.slice(start + 2, next - 2);
    const split = part.indexOf('\r\n\r\n');
    const head = part.slice(0, split).toString('utf8');
    const value = part.slice(split + 4);
    const disposition = /name="([^"]*)"/.exec(head)?.[1] ?? '';
    const filename = /filename="([^"]*)"/.exec(head)?.[1];
    if (filename !== undefined) {
      name = filename;
      content = value;
    } else {
      fields[disposition] = value.toString('utf8');
    }
    at = next;
  }
  return { fields, name, content };
}

async function startFake(w: World): Promise<Fake> {
  const requests: Req[] = [];
  const uploads: Upload[] = [];
  let aborted = 0;
  const sockets = new Set<Socket>();
  const server = http.createServer((req, res) => {
    const url = new URL(req.url ?? '/', 'http://127.0.0.1');
    requests.push({ method: req.method ?? '', path: req.url ?? '' });
    const forced = w.over?.[url.pathname];
    const answer = (status: number, body: Obj) => {
      try {
        res.writeHead(status, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify(body));
      } catch {
        // The script stopped reading: the answer goes nowhere.
      }
    };
    const send = () => {
      if (forced) return answer(forced.status, forced.body ?? { error: { code: forced.status, message: 'refused' } });
      if (req.method === 'POST' && url.pathname === '/server/files/upload') {
        const chunks: Buffer[] = [];
        let done = false;
        req.on('data', (chunk: Buffer) => chunks.push(chunk));
        req.on('aborted', () => { if (!done) aborted += 1; done = true; });
        req.on('close', () => { if (!done) aborted += 1; done = true; });
        req.on('end', () => {
          if (done) return;
          done = true;
          const boundary = /boundary=(.+)$/.exec(req.headers['content-type'] ?? '')?.[1] ?? '';
          const parsed = parseMultipart(Buffer.concat(chunks), boundary);
          const folder = parsed.fields.path ?? '';
          const stored = folder ? `${folder}/${parsed.name}` : parsed.name;
          uploads.push({ fields: parsed.fields, name: parsed.name, bytes: parsed.content.length, content: parsed.content });
          w.files.push({ path: stored, size: parsed.content.length, modified: 1700000000 });
          answer(200, { result: { item: { path: stored, root: 'gcodes', size: parsed.content.length, modified: 1700000000 }, action: 'create_file' } });
        });
        return;
      }
      if (url.pathname === '/printer/objects/query') {
        return answer(200, { result: { status: { print_stats: { state: w.state ?? 'standby', filename: w.printing ?? '' } }, eventtime: 1 } });
      }
      if (url.pathname === '/server/files/list') return answer(200, { result: w.files.map(file => listItem(file)) });
      if (url.pathname === '/server/files/directory') {
        const folder = (url.searchParams.get('path') ?? '').replace(/^\/?gcodes\/?/, '');
        if (folder.split('/').includes('..')) return answer(400, { error: { code: 400, message: 'Invalid path' } });
        if (folder && !w.files.some(file => file.path.startsWith(`${folder}/`))) {
          return answer(400, { error: { code: 400, message: 'Not found' } });
        }
        return answer(200, { result: directoryOf(w, folder) });
      }
      if (url.pathname === '/server/files/metadata') {
        const filename = url.searchParams.get('filename') ?? '';
        const file = w.files.find(one => one.path === filename);
        if (!file) return answer(404, { error: { code: 404, message: 'Not found' } });
        return answer(200, { result: { filename, size: file.size, ...(w.thumbnails ? { thumbnails: w.thumbnails } : {}) } });
      }
      if (url.pathname.startsWith('/server/files/gcodes/')) {
        // Moonraker decodes the URL itself: a segment is a name, never a path.
        const wanted = decodeURIComponent(url.pathname.slice('/server/files/gcodes/'.length));
        const bytes = w.content?.[wanted];
        if (!bytes) return answer(404, { error: { code: 404, message: 'Not found' } });
        try {
          res.writeHead(200, { 'Content-Type': 'application/octet-stream', 'Content-Length': String(bytes.length) });
          res.end(bytes);
        } catch {
          // The reader went away.
        }
        return;
      }
      return answer(404, { error: { code: 404, message: 'Not found' } });
    };
    if (w.delayMs) setTimeout(send, w.delayMs);
    else send();
  });
  server.on('connection', (socket: Socket) => {
    sockets.add(socket);
    socket.on('close', () => sockets.delete(socket));
  });
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  const port = (server.address() as AddressInfo).port;
  return {
    url: `http://127.0.0.1:${port}`,
    requests,
    uploads,
    get aborted() { return aborted; },
    close: () => new Promise<void>(resolve => {
      for (const socket of sockets) socket.destroy();
      server.close(() => resolve());
    }),
  } as Fake;
}

const fakes: Fake[] = [];
afterEach(async () => {
  while (fakes.length) await fakes.pop()!.close();
});

const upload = (fake: Fake, params: Record<string, string> = {}, body: Buffer = Buffer.alloc(0)) => runStream('upload_file', {
  moonraker_url: fake.url, control: 'control', ...params,
}, { body });

describe.skipIf(!hasSh || !hasPython)('the Klipper upload action', () => {
  it('streams the body into Moonraker\'s own upload, with the size it announced', async () => {
    const fake = await startFake(world());
    fakes.push(fake);
    const body = Buffer.from('G28\nG1 X10 Y10\nM104 S200\n', 'utf8');
    const run = await upload(fake, { name: 'cube.gcode', expected_bytes: String(body.length) }, body);
    expect(run.code, run.stderr).toBe(0);
    expect(JSON.parse(run.stdout)).toMatchObject({ ok: true, name: 'cube.gcode', size: body.length });
    expect(fake.uploads).toHaveLength(1);
    const sent = fake.uploads[0];
    // Moonraker's own fields: the gcodes root, no printing, and the file under its name.
    expect(sent.fields).toEqual({ root: 'gcodes', print: 'false' });
    expect(sent.name).toBe('cube.gcode');
    expect(sent.content.equals(body)).toBe(true);
    // The existence and disk checks come from one directory read, the state from one query: nothing per byte.
    expect(fake.requests.map(request => request.path.split('?')[0])).toEqual([
      '/server/files/directory', '/printer/objects/query', '/server/files/upload',
    ]);
  });

  it('puts the file in a folder the printer already has, and refuses one it does not', async () => {
    const fake = await startFake(world({ files: [
      { path: 'benchy.gcode', size: 10, modified: 1700000000 },
      { path: 'parts/bracket.gcode', size: 20, modified: 1700000000 },
    ] }));
    fakes.push(fake);
    const body = Buffer.from('G28\n', 'utf8');
    const ok = await upload(fake, { name: 'new.gcode', folder: 'parts', expected_bytes: String(body.length) }, body);
    expect(ok.code, ok.stderr).toBe(0);
    expect(fake.uploads[0].fields).toEqual({ root: 'gcodes', path: 'parts', print: 'false' });
    const missing = await upload(fake, { name: 'new.gcode', folder: 'nowhere', expected_bytes: String(body.length) }, body);
    expect(missing.code).not.toBe(0);
    expect(JSON.parse(missing.stdout).error).toMatch(/That folder is not on the printer/);
  });

  it('asks about a name that is already there instead of replacing it, and replaces it when told to', async () => {
    const fake = await startFake(world());
    fakes.push(fake);
    const body = Buffer.from('G28\n', 'utf8');
    const conflict = await upload(fake, { name: 'benchy.gcode', expected_bytes: String(body.length) }, body);
    // 17 is the action's `stream.conflictExitCode`: the route answers 409 CONFLICT, not a failure.
    expect(conflict.code).toBe(17);
    expect(JSON.parse(conflict.stdout).error).toMatch(/A file named benchy\.gcode is already on the printer\. Replace it\?/);
    expect(fake.uploads).toHaveLength(0);
    const replaced = await upload(fake, { name: 'benchy.gcode', overwrite: 'true', expected_bytes: String(body.length) }, body);
    expect(replaced.code, replaced.stderr).toBe(0);
    expect(fake.uploads).toHaveLength(1);
  });

  it('refuses to replace the file that is printing or paused', async () => {
    for (const state of ['printing', 'paused']) {
      const fake = await startFake(world({ state, printing: 'benchy.gcode' }));
      fakes.push(fake);
      const run = await upload(fake, { name: 'benchy.gcode', overwrite: 'true', expected_bytes: '4' });
      expect(run.code, state).not.toBe(0);
      expect(JSON.parse(run.stdout).error).toMatch(/The printer is printing benchy\.gcode, so that file cannot be replaced/);
      expect(fake.uploads).toHaveLength(0);
    }
  });

  it('refuses an upload the printer has no room for, and says how much there is', async () => {
    const fake = await startFake(world({ disk: { used: 99e9, free: 600e6, total: 100e9 } }));
    fakes.push(fake);
    const run = await upload(fake, { name: 'big.gcode', expected_bytes: String(200 * 1024 * 1024) });
    expect(run.code).not.toBe(0);
    const error = JSON.parse(run.stdout).error as string;
    // 200 MB plus the 500 MB margin does not fit in 600 MB.
    expect(error).toMatch(/572\.2 MB free/);
    expect(error).toMatch(/plus 500 MB/);
    expect(fake.uploads).toHaveLength(0);
  });

  it('refuses every name this package would not act on, before it sends anything', async () => {
    const fake = await startFake(world());
    fakes.push(fake);
    const bad: [Record<string, string>, RegExp][] = [
      [{ name: 'parts/cube.gcode' }, /cannot be used/],
      [{ name: '..gcode' }, /cannot be used/],
      [{ name: '.hidden.gcode' }, /cannot be used/],
      [{ name: 'cube.txt' }, /Only G-code files/],
      [{ name: 'cube.gcode', folder: '../etc' }, /folder cannot be used/],
      [{ name: 'cube.gcode', folder: '.thumbs' }, /folder cannot be used/],
      [{ name: '' }, /Name the file/],
      [{ name: 'cube.gcode', expected_bytes: '' }, /no declared size/],
      [{ name: 'cube.gcode', expected_bytes: '0' }, /empty/],
      [{ name: 'cube.gcode', expected_bytes: String(3 * 1024 * 1024 * 1024) }, /larger than the 2 GB/],
    ];
    for (const [params, pattern] of bad) {
      const run = await upload(fake, params);
      expect(run.code, JSON.stringify(params)).not.toBe(0);
      expect(JSON.parse(run.stdout).error, JSON.stringify(params)).toMatch(pattern);
    }
    expect(fake.requests.filter(request => request.method === 'POST')).toHaveLength(0);
  });

  it('does nothing at all while the widget is set to status only', async () => {
    const fake = await startFake(world());
    fakes.push(fake);
    const run = await runStream('upload_file', { moonraker_url: fake.url, control: 'status', name: 'cube.gcode', expected_bytes: '4' }, { body: Buffer.from('G28\n') });
    expect(run.code).not.toBe(0);
    expect(JSON.parse(run.stdout).error).toMatch(/Status only/);
    expect(fake.requests).toHaveLength(0);
  });

  it('aborts a body that is shorter than announced, so Moonraker keeps no partial file', async () => {
    const fake = await startFake(world());
    fakes.push(fake);
    const run = await upload(fake, { name: 'short.gcode', expected_bytes: '4096' });
    expect(run.code).not.toBe(0);
    expect(JSON.parse(run.stdout).error).toMatch(/stopped after 0 of 4096 bytes/);
    expect(fake.uploads).toHaveLength(0);
    expect(fake.aborted).toBe(1);
  });

  it('aborts a body that is longer than announced', async () => {
    const fake = await startFake(world());
    fakes.push(fake);
    const body = Buffer.from('G28\nG1 X1\n', 'utf8');
    const run = await upload(fake, { name: 'long.gcode', expected_bytes: '4' }, body);
    expect(run.code).not.toBe(0);
    expect(JSON.parse(run.stdout).error).toMatch(/more than the 4 bytes it announced/);
    expect(fake.uploads).toHaveLength(0);
  }, 20000);

  it('moves a large file in blocks: memory stays small and every byte arrives', async () => {
    const fake = await startFake(world({ disk: { used: 1e9, free: 900e9, total: 1000e9 } }));
    fakes.push(fake);
    // 64 MB of G-code, written once: a body that was held in memory would show in the child's peak RSS.
    const size = 64 * 1024 * 1024;
    const file = path.join(os.tmpdir(), `bosun-upload-${process.pid}.gcode`);
    const fd = fs.openSync(file, 'w');
    const block = Buffer.alloc(1024 * 1024, 'G');
    for (let i = 0; i < size / block.length; i += 1) fs.writeSync(fd, block);
    fs.closeSync(fd);
    const measure = path.join(os.tmpdir(), `bosun-rss-${process.pid}.py`);
    fs.writeFileSync(measure, [
      'import resource, subprocess, sys',
      'with open(sys.argv[2], "rb") as f:',
      '    done = subprocess.run(["sh", "-c", sys.argv[1]], stdin=f)',
      'print(resource.getrusage(resource.RUSAGE_CHILDREN).ru_maxrss)',
      'sys.exit(done.returncode)',
    ].join('\n'));
    const jobId = crypto.randomUUID();
    const invocation = buildStreamInvocation('linux', composed('upload_file'), {
      moonraker_url: fake.url, control: 'control', name: 'huge.gcode', expected_bytes: String(size),
    }, { jobId, account: 'shell', declaredSize: size });
    const run = await new Promise<{ code: number | null; stdout: string; stderr: string }>(resolve => {
      const child = spawn('python3', [measure, invocation.command, file], { env: process.env });
      let stdout = '';
      let stderr = '';
      child.stdout.on('data', (chunk: Buffer) => { stdout += chunk.toString(); });
      child.stderr.on('data', (chunk: Buffer) => { stderr += chunk.toString(); });
      child.on('close', code => resolve({ code, stdout, stderr }));
    });
    fs.rmSync(file, { force: true });
    fs.rmSync(measure, { force: true });
    expect(run.code, run.stderr).toBe(0);
    const peakKb = Number(run.stdout.trim().split('\n').pop());
    expect(fake.uploads).toHaveLength(1);
    expect(fake.uploads[0].bytes).toBe(size);
    // The whole 64 MB body is never in memory at once: the peak stays far below it.
    expect(peakKb).toBeLessThan(48 * 1024);
  }, 180000);

  it('says what happened when Moonraker is not reachable, and when it refuses', async () => {
    const fake = await startFake(world({ over: { '/server/files/directory': { status: 500 } } }));
    fakes.push(fake);
    const refused = await upload(fake, { name: 'cube.gcode', expected_bytes: '4' }, Buffer.from('G28\n'));
    expect(refused.code).not.toBe(0);
    expect(JSON.parse(refused.stdout).error).toMatch(/Moonraker refused/);
    const gone = await runStream('upload_file', { moonraker_url: 'http://127.0.0.1:9', control: 'control', name: 'cube.gcode', expected_bytes: '4' }, { body: Buffer.from('G28\n') });
    expect(gone.code).not.toBe(0);
    expect(JSON.parse(gone.stdout).error).toMatch(/Moonraker is not reachable/);
  });

  it('refuses to upload when it cannot read the printer\'s state', async () => {
    const fake = await startFake(world({ over: { '/printer/objects/query': { status: 503 } } }));
    fakes.push(fake);
    const run = await upload(fake, { name: 'cube.gcode', expected_bytes: '4' }, Buffer.from('G28\n'));
    expect(run.code).not.toBe(0);
    expect(JSON.parse(run.stdout).error).toMatch(/cannot read the state of the printer/);
    expect(fake.uploads).toHaveLength(0);
  });
});

describe.skipIf(!hasSh || !hasPython)('the Klipper download action', () => {
  it('streams a file the printer lists, with a header line naming it', async () => {
    const fake = await startFake(world({ files: [{ path: 'benchy.gcode', size: 15, modified: 1700000000 }] }));
    fakes.push(fake);
    const run = await runStream('download_file', { moonraker_url: fake.url, file: 'benchy.gcode' });
    expect(run.code, run.stderr).toBe(0);
    const header = JSON.parse(run.stdout.split('\n')[0]);
    expect(header).toMatchObject({ name: 'benchy.gcode', size: 15 });
    expect(run.bytes.subarray(run.bytes.indexOf('\n') + 1).toString('utf8')).toBe('G28\nG1 X10 Y10\n');
  });

  it('does not call a file whole when the printer sent less than it lists', async () => {
    const fake = await startFake(world());
    fakes.push(fake);
    const run = await runStream('download_file', { moonraker_url: fake.url, file: 'benchy.gcode' });
    expect(run.code).toBe(1);
  });

  it('URL-encodes every segment, so a name is never a path', async () => {
    const fake = await startFake(world({
      files: [{ path: 'parts/a b+c.gcode', size: 4, modified: 1700000000 }],
      content: { 'parts/a b+c.gcode': Buffer.from('G28\n') },
    }));
    fakes.push(fake);
    const run = await runStream('download_file', { moonraker_url: fake.url, file: 'parts/a b+c.gcode' });
    expect(run.code, run.stderr).toBe(0);
    expect(fake.requests.map(request => request.path)).toContain('/server/files/gcodes/parts/a%20b%2Bc.gcode');
  });

  it('serves no file the printer does not list, and no path that leaves gcodes', async () => {
    const fake = await startFake(world());
    fakes.push(fake);
    const missing = await runStream('download_file', { moonraker_url: fake.url, file: 'secret.gcode' });
    expect(missing.code).not.toBe(0);
    expect(JSON.parse(missing.stdout).error).toMatch(/not on the printer/);
    for (const file of ['../config/printer.cfg', 'gcodes/../x.gcode', '/etc/passwd', '.thumbs/x.png', 'a//b.gcode']) {
      const run = await runStream('download_file', { moonraker_url: fake.url, file });
      expect(run.code, file).not.toBe(0);
      expect(JSON.parse(run.stdout).error, file).toMatch(/not on the printer/);
    }
    // Nothing but the list was asked for: no request per hostile name.
    expect(fake.requests.filter(request => request.path.includes('/server/files/gcodes/'))).toHaveLength(0);
  });
});

describe.skipIf(!hasSh || !hasPython)('the Klipper thumbnail action', () => {
  const thumbs = [
    { width: 32, height: 32, size: 900, relative_path: '.thumbs/cube-32x32.png' },
    { width: 64, height: 64, size: 1500, relative_path: '.thumbs/cube-64x64.png' },
    { width: 300, height: 300, size: 4000, relative_path: '.thumbs/cube-300x300.png' },
  ];
  const png = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.alloc(64, 1)]);
  const jpeg = Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe0]), Buffer.alloc(64, 2)]);

  it('takes the slicer picture closest to 64 px or larger, from the folder of the file', async () => {
    const fake = await startFake(world({
      files: [{ path: 'parts/cube.gcode', size: 10, modified: 1700000000 }],
      content: { 'parts/.thumbs/cube-64x64.png': png, 'parts/.thumbs/cube-300x300.png': png },
      thumbnails: thumbs,
    }));
    fakes.push(fake);
    const run = await runStream('thumbnail', { moonraker_url: fake.url, file: 'parts/cube.gcode' });
    expect(run.code, run.stderr).toBe(0);
    const header = JSON.parse(run.stdout.split('\n')[0]);
    expect(header).toMatchObject({ name: 'cube-64x64.png', type: 'image/png', size: png.length });
    expect(fake.requests.map(request => request.path)).toContain('/server/files/gcodes/parts/.thumbs/cube-64x64.png');
    expect(run.bytes.subarray(run.bytes.indexOf('\n') + 1).equals(png)).toBe(true);
  });

  it('takes the largest picture when none is 64 px, and passes a JPEG through as one', async () => {
    const fake = await startFake(world({
      files: [{ path: 'cube.gcode', size: 10, modified: 1700000000 }],
      content: { '.thumbs/cube-32x32.jpg': jpeg },
      thumbnails: [{ width: 32, height: 32, relative_path: '.thumbs/cube-32x32.jpg' }],
    }));
    fakes.push(fake);
    const run = await runStream('thumbnail', { moonraker_url: fake.url, file: 'cube.gcode' });
    expect(run.code, run.stderr).toBe(0);
    expect(JSON.parse(run.stdout.split('\n')[0])).toMatchObject({ type: 'image/jpeg' });
  });

  it('refuses a picture path that would leave gcodes', async () => {
    for (const relative of ['../../../etc/passwd', '/etc/passwd', '..\\..\\windows\\win.ini', '.thumbs/../../x.png']) {
      const fake = await startFake(world({
        files: [{ path: 'cube.gcode', size: 10, modified: 1700000000 }],
        thumbnails: [{ width: 64, height: 64, relative_path: relative }],
      }));
      fakes.push(fake);
      const run = await runStream('thumbnail', { moonraker_url: fake.url, file: 'cube.gcode' });
      expect(run.code, relative).not.toBe(0);
      expect(JSON.parse(run.stdout).error, relative).toMatch(/no slicer picture|not a picture/);
      expect(fake.requests.filter(request => request.path.includes('/etc/'))).toHaveLength(0);
    }
  });

  it('refuses an answer that is not a picture, and a file with no picture', async () => {
    const fake = await startFake(world({
      files: [{ path: 'cube.gcode', size: 10, modified: 1700000000 }],
      content: { '.thumbs/cube.png': Buffer.from('<html>not a picture</html>') },
      thumbnails: [{ width: 64, height: 64, relative_path: '.thumbs/cube.png' }],
    }));
    fakes.push(fake);
    const text = await runStream('thumbnail', { moonraker_url: fake.url, file: 'cube.gcode' });
    expect(text.code).not.toBe(0);
    expect(JSON.parse(text.stdout).error).toMatch(/not a picture Bosun can show/);
    const none = await startFake(world({ files: [{ path: 'plain.gcode', size: 10, modified: 1700000000 }] }));
    fakes.push(none);
    const run = await runStream('thumbnail', { moonraker_url: none.url, file: 'plain.gcode' });
    expect(run.code).not.toBe(0);
    expect(JSON.parse(run.stdout).error).toMatch(/no slicer picture/);
  });
});

describe('the Klipper file actions in the package', () => {
  const manifest = validateManifest(raw);
  const widget = raw.widgets[0];
  const spec = widget.spec as {
    datasets: Record<string, { args?: Obj; lockedArgs?: string[] }>;
    actions: { id: string; kind?: string; permission?: string; stream?: Obj; params?: Obj; when?: unknown }[];
  };
  const action = (id: string) => spec.actions.find(one => one.id === id)!;

  it('is a valid package', () => {
    expect(manifest.ok, manifest.ok ? '' : manifest.error).toBe(true);
  });

  it('locks the printer\'s address in every dataset, so a reader cannot point the widget at another host', () => {
    for (const [id, dataset] of Object.entries(spec.datasets)) {
      expect(dataset.args, id).toEqual({ moonraker_url: 'config.moonraker_url' });
      expect(dataset.lockedArgs, id).toEqual(['moonraker_url']);
    }
  });

  it('takes every stream argument from the widget\'s own settings, never from the caller', () => {
    for (const id of ['upload_file', 'download_file', 'thumbnail']) {
      const stream = action(id).stream as { args?: Record<string, string>; script: string };
      expect(stream.script, id).toBe(id);
      for (const [name, value] of Object.entries(stream.args ?? {})) {
        expect(value, `${id}.${name}`).toMatch(/^config\./);
      }
      expect(stream.args, id).toHaveProperty('moonraker_url', 'config.moonraker_url');
      // Nothing the caller sends can name the printer: it is not a parameter of the action.
      expect(Object.keys((action(id).params ?? {}) as Obj), id).not.toContain('moonraker_url');
    }
  });

  it('refuses a name the host would not even send: no folder, no control character, no backslash', () => {
    const params = (action('upload_file').params ?? {}) as Record<string, { pattern: string }>;
    const pattern = new RegExp(params.name.pattern);
    for (const good of ['cube.gcode', 'a b.gcode', 'benchy#1.gcode', 'ünïcode.gcode']) expect(pattern.test(good), good).toBe(true);
    for (const bad of ['parts/cube.gcode', 'parts\\cube.gcode', 'cube.gcode\u0000', 'cube.gcode\u001f', '']) {
      expect(pattern.test(bad), JSON.stringify(bad)).toBe(false);
    }
    // A leading dot is refused by the script, which is where the extension is checked too.
    expect(pattern.test('.hidden.gcode')).toBe(true);
  });

  it('asks for the permission of what each action does, and only uploads with control allowed', () => {
    expect(action('upload_file')).toMatchObject({ kind: 'upload', permission: 'klipper.files' });
    expect(action('download_file')).toMatchObject({ kind: 'download', permission: 'klipper.view' });
    expect(action('thumbnail')).toMatchObject({ kind: 'download', permission: 'klipper.view' });
    expect(action('upload_file').when).toEqual({ field: 'config.control', equals: 'control' });
    // An existing name is a conflict, not a failure: the route answers 409 and the upload block asks about it.
    expect((action('upload_file').stream as Obj).conflictExitCode).toBe(17);
    expect((action('thumbnail').stream as Obj)).toMatchObject({ type: 'image/png', disposition: 'inline', maxBytes: 2097152 });
  });
});
