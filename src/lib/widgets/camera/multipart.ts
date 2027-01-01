/**
 * The `multipart/x-mixed-replace` framing the live view uses: one part per picture, and nothing else in the body. Bosun
 * writes the boundary and the type itself (both from the bytes it validated), so a browser can replace the image as
 * parts arrive without a script, a WebSocket or a plugin.
 */

export const FRAME_BOUNDARY = 'bosunframe';

export function liveContentType(boundary = FRAME_BOUNDARY): string {
  return `multipart/x-mixed-replace; boundary=${boundary}`;
}

/** One part: the boundary line, the type, the exact length and the bytes (a length the browser can rely on). */
export function framePart(frame: { bytes: Buffer; type: string }, boundary = FRAME_BOUNDARY): Buffer {
  const head = Buffer.from(`--${boundary}\r\nContent-Type: ${frame.type}\r\nContent-Length: ${frame.bytes.length}\r\n\r\n`, 'utf8');
  return Buffer.concat([head, frame.bytes, Buffer.from('\r\n', 'utf8')]);
}
