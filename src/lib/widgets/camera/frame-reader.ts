/**
 * Reading the live stream in the page: the browser cannot replace an `<img>` fed by `multipart/x-mixed-replace` any
 * more, so the view reads the response with `fetch` and turns every part into an object URL of its own. This parser
 * turns the bytes of that response into frames; it takes a chunk split anywhere (even inside a boundary or a header
 * line), and it never holds more than one frame.
 *
 * Only what Bosun itself writes is accepted: the boundary line, `Content-Type: image/...` and a `Content-Length` that
 * matches the bytes that follow. Anything else is skipped up to the next boundary instead of being shown.
 */
import { FRAME_BOUNDARY } from '@/lib/widgets/camera/multipart';

export interface ParsedFrame {
  type: string;
  bytes: Uint8Array;
}

const MAX_HEADER = 1024;
const MAX_FRAME = 3 * 1024 * 1024;
const IMAGE_TYPES = new Set(['image/jpeg', 'image/png', 'image/webp']);
const HEADER_END = new TextEncoder().encode('\r\n\r\n');

export class FrameReader {
  private readonly boundary: Uint8Array;
  private buffer: Uint8Array = new Uint8Array(0);
  /** Where the next part starts: after the `\r\n` that closes the previous one. */
  private frames = 0;

  constructor(boundary: string = FRAME_BOUNDARY) {
    this.boundary = new TextEncoder().encode(`--${boundary}\r\n`);
  }

  get count(): number {
    return this.frames;
  }

  /** Add a chunk and get back every frame it completed. */
  push(chunk: Uint8Array): ParsedFrame[] {
    this.buffer = concat(this.buffer, chunk);
    const out: ParsedFrame[] = [];
    for (;;) {
      const step = this.next();
      if (step.kind === 'wait') return out;
      if (step.kind === 'skip') continue;
      out.push(step.frame);
      this.frames += 1;
    }
  }

  /** One step from the head of the buffer: a frame, a part to drop, or a need for more bytes. */
  private next(): { kind: 'frame'; frame: ParsedFrame } | { kind: 'skip' } | { kind: 'wait' } {
    const at = indexOf(this.buffer, this.boundary);
    if (at < 0) {
      // Nothing valid yet: keep only enough to see a boundary split across two chunks.
      if (this.buffer.length > this.boundary.length) this.buffer = this.buffer.slice(this.buffer.length - this.boundary.length);
      return { kind: 'wait' };
    }
    if (at > 0) this.buffer = this.buffer.slice(at);
    const headerEnd = indexOf(this.buffer, HEADER_END);
    if (headerEnd < 0) {
      if (this.buffer.length > MAX_HEADER + this.boundary.length) this.buffer = new Uint8Array(0);
      return { kind: 'wait' };
    }
    const head = new TextDecoder().decode(this.buffer.slice(this.boundary.length, headerEnd));
    const type = /content-type:\s*([^\r\n]+)/i.exec(head)?.[1]?.trim().toLowerCase() ?? '';
    const length = Number(/content-length:\s*(\d+)/i.exec(head)?.[1] ?? NaN);
    const start = headerEnd + 4;
    // A part Bosun would never write is dropped up to its own boundary; a part larger than a frame is not a picture.
    if (!IMAGE_TYPES.has(type) || !Number.isSafeInteger(length) || length <= 0 || length > MAX_FRAME) {
      this.buffer = this.buffer.slice(start);
      return { kind: 'skip' };
    }
    if (this.buffer.length < start + length + 2) return { kind: 'wait' };
    const bytes = this.buffer.slice(start, start + length);
    this.buffer = this.buffer.slice(start + length + 2);
    return { kind: 'frame', frame: { type, bytes } };
  }
}

function concat(a: Uint8Array, b: Uint8Array): Uint8Array {
  if (!a.length) return b;
  const out = new Uint8Array(a.length + b.length);
  out.set(a, 0);
  out.set(b, a.length);
  return out;
}

function indexOf(haystack: Uint8Array, needle: Uint8Array): number {
  const last = haystack.length - needle.length;
  for (let i = 0; i <= last; i += 1) {
    let match = true;
    for (let j = 0; j < needle.length; j += 1) {
      if (haystack[i + j] !== needle[j]) { match = false; break; }
    }
    if (match) return i;
  }
  return -1;
}
