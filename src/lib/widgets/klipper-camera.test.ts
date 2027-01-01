import { afterEach, describe, expect, it } from 'vitest';
import crypto from 'crypto';
import fs from 'fs';
import http from 'http';
import path from 'path';
import { spawn, spawnSync } from 'child_process';
import type { AddressInfo, Socket } from 'net';
import { validateManifest } from './package-manifest';
import { buildWidgetTools, type WidgetToolSource } from '@/lib/mcp/tools';
import { buildStreamInvocation } from './runtime/script-run';
import { composeScript, includePathsFor } from './runtime/script-compose';

/**
 * The camera of the Klipper widget (widget API level 36).
 *
 * `camera_frames` runs for real: the package's script, composed as the host receives it, against a fake Moonraker and a
 * fake webcam. The webcam answers the way the printers in a home do — a snapshot, an MJPEG stream with padding after the
 * picture's end marker, a slow answer, a 404, text instead of a picture, a redirect to another host.
 */
const pkg = path.join(process.cwd(), 'widgets', 'klipper');
const raw = JSON.parse(fs.readFileSync(path.join(pkg, 'manifest.json'), 'utf8'));
const spec = raw.widgets[0].spec;
const hasSh = spawnSync('sh', ['-c', 'exit 0']).status === 0;
const hasPython = spawnSync('python3', ['-V']).status === 0;

type Obj = Record<string, unknown>;

/** The Python of a package library: the body of every heredoc it defines. */
function heredocs(file: string): string[] {
  const text = fs.readFileSync(path.join(pkg, file), 'utf8');
  const out: string[] = [];
  const pattern = /<<'(BOSUN_[A-Z_]+)'\n([\s\S]*?)\n\1\n/g;
  let match: RegExpExecArray | null;
  while ((match = pattern.exec(text)) !== null) out.push(match[2]);
  return out;
}

function composed(id: string): string {
  const script = spec.scripts[id] as { files: Record<string, string>; include: Record<string, string[]> };
  const fragments = includePathsFor(script as never, 'linux').map(p => fs.readFileSync(path.join(pkg, p), 'utf8'));
  return composeScript(fs.readFileSync(path.join(pkg, script.files.linux), 'utf8'), fragments);
}

// ---------------------------------------------------------------------------------------------------------------
// A fake webcam: a snapshot, or an MJPEG stream, in the shapes a printer's own web server answers.
// ---------------------------------------------------------------------------------------------------------------

const JPEG = Buffer.concat([
  Buffer.from([0xff, 0xd8, 0xff, 0xe0]),
  Buffer.from('a small picture, padded to the size of a real one: '.repeat(8), 'utf8'),
  Buffer.from([0xff, 0xd9]),
]);

type WebcamKind = 'snapshot' | 'stream' | 'slow' | 'missing' | 'text' | 'redirect' | 'huge';

interface Webcam { url: string; requests: string[]; close: () => Promise<void> }

async function startWebcam(kind: WebcamKind, redirectTo = 'http://192.0.2.1/snapshot'): Promise<Webcam> {
  const requests: string[] = [];
  const sockets = new Set<Socket>();
  const server = http.createServer((req, res) => {
    requests.push(req.url ?? '');
    const pathname = new URL(req.url ?? '/', 'http://127.0.0.1').pathname;
    const send = () => {
      if (kind === 'missing') {
        res.writeHead(404, { 'Content-Type': 'text/plain' });
        res.end('no such webcam');
        return;
      }
      if (kind === 'text') {
        res.writeHead(200, { 'Content-Type': 'text/html' });
        res.end('<html>Please log in to see the webcam</html>');
        return;
      }
      if (kind === 'redirect') {
        res.writeHead(302, { Location: redirectTo });
        res.end();
        return;
      }
      if (kind === 'huge') {
        res.writeHead(200, { 'Content-Type': 'image/jpeg' });
        res.end(Buffer.concat([Buffer.from([0xff, 0xd8, 0xff]), Buffer.alloc(4 * 1024 * 1024, 1)]));
        return;
      }
      if (kind === 'stream' || pathname.endsWith('stream')) {
        res.writeHead(200, { 'Content-Type': 'multipart/x-mixed-replace; boundary=boundarydonotcross' });
        // A part as a streamer sends it: the boundary, headers, the picture, and padding after its end marker.
        res.write('--boundarydonotcross\r\nContent-Type: image/jpeg\r\nContent-Length: 999\r\n\r\n');
        res.write(JPEG);
        res.write(Buffer.alloc(64, 0x20));
        res.write('\r\n--boundarydonotcross\r\n');
        // The stream never ends on its own, like a real one: the reader must close it after one part.
        return;
      }
      res.writeHead(200, { 'Content-Type': 'image/jpeg', 'Content-Length': String(JPEG.length) });
      res.end(JPEG);
    };
    if (kind === 'slow') setTimeout(send, 15000);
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
    close: () => new Promise<void>(resolve => {
      for (const socket of sockets) socket.destroy();
      server.close(() => resolve());
    }),
  };
}

// ---------------------------------------------------------------------------------------------------------------
// A fake Moonraker: only `/server/webcams/list` is needed by the camera script.
// ---------------------------------------------------------------------------------------------------------------

interface Moon { url: string; requests: string[]; close: () => Promise<void> }

async function startMoon(webcams: Obj[] | 'error'): Promise<Moon> {
  const requests: string[] = [];
  const sockets = new Set<Socket>();
  const server = http.createServer((req, res) => {
    requests.push(req.url ?? '');
    const url = new URL(req.url ?? '/', 'http://127.0.0.1');
    if (url.pathname === '/server/webcams/list') {
      if (webcams === 'error') {
        res.writeHead(500, { 'Content-Type': 'application/json' });
        res.end('{"error":{"code":500,"message":"refused"}}');
        return;
      }
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ result: { webcams } }));
      return;
    }
    res.writeHead(404, { 'Content-Type': 'application/json' });
    res.end('{"error":{"code":404,"message":"Not found"}}');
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
    close: () => new Promise<void>(resolve => {
      for (const socket of sockets) socket.destroy();
      server.close(() => resolve());
    }),
  };
}

/** One webcam as Moonraker reports it, with the addresses the test's own webcam answers on. */
function webcam(over: Obj = {}): Obj {
  return {
    name: 'webcam', location: 'printer', service: 'mjpegstreamer', enabled: true,
    stream_url: '', snapshot_url: '', flip_horizontal: false, flip_vertical: false, rotation: 0, uid: 'cam-1',
    ...over,
  };
}

const closers: (() => Promise<void>)[] = [];
afterEach(async () => {
  while (closers.length) await closers.pop()!();
});

interface Frames { code: number | null; frames: Buffer[]; stderr: string; stdout: string }

/** The frame protocol: `BOSUN-FRAME <length> image/jpeg\n` then exactly that many bytes. */
function parseFrames(bytes: Buffer): { frames: Buffer[]; rest: Buffer } {
  const frames: Buffer[] = [];
  let at = 0;
  while (at < bytes.length) {
    const line = bytes.indexOf('\n', at);
    if (line < 0) break;
    const header = bytes.slice(at, line).toString('utf8');
    const match = /^BOSUN-FRAME (\d+) image\/jpeg$/.exec(header);
    if (!match) throw new Error(`bad frame header: ${JSON.stringify(header)}`);
    const length = Number(match[1]);
    frames.push(bytes.slice(line + 1, line + 1 + length));
    at = line + 1 + length;
  }
  return { frames, rest: bytes.slice(at) };
}

interface RunOptions {
  params?: Record<string, string>;
  /** Called with the child once it started, for a test that stops it. */
  onStart?: (child: ReturnType<typeof spawn>) => void;
  timeoutMs?: number;
}

function runFrames(moon: string, options: RunOptions = {}): Promise<Frames> {
  const jobId = crypto.randomUUID();
  const invocation = buildStreamInvocation('linux', composed('camera_frames'), {
    moonraker_url: moon, ...(options.params ?? {}),
  }, { jobId, account: 'shell', stopWhenInputEnds: true });
  return new Promise((resolve, reject) => {
    const child = spawn('sh', ['-c', invocation.command], { env: process.env });
    const out: Buffer[] = [];
    let stderr = '';
    child.stdout.on('data', (chunk: Buffer) => out.push(chunk));
    child.stderr.on('data', (chunk: Buffer) => { stderr += chunk.toString(); });
    child.on('error', reject);
    const timer = setTimeout(() => { child.kill('SIGKILL'); }, options.timeoutMs ?? 30000);
    child.on('close', code => {
      clearTimeout(timer);
      const bytes = Buffer.concat(out);
      resolve({ code, frames: parseFrames(bytes).frames, stderr, stdout: bytes.toString('utf8') });
    });
    options.onStart?.(child);
  });
}

const withCam = async (kind: WebcamKind, over: Obj = {}) => {
  const cam = await startWebcam(kind);
  closers.push(cam.close);
  const moon = await startMoon([webcam({
    snapshot_url: `${cam.url}/snapshot`, stream_url: `${cam.url}/stream`, ...over,
  })]);
  closers.push(moon.close);
  return { cam, moon };
};

describe.skipIf(!hasSh || !hasPython)('the Klipper camera script', () => {
  it('writes one frame per picture, in the frame protocol, with nothing after the picture', async () => {
    const { cam, moon } = await withCam('snapshot');
    const run = await runFrames(moon.url, { params: { interval_ms: '0', count: '2' } });
    expect(run.code, run.stderr).toBe(0);
    expect(run.frames).toHaveLength(2);
    // Exactly the JPEG: no padding, no boundary line.
    for (const frame of run.frames) expect(frame.equals(JPEG)).toBe(true);
    expect(cam.requests).toHaveLength(2);
    // One request to Moonraker for the webcam list, and nothing else: the picture is not asked of Moonraker.
    expect(moon.requests).toEqual(['/server/webcams/list']);
    // The header is the documented one, and the bytes follow it with nothing in between.
    expect(run.stdout.startsWith(`BOSUN-FRAME ${JPEG.length} image/jpeg\n`)).toBe(true);
  }, 40000);

  it('takes single frames from an MJPEG stream when the webcam has no snapshot address', async () => {
    const cam = await startWebcam('stream');
    closers.push(cam.close);
    const moon = await startMoon([webcam({ stream_url: `${cam.url}/stream` })]);
    closers.push(moon.close);
    const run = await runFrames(moon.url, { params: { interval_ms: '0', count: '1' } });
    expect(run.code, run.stderr).toBe(0);
    expect(run.frames).toHaveLength(1);
    // The padding after the end marker is dropped, and the stream is closed after one part.
    expect(run.frames[0].equals(JPEG)).toBe(true);
    expect(cam.requests).toHaveLength(1);
  }, 40000);

  it('uses the first enabled webcam, the one it is told to use, and refuses a disabled one', async () => {
    const cam = await startWebcam('snapshot');
    closers.push(cam.close);
    const moon = await startMoon([
      webcam({ name: 'off', enabled: false, snapshot_url: `${cam.url}/snapshot` }),
      webcam({ name: 'side', snapshot_url: `${cam.url}/snapshot` }),
    ]);
    closers.push(moon.close);
    const first = await runFrames(moon.url, { params: { interval_ms: '0', count: '1' } });
    expect(first.code, first.stderr).toBe(0);
    const named = await runFrames(moon.url, { params: { interval_ms: '0', count: '1', camera_name: 'side' } });
    expect(named.code, named.stderr).toBe(0);
    const off = await runFrames(moon.url, { params: { interval_ms: '0', count: '1', camera_name: 'off' } });
    expect(off.code).not.toBe(0);
    expect(off.stderr.trim()).toBe('The webcam "off" is turned off in Moonraker.');
    expect(off.frames).toHaveLength(0);
  }, 60000);

  it('says in one plain sentence when the printer has no webcam, or Moonraker does not answer', async () => {
    const none = await startMoon([]);
    closers.push(none.close);
    const noCam = await runFrames(none.url, { params: { interval_ms: '0', count: '1' } });
    expect(noCam.code).not.toBe(0);
    expect(noCam.stderr.trim()).toBe('The printer has no webcam configured in Moonraker.');
    const broken = await startMoon('error');
    closers.push(broken.close);
    const refused = await runFrames(broken.url, { params: { interval_ms: '0', count: '1' } });
    expect(refused.code).not.toBe(0);
    expect(refused.stderr.trim()).toBe('The camera at 127.0.0.1 did not answer.');
    // Nothing of the address, of a header or of an answer is ever written to stderr.
    expect(refused.stderr).not.toMatch(/http|500|refused/);
  }, 40000);

  it('skips a picture that fails, and gives up on the first one with a sentence naming the camera', async () => {
    const cam = await startWebcam('missing');
    closers.push(cam.close);
    const moon = await startMoon([webcam({ snapshot_url: `${cam.url}/snapshot` })]);
    closers.push(moon.close);
    const run = await runFrames(moon.url, { params: { interval_ms: '0', count: '1' } }, );
    expect(run.code).not.toBe(0);
    expect(run.stderr.trim()).toMatch(/^The camera at 127\.0\.0\.1:\d+ did not answer\.$/);
    expect(run.frames).toHaveLength(0);
    // Three pictures were tried before it gave up, not one.
    expect(cam.requests.length).toBeGreaterThanOrEqual(3);
  }, 60000);

  it('refuses text that is not a picture, and a redirect to another host', async () => {
    const text = await withCam('text');
    const notAPicture = await runFrames(text.moon.url, { params: { interval_ms: '0', count: '1' } });
    expect(notAPicture.code).not.toBe(0);
    expect(notAPicture.frames).toHaveLength(0);
    const redirect = await withCam('redirect');
    const elsewhere = await runFrames(redirect.moon.url, { params: { interval_ms: '0', count: '1' } });
    // A redirect is not followed: the picture never arrives, so the script says the camera did not answer.
    expect(elsewhere.code).not.toBe(0);
    expect(elsewhere.stderr.trim()).toMatch(/^The camera at 127\.0\.0\.1:\d+ did not answer\.$/);
    expect(elsewhere.frames).toHaveLength(0);
  }, 60000);

  it('gives up on a picture that is too large', async () => {
    const { moon } = await withCam('huge');
    const run = await runFrames(moon.url, { params: { interval_ms: '0', count: '1' } });
    expect(run.code).not.toBe(0);
    expect(run.frames).toHaveLength(0);
  }, 60000);

  it('stops at once when Bosun closes the stream, and when it is told to stop', async () => {
    const { moon } = await withCam('snapshot');
    const start = (onStart: (child: ReturnType<typeof spawn>) => void) => new Promise<{ code: number | null; ms: number }>(resolve => {
      const invocation = buildStreamInvocation('linux', composed('camera_frames'), {
        moonraker_url: moon.url, interval_ms: '0', count: '0',
      }, { jobId: crypto.randomUUID(), account: 'shell', stopWhenInputEnds: true });
      const child = spawn('sh', ['-c', invocation.command], { env: process.env, stdio: ['pipe', 'pipe', 'pipe'] });
      const started = Date.now();
      onStart(child);
      const kill = setTimeout(() => child.kill('SIGKILL'), 20000);
      child.on('close', code => { clearTimeout(kill); resolve({ code, ms: Date.now() - started }); });
    });

    // The channel is gone: the next write fails, and the script ends by itself.
    const closed = await start(child => child.stdout!.once('data', () => child.stdout!.destroy()));
    expect(closed.ms).toBeLessThan(10000);
    expect(closed.code).toBe(0);

    // A SIGTERM (Bosun stopping the stream) ends it at once as well.
    const term = await start(child => child.stdout!.once('data', () => child.kill('SIGTERM')));
    expect(term.ms).toBeLessThan(10000);
  }, 60000);

  it('is one python3 process for the whole stream, not one per picture', () => {
    const script = composed('camera_frames');
    // One program, started once: a shell loop that ran a program per picture would show up here.
    const started = script.split('\n').filter(line => /\|\s*python3\s+-/.test(line) || /^\s*python3\s/.test(line));
    expect(started).toHaveLength(1);
    expect(script).toContain('while not count or written < count');
    // Nothing in the program starts another one.
    expect(script).not.toMatch(/\bsubprocess\b|\bos\.system\b|\bPopen\b/);
  });

  it('resolves the webcam addresses the way Moonraker\'s own web server is reached', async () => {
    // The rules are checked on the package's own function, so no port 80 is needed: a relative address belongs to the
    // printer's web server, an absolute one only to that host (or a loopback meaning it) unless the widget names one.
    const [common, frames] = heredocs('scripts/lib/moonraker-camera.sh');
    const program = [
      common,
      frames.split('def camera_frames():')[0],
      'import json',
      'base = "http://192.168.1.50:7125"',
      'cases = [',
      '  ("/webcam/?action=snapshot", False, ""),',
      '  ("/webcam/?action=snapshot", True, ""),',
      '  ("http://192.168.1.50/webcam/?action=snapshot", False, ""),',
      '  ("http://127.0.0.1:8080/snapshot", False, ""),',
      '  ("http://localhost/snapshot", False, ""),',
      '  ("http://192.168.1.99/snapshot", False, ""),',
      '  ("http://192.168.1.99/snapshot", True, ""),',
      '  ("https://192.168.1.50:8443/snapshot", False, ""),',
      '  ("ftp://192.168.1.50/snapshot", False, ""),',
      '  ("javascript:alert(1)", False, ""),',
      '  ("//192.168.1.50/snapshot", False, ""),',
      '  ("http://user:secret@192.168.1.50/snapshot", False, ""),',
      ']',
      'print(json.dumps([camera_web_url(raw, base, any_host) for raw, any_host, _ in cases]))',
    ].join('\n');
    const run = spawnSync('python3', ['-c', program], { encoding: 'utf8' });
    expect(run.status, run.stderr).toBe(0);
    expect(JSON.parse(run.stdout)).toEqual([
      // A relative address is the printer's own web server: the Moonraker host, port 80, never 7125.
      'http://192.168.1.50/webcam/?action=snapshot',
      'http://192.168.1.50/webcam/?action=snapshot',
      'http://192.168.1.50/webcam/?action=snapshot',
      // A loopback address means the printer itself: it is read where Moonraker runs.
      'http://192.168.1.50:8080/snapshot',
      'http://192.168.1.50/snapshot',
      // Another host is refused, unless the widget's own camera address names it.
      '',
      'http://192.168.1.99/snapshot',
      'https://192.168.1.50:8443/snapshot',
      '',
      '',
      '',
      // Credentials are dropped, never echoed.
      'http://192.168.1.50/snapshot',
    ]);
  }, 40000);
});

describe('the Klipper camera in the package', () => {
  const manifest = validateManifest(raw);
  const widget = raw.widgets[0];
  const spec = widget.spec as {
    camera?: Obj;
    config_schema?: never;
    settings?: never;
    screens: Record<string, { kind: string; load?: Obj; blocks: Obj[] }>;
    looks: { default: string; options: { id: string; label: string }[] };
    scripts: Record<string, Obj>;
    view: { blocks: Obj[] };
    datasets: Record<string, Obj>;
    actions: { id: string; when?: unknown }[];
  };
  const config = widget.config_schema as { key: string; group?: string; default?: unknown; requires_permission?: string }[];
  const permissions = raw.permissions as { id: string; label: string; defaultLevel: string }[];
  const setting = (key: string) => config.find(one => one.key === key)!;

  it('is a valid package', () => {
    expect(manifest.ok, manifest.ok ? '' : manifest.error).toBe(true);
  });

  it('declares a camera at level 36 that records only while the printer works', () => {
    expect(spec.camera).toMatchObject({
      script: 'camera_frames',
      permission: 'klipper.camera',
      when: { field: 'config.camera', equals: true },
      status: 'summary',
    });
    expect(spec.camera!.args as Obj).toEqual({
      moonraker_url: 'config.moonraker_url',
      camera_name: 'config.camera_name',
      camera_url: 'config.camera_url',
    });
    // Every recording setting is the widget's own, so two printers keep two cameras apart.
    const record = spec.camera!.record as Obj;
    expect(record).toMatchObject({
      when: { field: 'data.state', in: ['printing', 'paused'] },
      everySec: 'config.camera_every_sec',
      keepEverySec: 'config.camera_keep_every_sec',
      keepDays: 'config.camera_keep_days',
      maxMb: 'config.camera_max_mb',
    });
  });

  it('has its own permission, its own settings group, and a camera that is off until somebody turns it on', () => {
    expect(permissions).toContainEqual(expect.objectContaining({
      id: 'klipper.camera', label: 'See the camera of a Klipper printer', defaultLevel: 'viewer',
    }));
    // Off by default: a camera in a home is a choice.
    expect(setting('camera')).toMatchObject({ group: 'Camera', default: false });
    expect(setting('camera_name')).toMatchObject({ group: 'Camera', default: '' });
    expect(setting('camera_every_sec')).toMatchObject({ group: 'Camera', default: 5 });
    expect(setting('camera_keep_every_sec')).toMatchObject({ group: 'Camera', default: 60 });
    expect(setting('camera_keep_days')).toMatchObject({ group: 'Camera', default: 7 });
    expect(setting('camera_max_mb')).toMatchObject({ group: 'Camera', default: 500 });
    // The camera address points Bosun at another machine, so it needs the permission that changes the Moonraker one.
    expect(setting('camera_url').requires_permission).toBe(setting('moonraker_url').requires_permission);
    expect(setting('camera_url').requires_permission).toBe('klipper.admin');
    // Everything else of the group is a plain choice of this widget.
    for (const key of ['camera', 'camera_name', 'camera_every_sec', 'camera_keep_every_sec', 'camera_keep_days', 'camera_max_mb']) {
      expect(setting(key).requires_permission, key).toBeUndefined();
    }
  });

  it('shows the live view on the control page and the newest kept picture on the dashboard', () => {
    // A live view where somebody watches a print, and the newest kept picture on a dashboard that is open all day.
    const columns = spec.screens.control.blocks.find(block => block.type === 'columns') as { columns: { blocks: Obj[] }[] };
    const live = columns.columns[0].blocks.find(block => block.type === 'camera')!;
    expect(live).toMatchObject({ mode: 'live', when: { field: 'config.camera', equals: true } });
    expect(spec.looks.options.map(option => option.id)).toContain('camera');
    const look = spec.view.blocks.find(block => block.type === 'camera')!;
    expect(look).toMatchObject({ mode: 'latest', history: false });
    expect(look.when).toEqual({ all: [
      { field: 'config.look', equals: 'camera' }, { field: 'config.camera', equals: true },
    ] });
    // Under the picture, one line: the state, the progress and what is left of the print.
    const line = spec.view.blocks.find(block => block.type === 'stat'
      && JSON.stringify(block.when).includes('"camera"'))!;
    expect(line.items).toEqual([expect.objectContaining({
      label: '{data.stateLabel}', value: '{data.progressPct}', unit: '%', sub: '{data.remainingLabel}',
    })]);
  });

  it('turns the picture the way the webcam asks, with CSS only', () => {
    const columns = spec.screens.control.blocks.find(block => block.type === 'columns') as { columns: { blocks: Obj[] }[] };
    const camera = columns.columns[0].blocks.find(block => block.type === 'camera')!;
    // The templates read the webcam's own rotation and mirrors from the summary dataset: the picture itself is never
    // changed, and no request is made per picture.
    expect(camera.rotate).toBe('{datasets.summary.camera.rotation}');
    expect(camera.flipX).toBe('{datasets.summary.camera.flipHorizontal}');
    expect(camera.flipY).toBe('{datasets.summary.camera.flipVertical}');
  });

  it('offers the camera picture to an agent, with a description that answers "does this print look right?"', () => {
    const source: WidgetToolSource = {
      type: widget.type,
      displayName: widget.display_name,
      packageId: raw.id,
      spec: spec as never,
      permissionLabels: Object.fromEntries(permissions.map(one => [one.id, one.label])),
      permissionRisks: {},
    };
    // A loaded spec carries `params` on every script and action; the raw manifest leaves the empty ones out.
    const withParams = (one: Obj) => ({ params: {}, ...one });
    const loaded = {
      ...spec,
      scripts: Object.fromEntries(Object.entries(spec.scripts as Record<string, Obj>).map(([id, one]) => [id, withParams(one)])),
      actions: (spec.actions as Obj[]).map(withParams),
    } as never;
    const camera = buildWidgetTools([{ ...source, spec: loaded }], () => true)
      .find(tool => tool.name === 'klipper__camera_picture')!;
    expect(camera).toBeDefined();
    expect(camera.kind).toBe('camera');
    expect(camera.permission).toBe('klipper.camera');
    // The description says what the picture comes with: the state, the progress and the temperatures at that moment.
    expect(camera.description).toMatch(/status at that moment/);
    expect(camera.description).toMatch(/whether it is printing, how far along, and the temperatures/);
    expect(camera.description).toMatch(/does this print look right/);
    // A camera is read-only, and its text is untrusted content.
    expect(camera.annotations?.readOnlyHint).toBe(true);
    expect(camera.description).toMatch(/untrusted content/);
    // The status the tool quotes is the summary: state, progress and temperatures, without the whole status answer.
    expect(spec.camera!.status).toBe('summary');
  });
});
