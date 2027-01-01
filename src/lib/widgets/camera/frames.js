'use strict';

/**
 * The frame protocol of a widget camera (level 36), in plain CommonJS so the poller and the web process share it.
 *
 * A package camera script writes frames on stdout:
 *
 *   BOSUN-FRAME <byte length> <image/jpeg|image/png|image/webp>\n<exactly that many bytes>
 *
 * Host output is untrusted: a frame is only accepted when the bytes really are a JPEG, PNG or WebP picture that the
 * declared type names, and its size is within the limit. Anything else (a short or long body, plain text, an HTML page,
 * a huge frame) is dropped and the parser looks for the next header. Core always sets the Content-Type it sniffed
 * itself, so a script cannot make Bosun answer as text/html.
 */

/** The largest frame Bosun accepts (and forwards to a viewer): 3 MB. */
const MAX_FRAME_BYTES = 3 * 1024 * 1024;
/** A header line is short; a longer one is not a header. */
const MAX_HEADER_BYTES = 128;

const HEADER_PREFIX = 'BOSUN-FRAME ';
const IMAGE_TYPES = ['image/jpeg', 'image/png', 'image/webp'];

/**
 * The MIME type the magic bytes of `buf` name, or null when it is not a complete JPEG, PNG or WebP picture.
 * The end of the file is checked too, so a picture that was cut short (a script that died halfway through a frame, or
 * a declared length that is too small) is never shown as if it were a whole one.
 * @param {Buffer} buf
 * @returns {'image/jpeg' | 'image/png' | 'image/webp' | null}
 */
function imageTypeOf(buf) {
  if (!Buffer.isBuffer(buf)) return null;
  if (buf.length >= 4 && buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff
    && buf[buf.length - 2] === 0xff && buf[buf.length - 1] === 0xd9) return 'image/jpeg';
  if (buf.length >= 20 && buf[0] === 0x89 && buf[1] === 0x50 && buf[2] === 0x4e && buf[3] === 0x47
    && buf[4] === 0x0d && buf[5] === 0x0a && buf[6] === 0x1a && buf[7] === 0x0a
    && buf.toString('latin1', buf.length - 8, buf.length - 4) === 'IEND') return 'image/png';
  if (buf.length >= 20 && buf.toString('latin1', 0, 4) === 'RIFF' && buf.toString('latin1', 8, 12) === 'WEBP'
    && buf.readUInt32LE(4) === buf.length - 8) return 'image/webp';
  return null;
}

/** The file extension of an accepted frame type (`jpg`, `png`, `webp`), for the store's file names. */
function extensionOf(type) {
  if (type === 'image/jpeg') return 'jpg';
  if (type === 'image/png') return 'png';
  if (type === 'image/webp') return 'webp';
  return null;
}

/** The header line a frame of `type` and `length` bytes starts with. Scripts and tests write it. */
function frameHeader(length, type) {
  return Buffer.from(`${HEADER_PREFIX}${length} ${type}\n`, 'latin1');
}

/** One complete frame as Bosun keeps and sends it: `{ bytes, type }`. */
/** @typedef {{ bytes: Buffer, type: string }} Frame */

class FrameParser {
  /** @param {{ maxBytes?: number }} [opts] */
  constructor(opts = {}) {
    this.maxBytes = Number.isFinite(opts.maxBytes) && opts.maxBytes > 0 ? Math.floor(opts.maxBytes) : MAX_FRAME_BYTES;
    /** @type {Buffer} */
    this.buf = Buffer.alloc(0);
    /** The header seen, waiting for its declared body. */
    this.pending = null;
    /** Body bytes of a refused frame still to throw away (never held in memory). */
    this.skip = 0;
    /** Counters for diagnostics. They never hold host text. */
    this.stats = { frames: 0, junk: 0, badHeader: 0, oversize: 0, notImage: 0, mismatch: 0 };
  }

  /** Drop everything held (the caller stopped reading frames). */
  reset() {
    this.buf = Buffer.alloc(0);
    this.pending = null;
    this.skip = 0;
  }

  /**
   * Feed bytes from the host. Returns the complete, valid frames this chunk finished, in order.
   * @param {Buffer | string} chunk
   * @returns {Frame[]}
   */
  push(chunk) {
    let add = Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk), 'latin1');
    /** @type {Frame[]} */
    const out = [];
    // A body that is refused (too large, or a type we do not take) is counted down and thrown away as it arrives, so a
    // flood of huge frames cannot grow Bosun's memory.
    if (this.skip > 0) {
      const n = Math.min(this.skip, add.length);
      this.skip -= n;
      add = add.subarray(n);
    }
    if (add.length) this.buf = this.buf.length ? Buffer.concat([this.buf, add]) : add;
    for (;;) {
      if (this.skip > 0) {
        const n = Math.min(this.skip, this.buf.length);
        this.skip -= n;
        this.buf = this.buf.subarray(n);
        if (this.skip > 0) return out;
      }
      if (!this.pending) {
        const start = this.buf.indexOf(HEADER_PREFIX, 0, 'latin1');
        if (start < 0) {
          // Keep a tail that could still be the beginning of a header; the rest is not ours.
          const keep = Math.min(this.buf.length, HEADER_PREFIX.length - 1);
          const drop = this.buf.length - keep;
          if (drop > 0) { this.stats.junk += drop; this.buf = this.buf.subarray(drop); }
          return out;
        }
        if (start > 0) { this.stats.junk += start; this.buf = this.buf.subarray(start); }
        const nl = this.buf.indexOf(0x0a);
        if (nl < 0) {
          if (this.buf.length > MAX_HEADER_BYTES) { this.stats.badHeader += 1; this.buf = this.buf.subarray(1); continue; }
          return out;
        }
        if (nl > MAX_HEADER_BYTES) { this.stats.badHeader += 1; this.buf = this.buf.subarray(nl + 1); continue; }
        const line = this.buf.toString('latin1', 0, nl);
        this.buf = this.buf.subarray(nl + 1);
        const m = /^BOSUN-FRAME (\d{1,9}) ([a-z]+\/[a-z0-9.+-]+)$/.exec(line);
        if (!m) { this.stats.badHeader += 1; continue; }
        const length = Number(m[1]);
        const type = m[2].toLowerCase();
        if (!Number.isSafeInteger(length) || length <= 0 || !IMAGE_TYPES.includes(type)) {
          this.stats.badHeader += 1;
          // A body we cannot honour is skipped, never buffered: the next header is then found again.
          if (length > 0) this.skip += length;
          continue;
        }
        if (length > this.maxBytes) {
          this.stats.oversize += 1;
          this.skip += length;
          continue;
        }
        this.pending = { length, type };
        continue;
      }
      const { length, type } = this.pending;
      if (this.buf.length < length) return out;
      const body = this.buf.subarray(0, length);
      this.buf = this.buf.subarray(length);
      this.pending = null;
      const sniffed = imageTypeOf(body);
      if (!sniffed) { this.stats.notImage += 1; continue; }
      if (sniffed !== type) { this.stats.mismatch += 1; continue; }
      this.stats.frames += 1;
      out.push({ bytes: Buffer.from(body), type: sniffed });
    }
  }
}

/**
 * The response headers for one frame: Bosun's own type, never the script's text, and nothing that a picture could use
 * to load or run anything else.
 * @param {string} type
 * @returns {Record<string, string>}
 */
function frameHeaders(type) {
  return {
    'Content-Type': IMAGE_TYPES.includes(type) ? type : 'application/octet-stream',
    'X-Content-Type-Options': 'nosniff',
    'Content-Security-Policy': "default-src 'none'; img-src 'none'; style-src 'none'; script-src 'none'; sandbox",
  };
}

module.exports = {
  MAX_FRAME_BYTES, MAX_HEADER_BYTES, HEADER_PREFIX, IMAGE_TYPES,
  imageTypeOf, extensionOf, frameHeader, frameHeaders, FrameParser,
};
