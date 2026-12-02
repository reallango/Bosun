import { describe, expect, it } from 'vitest';
import { PNG } from 'pngjs';
import { isRetryableThumbnailError, parseSnapshotFrame, rgb565ToPng } from './snapshot';

function frame(width: number, height: number, pixels: Buffer, extra = ''): string {
  return [
    `width=${width}`,
    `height=${height}`,
    `screen_width=${width}`,
    `screen_height=${height}`,
    'format=rgb565',
    'endian=le',
    ...(extra ? [extra] : []),
    `data=${pixels.toString('base64')}`,
  ].join('\n');
}

function rgba(png: Buffer, x: number, y: number, width: number): number[] {
  const image = PNG.sync.read(png);
  const at = (y * width + x) * 4;
  return [image.data[at], image.data[at + 1], image.data[at + 2], image.data[at + 3]];
}

describe('parseSnapshotFrame', () => {
  it('reads the key=value frame output and its native size', () => {
    const pixels = Buffer.from([0x00, 0xf8, 0xe0, 0x07, 0x1f, 0x00, 0xff, 0xff]);
    const r = parseSnapshotFrame(frame(2, 2, pixels).replace('screen_width=2', 'screen_width=4').replace('screen_height=2', 'screen_height=3'));
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    expect(r.value.width).toBe(2);
    expect(r.value.height).toBe(2);
    expect(r.value.screenWidth).toBe(4);
    expect(r.value.screenHeight).toBe(3);
    expect(r.value.endian).toBe('le');
  });

  it('strips the 4-byte big-endian ImageData length header', () => {
    const pixels = Buffer.from([0x00, 0xf8, 0xe0, 0x07, 0x1f, 0x00, 0xff, 0xff]);
    const header = Buffer.alloc(4);
    header.writeUInt32BE(pixels.length + 4);
    const r = parseSnapshotFrame(frame(2, 2, Buffer.concat([header, pixels])));
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    expect(r.value.pixels).toEqual(pixels);
  });

  it('rejects a bad size, format, byte order and truncated data', () => {
    const pixels = Buffer.alloc(8);
    expect(parseSnapshotFrame('width=2\nheight=2\nformat=rgb565\ndata=AAAA').ok).toBe(false);
    expect(parseSnapshotFrame(frame(2, 2, pixels).replace('format=rgb565', 'format=bgra')).ok).toBe(false);
    expect(parseSnapshotFrame(frame(2, 2, pixels).replace('endian=le', 'endian=middle')).ok).toBe(false);
    expect(parseSnapshotFrame(frame(2, 2, Buffer.alloc(6))).ok).toBe(false);
    expect(parseSnapshotFrame('ERROR: the VM is not running').ok).toBe(false);
    expect(parseSnapshotFrame(frame(2, 2, pixels).replace(/data=.*/, 'data=!!!!')).ok).toBe(false);
  });
});

describe('rgb565ToPng', () => {
  it('converts known RGB565 pixels to RGBA', () => {
    // Little-endian RGB565: red, green, blue, white.
    const pixels = Buffer.from([0x00, 0xf8, 0xe0, 0x07, 0x1f, 0x00, 0xff, 0xff]);
    const r = parseSnapshotFrame(frame(4, 1, pixels));
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    const shot = rgb565ToPng(r.value);
    expect(shot.width).toBe(4);
    expect(shot.height).toBe(1);
    expect(rgba(shot.png, 0, 0, 4)).toEqual([255, 0, 0, 255]);
    expect(rgba(shot.png, 1, 0, 4)).toEqual([0, 255, 0, 255]);
    expect(rgba(shot.png, 2, 0, 4)).toEqual([0, 0, 255, 255]);
    expect(rgba(shot.png, 3, 0, 4)).toEqual([255, 255, 255, 255]);
  });

  it('reads big-endian data and downscales to maxWidth while keeping the native size', () => {
    const pixels = Buffer.from([0xf8, 0x00, 0x07, 0xe0]);
    const r = parseSnapshotFrame(frame(2, 1, pixels).replace('endian=le', 'endian=be'));
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    const shot = rgb565ToPng(r.value, 1);
    expect(shot.width).toBe(1);
    expect(shot.height).toBe(1);
    expect(shot.screenWidth).toBe(2);
    expect(rgba(shot.png, 0, 0, 1)).toEqual([255, 0, 0, 255]);
  });

  it('rounds the 5/6-bit channels to 8 bits', () => {
    const pixels = Buffer.from([0x10, 0x84]); // 0x8410: r=16, g=32, b=16
    const r = parseSnapshotFrame(frame(1, 1, pixels));
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    expect(rgba(rgb565ToPng(r.value).png, 0, 0, 1)).toEqual([132, 130, 132, 255]);
  });
});

describe('isRetryableThumbnailError', () => {
  it('recognises the transient 32775 / invalid-state answers', () => {
    expect(isRetryableThumbnailError('Hyper-V did not return a thumbnail (code 32775)')).toBe(true);
    expect(isRetryableThumbnailError('Invalid state for this operation')).toBe(true);
    expect(isRetryableThumbnailError('Access denied (32769)')).toBe(false);
  });
});
