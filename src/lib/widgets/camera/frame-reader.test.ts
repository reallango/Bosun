import { describe, expect, it } from 'vitest';
import { FrameReader } from './frame-reader';
import { framePart, FRAME_BOUNDARY } from './multipart';

/** A frame the way the server writes one, header line and bytes together with its boundary. */
function part(bytes: Buffer, type = 'image/jpeg'): Buffer {
  return Buffer.concat([Buffer.from(`--${FRAME_BOUNDARY}\r\n`, 'latin1'), framePart({ bytes, type }, FRAME_BOUNDARY).subarray(
    // `framePart` writes its own boundary line; keep only the part after it.
    Buffer.from(`--${FRAME_BOUNDARY}\r\n`, 'latin1').length,
  )]);
}

const JPEG = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x10, 0x20, 0xff, 0xd9]);

describe('reading the live stream in the page', () => {
  it('reads frames that arrive in any split, even inside a boundary', () => {
    const stream = Buffer.concat([part(JPEG), part(Buffer.concat([JPEG, Buffer.from([1, 2, 3])]))]);
    for (const size of [1, 2, 3, 7, 13, 64, stream.length]) {
      const reader = new FrameReader();
      const frames = [];
      for (let i = 0; i < stream.length; i += size) frames.push(...reader.push(new Uint8Array(stream.subarray(i, i + size))));
      expect(frames).toHaveLength(2);
      expect(frames[0]).toEqual({ type: 'image/jpeg', bytes: new Uint8Array(JPEG) });
      expect(frames[1].bytes.length).toBe(JPEG.length + 3);
    }
  });

  it('needs the whole part before it shows it', () => {
    const reader = new FrameReader();
    const one = part(JPEG);
    expect(reader.push(new Uint8Array(one.subarray(0, one.length - 1)))).toEqual([]);
    expect(reader.push(new Uint8Array(one.subarray(one.length - 1)))).toHaveLength(1);
    expect(reader.count).toBe(1);
  });

  it('takes every kind of picture Bosun may send', () => {
    const png = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.alloc(12), Buffer.from('IEND')]);
    const reader = new FrameReader();
    const frames = reader.push(new Uint8Array(Buffer.concat([part(png, 'image/png'), part(JPEG, 'image/webp')])));
    expect(frames.map(f => f.type)).toEqual(['image/png', 'image/webp']);
  });

  it('skips a part that is not a picture Bosun writes, and finds the next one', () => {
    const text = Buffer.from('this is not a picture', 'latin1');
    const stream = Buffer.concat([part(text, 'text/plain'), part(JPEG)]);
    const frames = new FrameReader().push(new Uint8Array(stream));
    expect(frames).toEqual([{ type: 'image/jpeg', bytes: new Uint8Array(JPEG) }]);
  });

  it('skips a part whose length does not fit a frame, and preamble bytes before the first boundary', () => {
    const oversized = Buffer.concat([Buffer.from(`--${FRAME_BOUNDARY}\r\nContent-Type: image/jpeg\r\nContent-Length: ${9 * 1024 * 1024}\r\n\r\n`, 'latin1'), Buffer.alloc(4)]);
    const stream = Buffer.concat([Buffer.from('preamble\r\n', 'latin1'), oversized, part(JPEG)]);
    expect(new FrameReader().push(new Uint8Array(stream))).toHaveLength(1);
  });

  it('never keeps more than a part that is still arriving', () => {
    const reader = new FrameReader();
    reader.push(new Uint8Array(Buffer.from('nonsense with no boundary at all, over and over. '.repeat(500), 'latin1')));
    // Garbage without a boundary is dropped instead of piling up in memory.
    expect((reader as unknown as { buffer: Uint8Array }).buffer.length).toBeLessThanOrEqual(part(JPEG).length);
  });
});
