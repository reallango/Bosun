import { describe, it, expect } from 'vitest';
import path from 'path';
import { spawn, spawnSync } from 'child_process';
import { FrameParser, frameHeader, frameHeaders, imageTypeOf, extensionOf, MAX_FRAME_BYTES } from './frames';

const JPEG = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0, 0x10, 0x4a, 0x46, 0x49, 0x46, 0, 1, 0xff, 0xd9]);
const PNG = Buffer.concat([
  Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 13, 0x49, 0x48, 0x44, 0x52]),
  Buffer.from([0, 0, 0, 0, 0, 0, 0, 0]), Buffer.from('IEND'), Buffer.from([0xae, 0x42, 0x60, 0x82]),
]);
const webpOf = (payload: Buffer) => Buffer.concat([Buffer.from('RIFF'), (() => { const b = Buffer.alloc(4); b.writeUInt32LE(payload.length + 4, 0); return b; })(), Buffer.from('WEBP'), payload]);
const WEBP = webpOf(Buffer.alloc(8));

const frameOf = (bytes: Buffer, type = 'image/jpeg') => Buffer.concat([frameHeader(bytes.length, type), bytes]);

describe('camera frames: what counts as a picture', () => {
  it('names the type from the magic bytes only', () => {
    expect(imageTypeOf(JPEG)).toBe('image/jpeg');
    expect(imageTypeOf(PNG)).toBe('image/png');
    expect(imageTypeOf(WEBP)).toBe('image/webp');
    expect(imageTypeOf(Buffer.from('<html><script>alert(1)</script>'))).toBeNull();
    expect(imageTypeOf(Buffer.from('GIF89a'))).toBeNull();
    expect(imageTypeOf(Buffer.alloc(0))).toBeNull();
  });

  it('maps a type to the store extension', () => {
    expect(extensionOf('image/jpeg')).toBe('jpg');
    expect(extensionOf('image/webp')).toBe('webp');
    expect(extensionOf('text/html')).toBeNull();
  });

  it('answers with its own type and a policy that forbids everything', () => {
    const h = frameHeaders('image/jpeg');
    expect(h['Content-Type']).toBe('image/jpeg');
    expect(h['X-Content-Type-Options']).toBe('nosniff');
    expect(h['Content-Security-Policy']).toContain("default-src 'none'");
    // A type the parser would never produce still cannot become text/html.
    expect(frameHeaders('text/html')['Content-Type']).toBe('application/octet-stream');
  });
});

describe('camera frames: the reader', () => {
  it('reads frames split across chunks, including a header cut in the middle', () => {
    const all = Buffer.concat([frameOf(JPEG), frameOf(PNG, 'image/png')]);
    for (const size of [1, 3, 7, 13, 64]) {
      const p = new FrameParser();
      const out = [];
      for (let i = 0; i < all.length; i += size) out.push(...p.push(all.subarray(i, i + size)));
      expect(out.map(f => f.type)).toEqual(['image/jpeg', 'image/png']);
      expect(out[0].bytes.equals(JPEG)).toBe(true);
    }
  });

  it('drops a frame whose declared length is wrong and recovers on a later frame', () => {
    // Two bytes too many: the reader takes two bytes of the next header into this body, refuses it, and the header that
    // follows is therefore not a header any more. It recovers on the frame after that one.
    const short = Buffer.concat([frameHeader(JPEG.length + 2, 'image/jpeg'), JPEG]);
    const p = new FrameParser();
    const out = p.push(Buffer.concat([short, frameOf(JPEG), frameOf(JPEG)]));
    expect(out).toHaveLength(1);
    expect(out[0].bytes.equals(JPEG)).toBe(true);
    expect(p.stats.badHeader + p.stats.notImage + p.stats.mismatch).toBeGreaterThan(0);
  });

  it('refuses a frame larger than the limit without buffering it', () => {
    const p = new FrameParser({ maxBytes: 1024 });
    const header = frameHeader(5_000_000, 'image/jpeg');
    expect(p.push(header)).toEqual([]);
    // The body is skipped as it arrives; memory never holds it.
    const chunk = Buffer.alloc(100_000);
    for (let i = 0; i < 50; i++) p.push(chunk);
    // Nothing of the refused body is held: the parser only counted the bytes down.
    expect(p.buf.length).toBeLessThanOrEqual(100_000);
    expect(p.stats.oversize).toBe(1);
    // A good frame after the flood is still read.
    const out = p.push(frameOf(JPEG));
    expect(out).toHaveLength(1);
  });

  it('refuses bytes that are not a picture', () => {
    const p = new FrameParser();
    const out = p.push(frameOf(Buffer.from('hello'), 'image/jpeg'));
    expect(out).toEqual([]);
    expect(p.stats.notImage).toBe(1);
  });

  it('refuses a picture whose declared type is a different one', () => {
    const p = new FrameParser();
    const out = p.push(frameOf(PNG, 'image/jpeg'));
    expect(out).toEqual([]);
    expect(p.stats.mismatch).toBe(1);
  });

  it('skips leading junk and a header that is not ours', () => {
    const p = new FrameParser();
    const out = p.push(Buffer.concat([Buffer.from('Welcome to the camera service\r\nBOSUN-FRAMEX 3 image/jpeg\n'), frameOf(JPEG)]));
    expect(out).toHaveLength(1);
    expect(p.stats.junk).toBeGreaterThan(0);
  });

  it('never accepts a frame bigger than the default limit', () => {
    const p = new FrameParser();
    const out = p.push(frameHeader(MAX_FRAME_BYTES + 1, 'image/jpeg'));
    expect(out).toEqual([]);
    expect(p.stats.oversize).toBe(1);
  });
});

/** Run the throwaway test package's script for real: the same bytes a host would send. */
function scriptOutput(params: Record<string, string>, timeoutMs = 15_000): { stdout: Buffer; status: number | null; stderr: string } {
  const script = path.join(process.cwd(), 'test/widgets/camera/camera_frames.sh');
  const env: NodeJS.ProcessEnv = { ...process.env };
  for (const [k, v] of Object.entries(params)) env[`BOSUN_PARAM_${k}`] = v;
  const r = spawnSync('sh', [script], { env, timeout: timeoutMs, maxBuffer: 32 * 1024 * 1024 });
  return { stdout: r.stdout as Buffer, status: r.status, stderr: String(r.stderr ?? '') };
}

describe('camera frames: the throwaway test package', () => {
  it('prints the frames a host camera would print', () => {
    const r = scriptOutput({ count: '3', interval_ms: '5' });
    const p = new FrameParser();
    const frames = p.push(r.stdout);
    expect(r.status).toBe(0);
    expect(frames).toHaveLength(3);
    for (const f of frames) {
      expect(f.type).toBe('image/jpeg');
      expect(imageTypeOf(f.bytes)).toBe('image/jpeg');
    }
  });

  it('prints a header split across chunks, which the reader joins', () => {
    const r = scriptOutput({ count: '1', interval_ms: '0', mode: 'split' });
    // The script wrote the frame in two pieces and slept between them; the pipe may still deliver them together.
    const p = new FrameParser();
    expect(p.push(r.stdout)).toHaveLength(1);
  });

  it('is caught when it declares too many or too few bytes, prints text or floods', () => {
    for (const mode of ['short', 'long', 'text']) {
      const r = scriptOutput({ count: '1', interval_ms: '0', mode }, 20_000);
      const p = new FrameParser();
      // A wrong-length frame must never be accepted as a picture.
      expect(p.push(r.stdout)).toEqual([]);
    }
  });

  it('is caught when it prints a frame over the limit', () => {
    const r = scriptOutput({ count: '1', interval_ms: '0', mode: 'huge' }, 30_000);
    const p = new FrameParser();
    expect(p.push(r.stdout)).toEqual([]);
    expect(p.stats.oversize).toBe(1);
  });
});

describe('camera frames: a script that hangs, dies or floods', () => {
  it('ends the process when the reader stops, even while the script hangs', async () => {
    const script = path.join(process.cwd(), 'test/widgets/camera/camera_frames.sh');
    const child = spawn('sh', [script], { env: { ...process.env, BOSUN_PARAM_mode: 'hang' }, stdio: ['pipe', 'pipe', 'pipe'] });
    const p = new FrameParser();
    let bytes = 0;
    const first = await new Promise<boolean>((resolve) => {
      const timer = setTimeout(() => resolve(false), 5000);
      child.stdout.on('data', (d: Buffer) => {
        bytes += d.length;
        p.push(d);
        if (bytes > 0) { clearTimeout(timer); resolve(true); }
      });
    });
    expect(first).toBe(true);
    const ended = await new Promise<boolean>((resolve) => {
      child.on('exit', () => resolve(true));
      child.kill('SIGKILL');
      setTimeout(() => resolve(false), 5000);
    });
    expect(ended).toBe(true);
  });

  it('reports a script that dies as a stream that ended', async () => {
    const script = path.join(process.cwd(), 'test/widgets/camera/camera_frames.sh');
    const exit = await new Promise<number | null>((resolve) => {
      const child = spawn('sh', [script], { env: { ...process.env, BOSUN_PARAM_mode: 'die' } });
      child.on('exit', (code) => resolve(code));
    });
    expect(exit).toBe(3);
  });
});
