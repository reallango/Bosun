/**
 * The host side of a camera: what Bosun sends the script (`interval_ms`, `count` and the settings, never anything a
 * caller chose), and what happens when a script floods its stdout faster than anyone can read it.
 */
import { spawn } from 'child_process';
import path from 'path';
import { describe, it, expect } from 'vitest';
import { cameraParamValues, LIVE_INTERVAL_MS } from './stream';
import { FrameParser } from './frames';
import { ViewerSlot } from './viewer-slot';

const params = {
  url: { type: 'string' },
  name: { type: 'string', default: 'front' },
  interval_ms: { type: 'number', min: 100, max: 5000 },
  count: { type: 'number', min: 0, max: 100000 },
};

describe('what the camera script is asked for', () => {
  it('sends the settings plus the two values Bosun owns', () => {
    expect(cameraParamValues({ args: { url: 'http://cam', name: 'front' }, params }, 500, 0))
      .toEqual({ url: 'http://cam', name: 'front', interval_ms: 500, count: 0 });
  });

  it('clamps interval and count to what the package declares', () => {
    expect(cameraParamValues({ args: {}, params }, 1, -5)).toMatchObject({ interval_ms: 100, count: 0 });
    expect(cameraParamValues({ args: {}, params }, 60_000, 1e9)).toMatchObject({ interval_ms: 5000, count: 100000 });
  });

  it('leaves out a value the package does not declare, so a script is never told about a parameter it has not got', () => {
    const values = cameraParamValues({ args: { url: 'http://cam' }, params: { url: { type: 'string' } } }, 500, 0);
    expect(values).toEqual({ url: 'http://cam' });
  });

  it('asks for at most two frames a second in the live view', () => {
    expect(LIVE_INTERVAL_MS).toBe(500);
  });
});

describe('a script that floods', () => {
  it('never gives a viewer more than the one frame it is about to show', async () => {
    const script = path.join(process.cwd(), 'test/widgets/camera/camera_frames.sh');
    const child = spawn('sh', [script], { env: { ...process.env, BOSUN_PARAM_mode: 'flood' }, stdio: ['ignore', 'pipe', 'pipe'] });
    const slot = new ViewerSlot();
    const parser = new FrameParser();
    let seen = 0;
    // Every frame the parser accepts goes into the viewer's slot, the way the live manager hands them on.
    const filled = new Promise<void>((resolve) => {
      child.stdout.on('data', (data: Buffer) => {
        for (const frame of parser.push(data)) {
          seen += 1;
          slot.deliver(frame);
        }
        if (seen >= 50) resolve();
      });
    });
    await Promise.race([filled, new Promise<void>((resolve) => setTimeout(resolve, 10_000))]);
    expect(seen).toBeGreaterThanOrEqual(50);
    child.kill('SIGKILL');
    // Thousands of frames went by, and the slot still holds one: a viewer cannot make Bosun's memory grow.
    expect((slot as unknown as { next: unknown }).next).not.toBeNull();
    const first = await slot.take();
    expect('part' in first).toBe(true);
    expect(slot.frames).toBe(1);
  }, 20_000);
});
