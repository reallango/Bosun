import { Duplex, PassThrough } from 'stream';
import { describe, expect, it } from 'vitest';
import { PNG } from 'pngjs';
import { RfbClient } from './rfb';
import { KEYSYM, parseKeyCombo } from './keysym';
import { vncAuthResponse } from './vnc-auth';

/** An in-process RFB server: the test drives the handshake and every framebuffer update. */
class FakeRfb {
  readonly toClient = new PassThrough();
  readonly fromClient = new PassThrough();
  readonly clientStream: Duplex;
  private buffer = Buffer.alloc(0);
  private waiters: { n: number; resolve: (b: Buffer) => void; reject: (e: Error) => void; timer: NodeJS.Timeout }[] = [];

  constructor() {
    this.clientStream = Duplex.from({ readable: this.toClient, writable: this.fromClient });
    this.fromClient.on('data', (chunk: Buffer) => {
      this.buffer = this.buffer.length ? Buffer.concat([this.buffer, chunk]) : Buffer.from(chunk);
      this.flush();
    });
  }

  private flush(): void {
    while (this.waiters.length) {
      const w = this.waiters[0];
      if (this.buffer.length < w.n) return;
      this.waiters.shift();
      clearTimeout(w.timer);
      const out = this.buffer.subarray(0, w.n);
      this.buffer = this.buffer.subarray(w.n);
      w.resolve(out);
    }
  }

  read(n: number): Promise<Buffer> {
    if (this.buffer.length >= n) {
      const out = this.buffer.subarray(0, n);
      this.buffer = this.buffer.subarray(n);
      return Promise.resolve(out);
    }
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error(`The fake server waited for ${n} client bytes`)), 1000);
      this.waiters.push({ n, resolve, reject, timer });
    });
  }

  async handshake(opts: { width: number; height: number; name?: string; security?: 'none' | 'vnc'; password?: string; failAuth?: boolean }): Promise<void> {
    this.toClient.write(Buffer.from('RFB 003.008\n'));
    expect((await this.read(12)).toString()).toBe('RFB 003.008\n');
    if (opts.security === 'vnc') {
      this.toClient.write(Buffer.from([1, 2]));
      expect((await this.read(1))[0]).toBe(2);
      const challenge = Buffer.from('00112233445566778899aabbccddeeff', 'hex');
      this.toClient.write(challenge);
      const response = await this.read(16);
      if (opts.failAuth) {
        this.toClient.write(Buffer.from([0, 0, 0, 1]));
        const reason = Buffer.from('wrong password');
        const head = Buffer.alloc(4);
        head.writeUInt32BE(reason.length);
        this.toClient.write(Buffer.concat([head, reason]));
        return;
      }
      expect(response).toEqual(vncAuthResponse(opts.password ?? '', challenge));
      this.toClient.write(Buffer.from([0, 0, 0, 0]));
    } else {
      this.toClient.write(Buffer.from([1, 1]));
      expect((await this.read(1))[0]).toBe(1);
      this.toClient.write(Buffer.from([0, 0, 0, 0]));
    }
    expect(await this.read(1)).toEqual(Buffer.from([1])); // ClientInit, shared
    const init = Buffer.alloc(24);
    init.writeUInt16BE(opts.width, 0);
    init.writeUInt16BE(opts.height, 2);
    init[4] = 32; init[5] = 24; init[6] = 0; init[7] = 1;
    init.writeUInt16BE(255, 8); init.writeUInt16BE(255, 10); init.writeUInt16BE(255, 12);
    init[14] = 16; init[15] = 8; init[16] = 0;
    const name = Buffer.from(opts.name ?? 'Fake RFB');
    init.writeUInt32BE(name.length, 20);
    this.toClient.write(Buffer.concat([init, name]));
    expect((await this.read(20))[0]).toBe(0); // SetPixelFormat
    const enc = await this.read(4);
    expect(enc[0]).toBe(2);
    await this.read(enc.readUInt16BE(2) * 4);
  }

  /** One FramebufferUpdate message; coordinate fields use the server's 32-bpp little-endian RGB format. */
  sendUpdate(rects: Array<{ x: number; y: number; w: number; h: number; encoding: number; data?: Buffer; sx?: number; sy?: number }>): void {
    const header = Buffer.alloc(4);
    header[0] = 0;
    header.writeUInt16BE(rects.length, 2);
    const parts: Buffer[] = [header];
    for (const r of rects) {
      const head = Buffer.alloc(12);
      head.writeUInt16BE(r.x, 0);
      head.writeUInt16BE(r.y, 2);
      head.writeUInt16BE(r.w, 4);
      head.writeUInt16BE(r.h, 6);
      head.writeInt32BE(r.encoding, 8);
      parts.push(head);
      if (r.encoding === 0 && r.data) parts.push(r.data);
      if (r.encoding === 1) {
        const src = Buffer.alloc(4);
        src.writeUInt16BE(r.sx ?? 0, 0);
        src.writeUInt16BE(r.sy ?? 0, 2);
        parts.push(src);
      }
    }
    this.toClient.write(Buffer.concat(parts));
  }
}

function pixel(r: number, g: number, b: number): Buffer { return Buffer.from([b, g, r, 0]); }

function rgbaAt(png: PNG, x: number, y: number): number[] {
  const i = (y * png.width + x) * 4;
  return [png.data[i], png.data[i + 1], png.data[i + 2], png.data[i + 3]];
}

describe('RfbClient', () => {
  it('does the handshake and returns a Raw framebuffer as a PNG', async () => {
    const server = new FakeRfb();
    const client = new RfbClient(server.clientStream);
    const connected = client.connect();
    await server.handshake({ width: 4, height: 2, name: 'Test display' });
    await connected;
    expect(client.width).toBe(4);
    expect(client.height).toBe(2);
    expect(client.serverName).toBe('Test display');

    const shotPromise = client.screenshot();
    const request = await server.read(10);
    expect(request[0]).toBe(3);
    expect(request[1]).toBe(0);
    server.sendUpdate([{ x: 0, y: 0, w: 4, h: 2, encoding: 0, data: Buffer.concat([
      pixel(255, 0, 0), pixel(0, 255, 0), pixel(0, 0, 255), pixel(255, 255, 255),
      pixel(0, 0, 0), pixel(10, 20, 30), pixel(40, 50, 60), pixel(70, 80, 90),
    ]) }]);
    const shot = await shotPromise;
    expect(shot).toMatchObject({ width: 4, height: 2, screenWidth: 4, screenHeight: 2 });
    const png = PNG.sync.read(shot.png);
    expect(rgbaAt(png, 0, 0)).toEqual([255, 0, 0, 255]);
    expect(rgbaAt(png, 1, 0)).toEqual([0, 255, 0, 255]);
    expect(rgbaAt(png, 2, 0)).toEqual([0, 0, 255, 255]);
    expect(rgbaAt(png, 1, 1)).toEqual([10, 20, 30, 255]);
    await client.close();
  });

  it('applies a CopyRect update', async () => {
    const server = new FakeRfb();
    const client = new RfbClient(server.clientStream);
    const connected = client.connect();
    await server.handshake({ width: 2, height: 2 });
    await connected;

    let shotPromise = client.screenshot();
    await server.read(10);
    server.sendUpdate([{ x: 0, y: 0, w: 2, h: 2, encoding: 0, data: Buffer.concat([
      pixel(255, 0, 0), pixel(0, 255, 0), pixel(0, 0, 255), pixel(255, 255, 255),
    ]) }]);
    await shotPromise;

    shotPromise = client.screenshot();
    await server.read(10);
    // Copy the left column over the right column.
    server.sendUpdate([{ x: 1, y: 0, w: 1, h: 2, encoding: 1, sx: 0, sy: 0 }]);
    const shot = await shotPromise;
    const png = PNG.sync.read(shot.png);
    expect(rgbaAt(png, 1, 0)).toEqual([255, 0, 0, 255]);
    expect(rgbaAt(png, 1, 1)).toEqual([0, 0, 255, 255]);
    await client.close();
  });

  it('resizes on the DesktopSize pseudo-encoding and reports the new size', async () => {
    const server = new FakeRfb();
    const client = new RfbClient(server.clientStream);
    const connected = client.connect();
    await server.handshake({ width: 2, height: 2 });
    await connected;

    const shotPromise = client.screenshot();
    await server.read(10);
    server.sendUpdate([
      { x: 0, y: 0, w: 3, h: 2, encoding: -223 },
      { x: 0, y: 0, w: 3, h: 2, encoding: 0, data: Buffer.concat([
        pixel(1, 2, 3), pixel(4, 5, 6), pixel(7, 8, 9),
        pixel(10, 11, 12), pixel(13, 14, 15), pixel(16, 17, 18),
      ]) },
    ]);
    const shot = await shotPromise;
    expect(shot).toMatchObject({ width: 3, height: 2, screenWidth: 3, screenHeight: 2 });
    const png = PNG.sync.read(shot.png);
    expect(png.width).toBe(3);
    expect(rgbaAt(png, 2, 1)).toEqual([16, 17, 18, 255]);
    await client.close();
  });

  it('downscales on request and scales click coordinates from the last image', async () => {
    const server = new FakeRfb();
    const client = new RfbClient(server.clientStream);
    const connected = client.connect();
    await server.handshake({ width: 4, height: 4 });
    await connected;

    const shotPromise = client.screenshot(2);
    await server.read(10);
    server.sendUpdate([{ x: 0, y: 0, w: 4, h: 4, encoding: 0, data: Buffer.concat(
      Array.from({ length: 16 }, (_, i) => pixel(i, i, i)),
    ) }]);
    const shot = await shotPromise;
    expect(shot).toMatchObject({ width: 2, height: 2, screenWidth: 4, screenHeight: 4 });
    expect(client.scaleFromImage(1, 1)).toEqual({ x: 2, y: 2 });

    const click = client.click(1, 1, 'right', true);
    const messages: Buffer[] = [];
    for (let i = 0; i < 5; i++) messages.push(await server.read(6));
    await click;
    // RfbClient takes framebuffer pixels; VncDriver is what scales screenshot coordinates before calling it.
    expect(messages.map(m => [m[0], m[1], m.readUInt16BE(2), m.readUInt16BE(4)])).toEqual([
      [5, 0, 1, 1], [5, 4, 1, 1], [5, 0, 1, 1], [5, 4, 1, 1], [5, 0, 1, 1],
    ]);
    await client.close();
  });

  it('encodes pointer, wheel and key events', async () => {
    const server = new FakeRfb();
    const client = new RfbClient(server.clientStream);
    const connected = client.connect();
    await server.handshake({ width: 10, height: 10 });
    await connected;

    await client.move(5, 6);
    let m = await server.read(6);
    expect([m[0], m[1], m.readUInt16BE(2), m.readUInt16BE(4)]).toEqual([5, 0, 5, 6]);

    await client.scroll(1, 2, -2);
    const wheel: number[][] = [];
    for (let i = 0; i < 5; i++) {
      m = await server.read(6);
      wheel.push([m[0], m[1], m.readUInt16BE(2), m.readUInt16BE(4)]);
    }
    expect(wheel).toEqual([[5, 0, 1, 2], [5, 8, 1, 2], [5, 0, 1, 2], [5, 8, 1, 2], [5, 0, 1, 2]]);

    await client.typeText('A');
    const keys: number[][] = [];
    for (let i = 0; i < 4; i++) {
      m = await server.read(8);
      keys.push([m[0], m[1], m.readUInt32BE(4)]);
    }
    expect(keys).toEqual([[4, 1, KEYSYM.shift], [4, 1, 0x41], [4, 0, 0x41], [4, 0, KEYSYM.shift]]);

    await client.pressCombo(parseKeyCombo('ctrl+alt+delete'));
    const combo: number[][] = [];
    for (let i = 0; i < 6; i++) {
      m = await server.read(8);
      combo.push([m[0], m[1], m.readUInt32BE(4)]);
    }
    expect(combo).toEqual([
      [4, 1, KEYSYM.control], [4, 1, KEYSYM.alt], [4, 1, KEYSYM.delete],
      [4, 0, KEYSYM.delete], [4, 0, KEYSYM.alt], [4, 0, KEYSYM.control],
    ]);
    await client.close();
  });

  it('records the key events for a mixed string, with Shift around upper case', async () => {
    const server = new FakeRfb();
    const client = new RfbClient(server.clientStream);
    const connected = client.connect();
    await server.handshake({ width: 2, height: 2 });
    await connected;

    await client.typeText('HeLLo! 1\n');
    const keys: number[][] = [];
    for (let i = 0; i < 26; i++) {
      const m = await server.read(8);
      keys.push([m[0], m[1], m.readUInt32BE(4)]);
    }
    expect(keys).toEqual([
      [4, 1, KEYSYM.shift], [4, 1, 0x48], [4, 0, 0x48], [4, 0, KEYSYM.shift],
      [4, 1, 0x65], [4, 0, 0x65],
      [4, 1, KEYSYM.shift], [4, 1, 0x4c], [4, 0, 0x4c], [4, 0, KEYSYM.shift],
      [4, 1, KEYSYM.shift], [4, 1, 0x4c], [4, 0, 0x4c], [4, 0, KEYSYM.shift],
      [4, 1, 0x6f], [4, 0, 0x6f],
      [4, 1, KEYSYM.shift], [4, 1, 0x31], [4, 0, 0x31], [4, 0, KEYSYM.shift],
      [4, 1, 0x20], [4, 0, 0x20],
      [4, 1, 0x31], [4, 0, 0x31],
      [4, 1, KEYSYM.return], [4, 0, KEYSYM.return],
    ]);
    await client.close();
  });

  it('does VNC authentication with the password', async () => {
    const server = new FakeRfb();
    const client = new RfbClient(server.clientStream, { password: 'secret' });
    const connected = client.connect();
    await server.handshake({ width: 2, height: 2, security: 'vnc', password: 'secret' });
    await connected;
    expect(client.width).toBe(2);
    await client.close();
  });

  it('reports a refused VNC password', async () => {
    const server = new FakeRfb();
    const client = new RfbClient(server.clientStream, { password: 'wrong' });
    const connected = client.connect();
    await server.handshake({ width: 2, height: 2, security: 'vnc', password: 'secret', failAuth: true });
    await expect(connected).rejects.toThrow(/wrong password/);
  });
});
