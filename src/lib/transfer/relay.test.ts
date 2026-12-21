import { createHash } from 'crypto';
import { PassThrough, Readable, Writable } from 'stream';
import { describe, expect, it } from 'vitest';
import { relayStream } from './relay';
import { TransferCancelled } from './types';

describe('the byte relay', () => {
  it('hashes the bytes it forwards and honours backpressure', async () => {
    const chunks = Array.from({ length: 20 }, (_, i) => Buffer.alloc(32 * 1024, i));
    let produced = 0;
    let consumed = 0;
    let maxGap = 0;
    const source = Readable.from((async function* () {
      for (const chunk of chunks) {
        produced += 1;
        yield chunk;
      }
    })());
    const sink = new Writable({
      highWaterMark: 1,
      write: (chunk: Buffer, _enc, cb) => {
        consumed += 1;
        maxGap = Math.max(maxGap, produced - consumed);
        setTimeout(cb, 1);
      },
    });
    const result = await relayStream(source, sink);
    expect(result.bytes).toBe(chunks.length * 32 * 1024);
    const expected = createHash('sha256');
    for (const chunk of chunks) expected.update(chunk);
    expect(result.sha256).toBe(expected.digest('hex'));
    expect(consumed).toBe(chunks.length);
    expect(maxGap).toBeLessThanOrEqual(2);
  });

  it('relays a 2 GiB stream with a counting source and no large buffers', async () => {
    const chunk = Buffer.alloc(1024 * 1024, 0x5a);
    const count = 2048; // exactly 2 GiB
    let sent = 0;
    const source = Readable.from((async function* () {
      for (let i = 0; i < count; i++) {
        sent += chunk.length;
        yield chunk;
      }
    })());
    let received = 0;
    const sink = new Writable({
      highWaterMark: 1024 * 1024,
      write: (data: Buffer, _enc, cb) => {
        received += data.length;
        cb();
      },
    });
    const expected = createHash('sha256');
    for (let i = 0; i < count; i++) expected.update(chunk);
    const result = await relayStream(source, sink);
    expect(sent).toBe(2 * 1024 * 1024 * 1024);
    expect(received).toBe(2 * 1024 * 1024 * 1024);
    expect(result.bytes).toBe(2 * 1024 * 1024 * 1024);
    expect(result.sha256).toBe(expected.digest('hex'));
  }, 30_000);

  it('propagates an abort to both streams', async () => {
    const source = new PassThrough();
    const sink = new PassThrough();
    const controller = new AbortController();
    const promise = relayStream(source, sink, { signal: controller.signal });
    source.write(Buffer.alloc(1024));
    await new Promise(resolve => setTimeout(resolve, 5));
    controller.abort();
    await expect(promise).rejects.toBeInstanceOf(TransferCancelled);
    expect(source.destroyed).toBe(true);
    expect(sink.destroyed).toBe(true);
  });

  it('rejects a stream that ends short of the declared size', async () => {
    const source = Readable.from([Buffer.from('12345')]);
    const sink = new Writable({ write: (_chunk, _enc, cb) => cb() });
    await expect(relayStream(source, sink, { expectedBytes: 10 })).rejects.toThrow('5 of the 10 bytes');
  });

  it('rejects a sink error in the middle of the file', async () => {
    const source = Readable.from([Buffer.from('12345'), Buffer.from('67890')]);
    let written = 0;
    const sink = new Writable({
      write: (_chunk, _enc, cb) => {
        written += 1;
        if (written === 2) cb(new Error('destination closed'));
        else cb();
      },
    });
    await expect(relayStream(source, sink)).rejects.toThrow('destination closed');
  });
});
