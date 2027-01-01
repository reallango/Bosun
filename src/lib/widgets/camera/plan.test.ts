import { describe, it, expect } from 'vitest';
import { camerasFrom, cameraTarget } from './plan';

const FILES = { 'scripts/frames.sh': '#!/bin/sh\necho frames\n' };

function row(over: Record<string, unknown> = {}) {
  return {
    type: 'webcam',
    package_id: 'webcam_pkg',
    widget_id: 'w1',
    config: JSON.stringify({ camera: true, base_url: 'http://cam.local/shot', camera_name: 'front', camera_every_sec: 10 }),
    files: JSON.stringify(FILES),
    spec: JSON.stringify({
      version: 2,
      data: { source: 'command', script: 'busy', parse: 'json', permission: 'webcam_pkg.view', args: { file: 'config.base_url' } },
      camera: {
        script: 'frames', args: { url: 'config.base_url', name: 'config.camera_name' }, permission: 'webcam_pkg.camera',
        when: { field: 'config.camera', equals: true },
        record: { when: { field: 'data.flags.busy', equals: 1 }, everySec: 'config.camera_every_sec' },
        status: 'summary',
      },
      scripts: {
        frames: {
          as: 'shell', timeoutSec: 30, linux: 'scripts/frames.sh',
          params: {
            url: { type: 'string', pattern: '^https?://.+$' },
            name: { type: 'string', pattern: '^[a-z]*$', default: 'front' },
            interval_ms: { type: 'number', min: 100, max: 5000 },
            count: { type: 'number', min: 0, max: 100000 },
          },
        },
        summary: { as: 'shell', timeoutSec: 10, linux: 'scripts/frames.sh' },
      },
    }),
    ...over,
  };
}

describe('camera plan: what a widget declares', () => {
  it('reads the camera, its script and its settings out of the stored rows', () => {
    const cameras = camerasFrom([row()]);
    expect(cameras).toHaveLength(1);
    expect(cameras[0]).toMatchObject({ type: 'webcam', instanceId: 'w1', packageId: 'webcam_pkg', status: 'summary' });
    expect(cameras[0].script.as).toBe('shell');
    expect(cameras[0].script.texts?.linux).toContain('echo frames');
  });

  it('costs nothing for a package without a camera', () => {
    const spec = JSON.parse(String(row().spec));
    delete spec.camera;
    const cameras = camerasFrom([row({ spec: JSON.stringify(spec) })]);
    expect(cameras).toEqual([]);
    expect(camerasFrom([])).toEqual([]);
    expect(camerasFrom(null)).toEqual([]);
  });

  it('skips a camera whose script the package does not hold, or a broken spec', () => {
    expect(camerasFrom([row({ files: '{}' })])).toEqual([]);
    expect(camerasFrom([row({ spec: 'not json' })])).toEqual([]);
    const spec = JSON.parse(String(row().spec));
    spec.camera.script = 'missing';
    expect(camerasFrom([row({ spec: JSON.stringify(spec) })])).toEqual([]);
  });

  it('is not offered at all when its `when` does not hold', () => {
    const cameras = camerasFrom([row({ config: JSON.stringify({ camera: false }) })]);
    expect(cameraTarget(cameras[0], { serverId: 's1', server: {}, data: null })).toBeNull();
  });
});

describe('camera plan: one camera, one key', () => {
  it('resolves the arguments from the widget settings only', () => {
    const cameras = camerasFrom([row()]);
    const target = cameraTarget(cameras[0], { serverId: 's1', server: {}, data: { flags: { busy: 1 } } })!;
    expect(target.args).toEqual({ url: 'http://cam.local/shot', name: 'front' });
    expect(target.permission).toBe('webcam_pkg.camera');
    expect(target.status).toBe('summary');
    expect(target.record).toBe(true);
    expect(target.settings).toMatchObject({ everySec: 10, keepEverySec: 60, keepDays: 7, maxMb: 500 });
    expect(target.key).toMatch(/^c[a-f0-9]{32}$/);
  });

  it('is the same camera for two widgets with the same settings, and another for another server', () => {
    const cameras = camerasFrom([row(), row({ widget_id: 'w2' })]);
    const a = cameraTarget(cameras[0], { serverId: 's1', server: {}, data: null })!;
    const b = cameraTarget(cameras[1], { serverId: 's1', server: {}, data: null })!;
    const c = cameraTarget(cameras[0], { serverId: 's2', server: {}, data: null })!;
    expect(a.key).toBe(b.key);
    expect(a.key).not.toBe(c.key);
  });

  it('records only while the widget\'s data says so', () => {
    const cameras = camerasFrom([row()]);
    const idle = cameraTarget(cameras[0], { serverId: 's1', server: {}, data: { flags: { busy: 0 } } })!;
    expect(idle.record).toBe(false);
    // The settings are still there, so a `latest` picture can be read while nothing is recording.
    expect(idle.settings.everySec).toBe(10);
  });

  it('reads the widget\'s data from the section the poller writes it to', () => {
    const cameras = camerasFrom([row()]);
    const target = cameraTarget(cameras[0], { serverId: 's1', server: {}, data: null })!;
    // The data source maps arguments from settings, so its data is per widget instance.
    expect(target.dataSection).toBe('pkg:webcam#w1');
  });
});
