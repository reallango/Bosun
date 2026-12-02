/**
 * A polled display provider's frame format. The package script prints `width`, `height`, `screen_width`,
 * `screen_height`, `format=rgb565`, `endian=le|be` and `data=<base64 raw pixels>`. Core turns the raw pixels into a
 * PNG here, so a provider never has to encode an image on the host.
 */
import { PNG } from 'pngjs';
import type { Screenshot } from './rfb';

export interface SnapshotFrame {
  width: number;
  height: number;
  /** The guest's native size before any width cap; click coordinates scale back to this. */
  screenWidth: number;
  screenHeight: number;
  /** Raw RGB565 pixels, two bytes per pixel. */
  pixels: Buffer;
  endian: 'le' | 'be';
}

export type SnapshotFrameResult = { ok: true; value: SnapshotFrame } | { ok: false; error: string };

/** Parse the key=value output of a snapshot screenshot script. */
export function parseSnapshotFrame(stdout: string): SnapshotFrameResult {
  const fields: Record<string, string> = {};
  for (const raw of String(stdout).split(/\r?\n/)) {
    const line = raw.trim();
    if (!line) continue;
    const err = /^ERROR:\s*(.*)$/i.exec(line);
    if (err) return { ok: false, error: err[1] || 'the screenshot script failed' };
    const m = /^([a-zA-Z][a-zA-Z0-9_]*)=(.*)$/.exec(line);
    if (m) fields[m[1].toLowerCase()] = m[2];
  }
  const width = Number(fields.width);
  const height = Number(fields.height);
  if (!Number.isInteger(width) || width < 1 || width > 8192 || !Number.isInteger(height) || height < 1 || height > 8192) {
    return { ok: false, error: 'The screenshot script did not report a valid width and height.' };
  }
  const format = (fields.format || 'rgb565').toLowerCase();
  if (format !== 'rgb565') return { ok: false, error: `The screenshot format "${format}" is not supported.` };
  const endian = (fields.endian || 'le').toLowerCase();
  if (endian !== 'le' && endian !== 'be') return { ok: false, error: 'The screenshot byte order must be le or be.' };
  const data = (fields.data || '').replace(/\s+/g, '');
  if (!data) return { ok: false, error: 'The screenshot script did not return image data.' };
  if (!/^[A-Za-z0-9+/]*={0,2}$/.test(data) || data.length % 4 !== 0) {
    return { ok: false, error: 'The screenshot data is not valid base64.' };
  }
  let pixels = Buffer.from(data, 'base64');
  const expected = width * height * 2;
  // Server 2025 prefixes GetVirtualSystemThumbnailImage pixels with a 4-byte big-endian total length.
  if (pixels.length === expected + 4) pixels = pixels.subarray(4);
  if (pixels.length !== expected) {
    return { ok: false, error: `The screenshot data is ${pixels.length} bytes; ${width}x${height} RGB565 needs ${expected}.` };
  }
  const screenWidth = Number(fields.screen_width);
  const screenHeight = Number(fields.screen_height);
  return {
    ok: true,
    value: {
      width, height, pixels, endian,
      screenWidth: Number.isInteger(screenWidth) && screenWidth > 0 ? screenWidth : width,
      screenHeight: Number.isInteger(screenHeight) && screenHeight > 0 ? screenHeight : height,
    },
  };
}

function channel(value: number, max: number): number {
  return Math.round((value * 255) / max);
}

/** RGB565 -> RGBA, optionally downscaled with nearest-neighbour sampling to `maxWidth`. */
export function rgb565ToPng(frame: SnapshotFrame, maxWidth?: number): Screenshot {
  const outW = maxWidth && maxWidth > 0 && maxWidth < frame.width ? Math.round(maxWidth) : frame.width;
  const outH = outW === frame.width ? frame.height : Math.max(1, Math.round((frame.height * outW) / frame.width));
  const data = Buffer.alloc(outW * outH * 4);
  for (let y = 0; y < outH; y++) {
    const sy = Math.min(frame.height - 1, Math.floor((y * frame.height) / outH));
    for (let x = 0; x < outW; x++) {
      const sx = Math.min(frame.width - 1, Math.floor((x * frame.width) / outW));
      const off = (sy * frame.width + sx) * 2;
      const v = frame.endian === 'be' ? frame.pixels.readUInt16BE(off) : frame.pixels.readUInt16LE(off);
      const r = channel((v >> 11) & 0x1f, 31);
      const g = channel((v >> 5) & 0x3f, 63);
      const b = channel(v & 0x1f, 31);
      const at = (y * outW + x) * 4;
      data[at] = r; data[at + 1] = g; data[at + 2] = b; data[at + 3] = 255;
    }
  }
  return {
    png: PNG.sync.write({ width: outW, height: outH, data }),
    width: outW,
    height: outH,
    screenWidth: frame.screenWidth,
    screenHeight: frame.screenHeight,
  };
}

/** A 32775 (invalid state) answer from GetVirtualSystemThumbnailImage is transient while the guest starts. */
export function isRetryableThumbnailError(message: string): boolean {
  return /\b32775\b/.test(message) || /invalid state for this operation/i.test(message);
}
