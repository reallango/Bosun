/**
 * The byte relay: one readable side (host A's download) into one writable side (host B's upload), hashing every byte
 * as it passes. Nothing is buffered beyond a stream's own high-water mark, so a 2 GiB file uses the same memory as a
 * 2 KiB one. Backpressure is honoured in both directions and an abort tears both sides down.
 */
import { createHash } from 'crypto';
import type { Readable, Writable } from 'stream';
import { TransferCancelled } from './types';

export interface RelayOptions {
  signal?: AbortSignal;
  /** Refuse a stream that carries more bytes than this. */
  maxBytes?: number;
  /** The size the caller expects; a short or long stream is an error. */
  expectedBytes?: number | null;
  /** Called after every chunk with the chunk length and the total so far. */
  onProgress?: (chunkBytes: number, totalBytes: number) => void;
}

export interface RelayResult {
  bytes: number;
  sha256: string;
}

function asBuffer(chunk: unknown): Buffer {
  if (Buffer.isBuffer(chunk)) return chunk;
  if (typeof chunk === 'string') return Buffer.from(chunk);
  if (chunk instanceof Uint8Array) return Buffer.from(chunk.buffer, chunk.byteOffset, chunk.byteLength);
  return Buffer.from(String(chunk));
}

/** Wait for the sink to accept more bytes; reject if either side fails or the caller aborts. */
function waitForDrain(source: Readable, sink: Writable, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    const cleanup = () => {
      sink.off('drain', onDrain);
      sink.off('error', onError);
      sink.off('close', onClose);
      source.off('error', onSourceError);
      signal?.removeEventListener('abort', onAbort);
    };
    const onDrain = () => { cleanup(); resolve(); };
    const onError = (err: Error) => { cleanup(); reject(err); };
    const onClose = () => { cleanup(); reject(new Error('the destination stream closed before the bytes were accepted')); };
    const onSourceError = (err: Error) => { cleanup(); reject(err); };
    const onAbort = () => { cleanup(); reject(new TransferCancelled()); };
    sink.once('drain', onDrain);
    sink.once('error', onError);
    sink.once('close', onClose);
    source.once('error', onSourceError);
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}

export async function relayStream(source: Readable, sink: Writable, opts: RelayOptions = {}): Promise<RelayResult> {
  const hash = createHash('sha256');
  let bytes = 0;
  let aborted = false;
  const signal = opts.signal;

  const onAbort = () => {
    aborted = true;
    try { source.destroy(); } catch { /* already gone */ }
    try { sink.destroy(); } catch { /* already gone */ }
  };
  if (signal) {
    if (signal.aborted) throw new TransferCancelled();
    signal.addEventListener('abort', onAbort, { once: true });
  }

  try {
    try {
      for await (const raw of source) {
        if (aborted) throw new TransferCancelled();
        const chunk = asBuffer(raw);
        if (!chunk.length) continue;
        bytes += chunk.length;
        if (opts.expectedBytes !== undefined && opts.expectedBytes !== null && bytes > opts.expectedBytes) {
          throw new Error(`the source sent more than the ${opts.expectedBytes} bytes the manifest declared`);
        }
        if (opts.maxBytes !== undefined && bytes > opts.maxBytes) {
          throw new Error(`the file is larger than the ${opts.maxBytes} byte limit`);
        }
        hash.update(chunk);
        opts.onProgress?.(chunk.length, bytes);
        let accepted: boolean;
        try {
          accepted = sink.write(chunk);
        } catch (err) {
          if (aborted || signal?.aborted) throw new TransferCancelled();
          throw err;
        }
        if (!accepted) await waitForDrain(source, sink, signal);
        if (aborted) throw new TransferCancelled();
      }
    } catch (err) {
      if (aborted || signal?.aborted) throw new TransferCancelled();
      throw err;
    }
    if (aborted || signal?.aborted) throw new TransferCancelled();
    if (opts.expectedBytes !== undefined && opts.expectedBytes !== null && bytes !== opts.expectedBytes) {
      throw new Error(`the source sent ${bytes} of the ${opts.expectedBytes} bytes the manifest declared`);
    }
    return { bytes, sha256: hash.digest('hex') };
  } finally {
    signal?.removeEventListener('abort', onAbort);
  }
}
