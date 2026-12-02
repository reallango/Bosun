import { describe, expect, it } from 'vitest';
import type { LoadedSpec, ScriptResult } from '@/lib/widgets/runtime/execute';
import { SnapshotDriver, type SnapshotRunner } from './snapshot-driver';
import { textToVkEvents } from './vk';
import type { DisplayEndpoint } from './endpoint';

const loaded = {} as LoadedSpec;
const endpoint: DisplayEndpoint = {
  protocol: 'snapshot', widgetType: 'vm', actionId: 'console',
  screenshot: 'console_screenshot', input: 'console_input', targetParam: 'id',
};

function result(stdout: string, success = true, error: string | null = null): ScriptResult {
  return {
    stdout, stderr: error ?? '', exitCode: success ? 0 : 1, timedOut: false, success,
    protocol: { steps: [], progress: null, done: null, error, lines: [] },
  };
}

function frame(width = 2, height = 1, screenWidth = width, screenHeight = height): string {
  const pixels = Buffer.alloc(width * height * 2);
  return [
    `width=${width}`, `height=${height}`, `screen_width=${screenWidth}`, `screen_height=${screenHeight}`,
    'format=rgb565', 'endian=le', `data=${pixels.toString('base64')}`,
  ].join('\n');
}

function driver(runner: SnapshotRunner, sleep?: (ms: number) => Promise<void>): SnapshotDriver {
  return new SnapshotDriver({ serverId: 'srv-1', vmId: 'vm-1', endpoint, loaded, runner, sleep });
}

describe('SnapshotDriver screenshot', () => {
  it('runs the screenshot script with the target id and the requested width', async () => {
    const calls: { script: string; args: Record<string, unknown> }[] = [];
    const d = driver(async (script, args) => { calls.push({ script, args }); return result(frame(2, 1)); });
    const shot = await d.screenshot(2);
    expect(calls).toEqual([{ script: 'console_screenshot', args: { id: 'vm-1', width: '2' } }]);
    expect(shot).toMatchObject({ width: 2, height: 1, screenWidth: 2, screenHeight: 1 });
  });

  it('retries a 32775 answer a few times before succeeding', async () => {
    let attempts = 0;
    const slept: number[] = [];
    const d = driver(async () => {
      attempts += 1;
      return attempts < 3
        ? result('', false, 'Hyper-V did not return a thumbnail (code 32775); the VM may still be starting.')
        : result(frame(2, 1));
    }, async ms => { slept.push(ms); });
    const shot = await d.screenshot();
    expect(shot.width).toBe(2);
    expect(attempts).toBe(3);
    expect(slept).toEqual([500, 500]);
  });

  it('does not retry an ordinary error', async () => {
    let attempts = 0;
    const d = driver(async () => { attempts += 1; return result('', false, 'Access denied (32769)'); });
    await expect(d.screenshot()).rejects.toThrow(/Access denied/);
    expect(attempts).toBe(1);
  });

  it('rejects a frame with the wrong byte count', async () => {
    const d = driver(async () => result(frame(2, 1).replace(/data=.*/, 'data=AAAA')));
    await expect(d.screenshot()).rejects.toThrow(/bytes/);
  });
});

describe('SnapshotDriver input', () => {
  it('types text as VK events, never TypeText', async () => {
    const calls: Record<string, unknown>[] = [];
    const d = driver(async (_script, args) => { calls.push(args); return result('DONE Pressed keys.'); });
    await d.type('Hello');
    expect(calls).toHaveLength(1);
    expect(calls[0]).toMatchObject({ id: 'vm-1', action: 'keyseq' });
    expect(JSON.parse(String(calls[0].events))).toEqual(textToVkEvents('Hello'));
  });

  it('chunks a long text into several keyseq calls', async () => {
    const calls: Record<string, unknown>[] = [];
    const d = driver(async (_script, args) => { calls.push(args); return result('DONE Pressed keys.'); });
    await d.type('abcdefghij'.repeat(20));
    expect(calls.length).toBeGreaterThan(1);
    const events = calls.flatMap(call => JSON.parse(String(call.events)) as unknown[]);
    expect(events).toEqual(textToVkEvents('abcdefghij'.repeat(20)));
  });

  it('maps other key combinations to VK press/release events', async () => {
    const calls: Record<string, unknown>[] = [];
    const d = driver(async (_script, args) => { calls.push(args); return result('DONE Pressed keys.'); });
    await d.key('ctrl+c');
    expect(calls[0]).toMatchObject({ id: 'vm-1', action: 'keyseq' });
    expect(JSON.parse(String(calls[0].events))).toEqual([
      { vk: 0x11, down: true }, { vk: 0x43, down: true }, { vk: 0x43, down: false }, { vk: 0x11, down: false },
    ]);
  });

  it.each(['ctrl+alt+delete', 'ctrl+alt+del', 'control+alt+delete'])('routes %s to the dedicated Ctrl+Alt+Del action', async keys => {
    const calls: Record<string, unknown>[] = [];
    const d = driver(async (_script, args) => { calls.push(args); return result('DONE Sent Ctrl+Alt+Del.'); });
    await d.key(keys);
    expect(calls).toEqual([{ id: 'vm-1', action: 'ctrl-alt-del' }]);
  });

  it('scales a click from the downscaled screenshot back to the guest size', async () => {
    const calls: Record<string, unknown>[] = [];
    const d = driver(async (_script, args) => {
      calls.push(args);
      return calls.length === 1 ? result(frame(2, 1, 4, 2)) : result('DONE Clicked.');
    });
    await d.screenshot(2);
    await d.click(1, 0, 'left', false);
    expect(calls[1]).toEqual({ id: 'vm-1', action: 'click', x: '2', y: '0', button: 'left', double: 'false' });
  });

  it('passes move, scroll and raw VK events to the input script', async () => {
    const calls: Record<string, unknown>[] = [];
    const d = driver(async (_script, args) => { calls.push(args); return result('DONE'); });
    await d.move(3, 4);
    await d.scroll(3, 4, -2);
    await d.vk(65, true);
    await d.ctrlAltDel();
    expect(calls).toEqual([
      { id: 'vm-1', action: 'move', x: '3', y: '4' },
      { id: 'vm-1', action: 'scroll', x: '3', y: '4', dy: '-2' },
      { id: 'vm-1', action: 'vk', vk: '65', down: 'true' },
      { id: 'vm-1', action: 'ctrl-alt-del' },
    ]);
  });

  it('surfaces the clear missing-integration-services error from the script', async () => {
    const d = driver(async () => result('', false, 'mouse input needs Hyper-V integration services in the guest'));
    await expect(d.click(1, 1)).rejects.toThrow('mouse input needs Hyper-V integration services in the guest');
  });
});
