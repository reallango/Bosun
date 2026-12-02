/**
 * A small server-side RFB (VNC) client for the MCP display tools. It speaks RFB 3.8 (3.3 is accepted too), security
 * type None or VNC authentication, and the Raw and CopyRect encodings plus the DesktopSize pseudo-encoding. It keeps a
 * full RGBA framebuffer and turns it into a PNG on request.
 *
 * The transport is a Node duplex stream: in production an SSH direct-tcpip channel to the host's 127.0.0.1, in tests a
 * fake RFB server. Everything is serialised through one queue, because RFB is a single stream and a screenshot's read
 * loop must not interleave with an input event.
 */
import type { Duplex } from 'stream';
import { PNG } from 'pngjs';
import { vncAuthResponse } from './vnc-auth';
import { textToKeyEvents, type KeyEventSpec } from './keysym';

export interface RfbPixelFormat {
  bitsPerPixel: number;
  depth: number;
  bigEndian: boolean;
  trueColour: boolean;
  redMax: number;
  greenMax: number;
  blueMax: number;
  redShift: number;
  greenShift: number;
  blueShift: number;
}

export interface RfbOptions {
  password?: string;
  /** Milliseconds to wait for one read before giving up on the connection (default 15 s). */
  timeoutMs?: number;
  logger?: (message: string) => void;
}

export interface Screenshot {
  png: Buffer;
  /** Pixel size of the image returned (after `maxWidth` downscaling). */
  width: number;
  height: number;
  /** Full framebuffer size, so a caller can scale image coordinates back. */
  screenWidth: number;
  screenHeight: number;
}

interface Waiter { n: number; resolve: (b: Buffer) => void; reject: (e: Error) => void; timer: NodeJS.Timeout }

const REQUESTED_FORMAT: RfbPixelFormat = {
  bitsPerPixel: 32, depth: 24, bigEndian: false, trueColour: true,
  redMax: 255, greenMax: 255, blueMax: 255,
  redShift: 16, greenShift: 8, blueShift: 0,
};

function u16(buf: Buffer, off = 0): number { return buf.readUInt16BE(off); }
function u32(buf: Buffer, off = 0): number { return buf.readUInt32BE(off); }

function parsePixelFormat(buf: Buffer): RfbPixelFormat {
  return {
    bitsPerPixel: buf[0], depth: buf[1], bigEndian: buf[2] !== 0, trueColour: buf[3] !== 0,
    redMax: u16(buf, 4), greenMax: u16(buf, 6), blueMax: u16(buf, 8),
    redShift: buf[10], greenShift: buf[11], blueShift: buf[12],
  };
}

function pixelFormatBytes(pf: RfbPixelFormat): Buffer {
  const b = Buffer.alloc(16);
  b[0] = pf.bitsPerPixel; b[1] = pf.depth; b[2] = pf.bigEndian ? 1 : 0; b[3] = pf.trueColour ? 1 : 0;
  b.writeUInt16BE(pf.redMax, 4); b.writeUInt16BE(pf.greenMax, 6); b.writeUInt16BE(pf.blueMax, 8);
  b[10] = pf.redShift; b[11] = pf.greenShift; b[12] = pf.blueShift;
  return b;
}

const BUTTON = { left: 1, middle: 2, right: 4 } as const;
export type MouseButton = keyof typeof BUTTON;

export class RfbClient {
  private buf = Buffer.alloc(0);
  private waiters: Waiter[] = [];
  private failure: Error | null = null;
  private queue: Promise<unknown> = Promise.resolve();
  private pf: RfbPixelFormat = REQUESTED_FORMAT;
  private readonly timeoutMs: number;
  private readonly log: (message: string) => void;

  width = 0;
  height = 0;
  serverName = '';
  /** RGBA, `width * height * 4`. */
  framebuffer: Buffer = Buffer.alloc(0);
  /** The pixel size of the last screenshot the caller received (for scaling click coordinates back). */
  lastImageWidth = 0;
  lastImageHeight = 0;
  lastCutText = '';

  constructor(private readonly stream: Duplex, private readonly opts: RfbOptions = {}) {
    this.timeoutMs = opts.timeoutMs ?? 15_000;
    this.log = opts.logger ?? (() => undefined);
    stream.on('data', (chunk: Buffer) => this.onData(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)));
    stream.on('error', (err: Error) => this.fail(err));
    stream.on('close', () => this.fail(new Error('The display connection closed')));
  }

  get closed(): boolean { return !!this.failure; }
  get error(): Error | null { return this.failure; }

  /** Handshake and the first full-screen request. Resolves when the framebuffer size is known. */
  async connect(): Promise<void> {
    await this.run(async () => {
      const version = (await this.read(12)).toString('ascii');
      const m = /^RFB (\d{3})\.(\d{3})\n$/.exec(version);
      if (!m) throw new Error(`Not an RFB server (version "${version.trim()}")`);
      const major = Number(m[1]);
      const minor = Number(m[2]);
      if (major < 3 || (major === 3 && minor < 3)) throw new Error(`Unsupported RFB version ${major}.${minor}`);
      const use38 = major > 3 || minor >= 8;
      this.write(Buffer.from(use38 ? 'RFB 003.008\n' : 'RFB 003.003\n', 'ascii'));
      if (use38) await this.security38();
      else await this.security33();
      // ClientInit: shared, so a person already looking at the console is not disconnected.
      this.write(Buffer.from([1]));
      await this.serverInit();
      this.setPixelFormat();
      this.setEncodings();
    });
  }

  private async security38(): Promise<void> {
    const count = (await this.read(1))[0];
    if (count === 0) throw new Error(await this.readReason());
    const types = Array.from(await this.read(count));
    const chosen = types.includes(1) ? 1 : types.includes(2) ? 2 : null;
    if (chosen === null) throw new Error(`The server offers no supported security type (${types.join(', ')})`);
    this.write(Buffer.from([chosen]));
    if (chosen === 2) await this.vncAuth();
    const result = u32(await this.read(4));
    if (result !== 0) {
      const reason = await this.readReason().catch(() => '');
      throw new Error(reason || 'The VNC password was not accepted');
    }
  }

  private async security33(): Promise<void> {
    const type = u32(await this.read(4));
    if (type === 0) throw new Error(await this.readReason());
    if (type === 2) {
      await this.vncAuth();
      const result = u32(await this.read(4));
      if (result !== 0) throw new Error('The VNC password was not accepted');
    } else if (type !== 1) {
      throw new Error(`The server offers an unsupported security type (${type})`);
    }
  }

  private async vncAuth(): Promise<void> {
    if (!this.opts.password) throw new Error('This display asks for a VNC password, but none was provided.');
    const challenge = await this.read(16);
    this.write(vncAuthResponse(this.opts.password, challenge));
  }

  private async readReason(): Promise<string> {
    const length = u32(await this.read(4));
    if (length > 4096) return '';
    const reason = (await this.read(length)).toString('utf8');
    return reason || '';
  }

  private async serverInit(): Promise<void> {
    this.width = u16(await this.read(2));
    this.height = u16(await this.read(2));
    this.pf = parsePixelFormat(await this.read(16));
    const nameLength = u32(await this.read(4));
    this.serverName = (await this.read(nameLength)).toString('utf8');
    this.framebuffer = Buffer.alloc(this.width * this.height * 4);
  }

  private setPixelFormat(): void {
    this.pf = { ...REQUESTED_FORMAT };
    const msg = Buffer.alloc(20);
    msg[0] = 0;
    pixelFormatBytes(this.pf).copy(msg, 4);
    this.write(msg);
  }

  private setEncodings(): void {
    const encodings = [0, 1, -223]; // Raw, CopyRect, DesktopSize pseudo-encoding
    const msg = Buffer.alloc(4 + encodings.length * 4);
    msg[0] = 2;
    msg.writeUInt16BE(encodings.length, 2);
    encodings.forEach((e, i) => msg.writeInt32BE(e, 4 + i * 4));
    this.write(msg);
  }

  /** Ask for the whole screen and return it as a PNG. */
  async screenshot(maxWidth?: number): Promise<Screenshot> {
    return this.run(async () => {
      let pixels = false;
      for (let attempt = 0; attempt < 3 && !pixels; attempt++) {
        this.framebufferRequest(false);
        for (;;) {
          const msg = await this.readMessage();
          if (msg.type === 'update') { pixels = msg.pixels || pixels; break; }
        }
      }
      if (!pixels) throw new Error('The display did not send a framebuffer update.');
      return this.encode(maxWidth);
    });
  }

  async move(x: number, y: number): Promise<void> {
    await this.pointer(x, y, 0);
  }

  async click(x: number, y: number, button: MouseButton = 'left', double = false): Promise<void> {
    const mask = BUTTON[button] ?? BUTTON.left;
    await this.pointer(x, y, 0);
    await this.pointer(x, y, mask);
    await this.pointer(x, y, 0);
    if (double) {
      await this.pointer(x, y, mask);
      await this.pointer(x, y, 0);
    }
  }

  async scroll(x: number, y: number, dy: number): Promise<void> {
    const mask = dy < 0 ? 8 : 16; // RFB wheel-up / wheel-down button bits
    const steps = Math.min(20, Math.max(1, Math.abs(Math.round(dy))));
    await this.pointer(x, y, 0);
    for (let i = 0; i < steps; i++) {
      await this.pointer(x, y, mask);
      await this.pointer(x, y, 0);
    }
  }

  async pointer(x: number, y: number, mask: number): Promise<void> {
    await this.run(async () => {
      const msg = Buffer.alloc(6);
      msg[0] = 5;
      msg[1] = mask;
      msg.writeUInt16BE(clamp(Math.round(x), 0, Math.max(0, this.width - 1)), 2);
      msg.writeUInt16BE(clamp(Math.round(y), 0, Math.max(0, this.height - 1)), 4);
      this.write(msg);
    });
  }

  async key(keysym: number, down: boolean): Promise<void> {
    await this.run(async () => {
      const msg = Buffer.alloc(8);
      msg[0] = 4;
      msg[1] = down ? 1 : 0;
      msg.writeUInt32BE(keysym >>> 0, 4);
      this.write(msg);
    });
  }

  async typeText(text: string): Promise<void> {
    await this.run(async () => {
      for (const e of textToKeyEvents(text)) this.writeKey(e);
    });
  }

  async pressCombo(events: KeyEventSpec[]): Promise<void> {
    await this.run(async () => {
      for (const e of events) this.writeKey(e);
    });
  }

  async close(): Promise<void> {
    this.fail(new Error('closed'));
    try { this.stream.destroy?.(); } catch { /* ignore */ }
  }

  // ---- framing -------------------------------------------------------------------------------------------------
  private write(data: Buffer): void {
    if (this.failure) throw this.failure;
    this.stream.write(data);
  }

  private writeKey(e: KeyEventSpec): void {
    const msg = Buffer.alloc(8);
    msg[0] = 4;
    msg[1] = e.down ? 1 : 0;
    msg.writeUInt32BE(e.keysym >>> 0, 4);
    this.write(msg);
  }

  private framebufferRequest(incremental: boolean): void {
    const msg = Buffer.alloc(10);
    msg[0] = 3;
    msg[1] = incremental ? 1 : 0;
    msg.writeUInt16BE(this.width, 6);
    msg.writeUInt16BE(this.height, 8);
    this.write(msg);
  }

  private onData(chunk: Buffer): void {
    this.buf = this.buf.length ? Buffer.concat([this.buf, chunk]) : Buffer.from(chunk);
    while (this.waiters.length) {
      const w = this.waiters[0];
      if (this.buf.length < w.n) break;
      this.waiters.shift();
      clearTimeout(w.timer);
      const out = this.buf.subarray(0, w.n);
      this.buf = this.buf.subarray(w.n);
      w.resolve(out);
    }
  }

  private read(n: number): Promise<Buffer> {
    if (this.failure) return Promise.reject(this.failure);
    if (n === 0) return Promise.resolve(Buffer.alloc(0));
    if (this.buf.length >= n) {
      const out = this.buf.subarray(0, n);
      this.buf = this.buf.subarray(n);
      return Promise.resolve(out);
    }
    return new Promise<Buffer>((resolve, reject) => {
      const timer = setTimeout(() => this.fail(new Error('The display did not answer in time.')), this.timeoutMs);
      timer.unref?.();
      this.waiters.push({ n, resolve, reject, timer });
    });
  }

  private fail(err: Error): void {
    if (this.failure) return;
    this.failure = err;
    for (const w of this.waiters.splice(0)) { clearTimeout(w.timer); w.reject(err); }
  }

  private run<T>(fn: () => Promise<T>): Promise<T> {
    const p = this.queue.then(fn, fn);
    this.queue = p.then(() => undefined, () => undefined);
    return p;
  }

  private async readMessage(): Promise<{ type: 'update'; pixels: boolean } | { type: 'bell' } | { type: 'cuttext' } | { type: 'colourmap' }> {
    const type = (await this.read(1))[0];
    if (type === 0) {
      await this.read(1); // padding
      const count = u16(await this.read(2));
      let pixels = false;
      for (let i = 0; i < count; i++) {
        const x = u16(await this.read(2));
        const y = u16(await this.read(2));
        const w = u16(await this.read(2));
        const h = u16(await this.read(2));
        const encoding = (await this.read(4)).readInt32BE(0);
        if (encoding === 0) {
          const data = await this.read(w * h * (this.pf.bitsPerPixel / 8));
          this.applyRaw(x, y, w, h, data);
          pixels = true;
        } else if (encoding === 1) {
          const sx = u16(await this.read(2));
          const sy = u16(await this.read(2));
          this.applyCopyRect(x, y, w, h, sx, sy);
          pixels = true;
        } else if (encoding === -223) {
          this.resize(w, h);
        } else {
          throw new Error(`Unsupported RFB encoding ${encoding}`);
        }
      }
      return { type: 'update', pixels };
    }
    if (type === 1) {
      await this.read(1);
      const count = u16(await this.read(2));
      await this.read(count * 6);
      return { type: 'colourmap' };
    }
    if (type === 2) return { type: 'bell' };
    if (type === 3) {
      await this.read(3);
      const length = u32(await this.read(4));
      this.lastCutText = (await this.read(length)).toString('utf8');
      return { type: 'cuttext' };
    }
    throw new Error(`Unknown RFB message ${type}`);
  }

  // ---- framebuffer ---------------------------------------------------------------------------------------------
  private applyRaw(x: number, y: number, w: number, h: number, data: Buffer): void {
    const bpp = this.pf.bitsPerPixel / 8;
    const fast = this.pf.trueColour && bpp === 4 && !this.pf.bigEndian
      && this.pf.redMax === 255 && this.pf.greenMax === 255 && this.pf.blueMax === 255
      && this.pf.redShift === 16 && this.pf.greenShift === 8 && this.pf.blueShift === 0;
    for (let row = 0; row < h; row++) {
      const fy = y + row;
      if (fy < 0 || fy >= this.height) continue;
      for (let col = 0; col < w; col++) {
        const fx = x + col;
        if (fx < 0 || fx >= this.width) continue;
        const src = (row * w + col) * bpp;
        const dst = (fy * this.width + fx) * 4;
        if (fast) {
          this.framebuffer[dst] = data[src + 2];
          this.framebuffer[dst + 1] = data[src + 1];
          this.framebuffer[dst + 2] = data[src];
          this.framebuffer[dst + 3] = 255;
        } else {
          let value = 0;
          if (this.pf.bigEndian) for (let b = 0; b < bpp; b++) value = (value * 256 + data[src + b]) >>> 0;
          else for (let b = bpp - 1; b >= 0; b--) value = (value * 256 + data[src + b]) >>> 0;
          const r = scale((value >>> this.pf.redShift) & this.pf.redMax, this.pf.redMax);
          const g = scale((value >>> this.pf.greenShift) & this.pf.greenMax, this.pf.greenMax);
          const bl = scale((value >>> this.pf.blueShift) & this.pf.blueMax, this.pf.blueMax);
          this.framebuffer[dst] = r; this.framebuffer[dst + 1] = g; this.framebuffer[dst + 2] = bl; this.framebuffer[dst + 3] = 255;
        }
      }
    }
  }

  private applyCopyRect(x: number, y: number, w: number, h: number, sx: number, sy: number): void {
    const copyW = Math.min(w, this.width - x, this.width - sx);
    const copyH = Math.min(h, this.height - y, this.height - sy);
    if (copyW <= 0 || copyH <= 0) return;
    const temp = Buffer.alloc(copyW * copyH * 4);
    for (let row = 0; row < copyH; row++) {
      const from = ((sy + row) * this.width + sx) * 4;
      this.framebuffer.copy(temp, row * copyW * 4, from, from + copyW * 4);
    }
    for (let row = 0; row < copyH; row++) {
      const to = ((y + row) * this.width + x) * 4;
      temp.copy(this.framebuffer, to, row * copyW * 4, (row + 1) * copyW * 4);
    }
  }

  private resize(w: number, h: number): void {
    if (w === this.width && h === this.height) return;
    const next = Buffer.alloc(w * h * 4);
    const copyW = Math.min(w, this.width);
    const copyH = Math.min(h, this.height);
    for (let row = 0; row < copyH; row++) {
      this.framebuffer.copy(next, row * w * 4, row * this.width * 4, row * this.width * 4 + copyW * 4);
    }
    this.framebuffer = next;
    this.width = w;
    this.height = h;
  }

  private encode(maxWidth?: number): Screenshot {
    const target = maxWidth && maxWidth > 0 && maxWidth < this.width ? Math.round(maxWidth) : this.width;
    const scaled = target !== this.width;
    const outW = target;
    const outH = scaled ? Math.max(1, Math.round(this.height * (target / this.width))) : this.height;
    let data = this.framebuffer;
    if (scaled) {
      data = Buffer.alloc(outW * outH * 4);
      for (let y = 0; y < outH; y++) {
        const sy = Math.min(this.height - 1, Math.floor((y * this.height) / outH));
        for (let x = 0; x < outW; x++) {
          const sx = Math.min(this.width - 1, Math.floor((x * this.width) / outW));
          this.framebuffer.copy(data, (y * outW + x) * 4, (sy * this.width + sx) * 4, (sy * this.width + sx) * 4 + 4);
        }
      }
    }
    const png = PNG.sync.write({ width: outW, height: outH, data });
    this.lastImageWidth = outW;
    this.lastImageHeight = outH;
    return { png, width: outW, height: outH, screenWidth: this.width, screenHeight: this.height };
  }

  /** Scale a coordinate given in the last screenshot's pixels back to the full framebuffer. */
  scaleFromImage(x: number, y: number): { x: number; y: number } {
    if (!this.lastImageWidth || !this.lastImageHeight) return { x, y };
    return {
      x: Math.round((x * this.width) / this.lastImageWidth),
      y: Math.round((y * this.height) / this.lastImageHeight),
    };
  }
}

function clamp(v: number, min: number, max: number): number { return Math.min(max, Math.max(min, v)); }
function scale(value: number, max: number): number { return max > 0 ? Math.round((value * 255) / max) : 0; }
