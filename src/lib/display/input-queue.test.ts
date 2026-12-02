import { afterEach, describe, expect, it } from 'vitest';
import { resetDisplayInputQueuesForTests, serializeDisplayInput } from './input-queue';

afterEach(() => resetDisplayInputQueuesForTests());

describe('display input queue', () => {
  it('runs one session in strict order even when an earlier action is slow', async () => {
    const order: string[] = [];
    const slow = serializeDisplayInput('sess-1', async () => {
      await new Promise(resolve => setTimeout(resolve, 20));
      order.push('down');
    });
    const fast = serializeDisplayInput('sess-1', async () => { order.push('up'); });
    await Promise.all([slow, fast]);
    expect(order).toEqual(['down', 'up']);
  });

  it('keeps different sessions independent', async () => {
    const order: string[] = [];
    const a = serializeDisplayInput('sess-a', async () => {
      await new Promise(resolve => setTimeout(resolve, 20));
      order.push('a');
    });
    const b = serializeDisplayInput('sess-b', async () => { order.push('b'); });
    await Promise.all([a, b]);
    expect(order).toEqual(['b', 'a']);
  });

  it('keeps order through a fake driver that delays calls randomly', async () => {
    const seen: number[] = [];
    const fakeDriver = {
      keyseq: async (events: { vk: number; down: boolean }[]) => {
        await new Promise(resolve => setTimeout(resolve, Math.floor(Math.random() * 20)));
        seen.push(events[0].vk);
      },
    };
    await Promise.all(Array.from({ length: 20 }, (_, i) =>
      serializeDisplayInput('sess-random', () => fakeDriver.keyseq([{ vk: i + 1, down: true }])),
    ));
    expect(seen).toEqual(Array.from({ length: 20 }, (_, i) => i + 1));
  });

  it('continues after a failed action', async () => {
    const order: string[] = [];
    await expect(serializeDisplayInput('sess-1', async () => { throw new Error('down failed'); })).rejects.toThrow('down failed');
    await serializeDisplayInput('sess-1', async () => { order.push('next'); });
    expect(order).toEqual(['next']);
  });
});
