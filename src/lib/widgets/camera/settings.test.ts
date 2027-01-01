import { describe, it, expect } from 'vitest';
import { cameraApplies, cameraArgs, cameraKey, recordApplies, recordSettings, LIMITS } from './settings';

describe('camera settings: the numbers a package declares', () => {
  it('takes a literal', () => {
    expect(recordSettings({ everySec: 10, keepEverySec: 120, keepDays: 3, maxMb: 100 }, {})).toEqual(
      { everySec: 10, keepEverySec: 120, keepDays: 3, maxMb: 100 });
  });

  it('reads a config path, and the default when the setting is empty', () => {
    const config = { camera_every_sec: 20, camera_keep_every_sec: '', camera_keep_days: 30, camera_max_mb: 250 };
    expect(recordSettings({
      everySec: 'config.camera_every_sec', keepEverySec: 'config.camera_keep_every_sec',
      keepDays: 'config.camera_keep_days', maxMb: 'config.camera_max_mb',
    }, { config })).toEqual({ everySec: 20, keepEverySec: LIMITS.keepEverySec.def, keepDays: 30, maxMb: 250 });
  });

  it('reads a data path', () => {
    expect(recordSettings({ everySec: 'data.flags.interval' }, { data: { flags: { interval: 9 } } }).everySec).toBe(9);
  });

  it('clamps every number to what Bosun is willing to do', () => {
    expect(recordSettings({ everySec: 0.1 }, {}).everySec).toBe(2);
    expect(recordSettings({ everySec: 100000 }, {}).everySec).toBe(300);
    expect(recordSettings({ keepEverySec: 1 }, {}).keepEverySec).toBe(10);
    expect(recordSettings({ keepEverySec: 999999 }, {}).keepEverySec).toBe(3600);
    expect(recordSettings({ keepDays: 0 }, {}).keepDays).toBe(1);
    expect(recordSettings({ keepDays: 4000 }, {}).keepDays).toBe(90);
    expect(recordSettings({ maxMb: 1 }, {}).maxMb).toBe(10);
    expect(recordSettings({ maxMb: 100000 }, {}).maxMb).toBe(5000);
  });

  it('takes the defaults for nothing at all, and for anything that is not a number', () => {
    expect(recordSettings(undefined, {})).toEqual({ everySec: 5, keepEverySec: 60, keepDays: 7, maxMb: 500 });
    expect(recordSettings({ everySec: 'lots', keepDays: 'config.missing', maxMb: 'data.nope' }, { config: {} })).toEqual(
      { everySec: 5, keepEverySec: 60, keepDays: 7, maxMb: 500 });
    expect(recordSettings({ everySec: true }, {}).everySec).toBe(5);
    expect(recordSettings({ everySec: Number.NaN }, {}).everySec).toBe(5);
  });

  it('rounds a fraction to a whole number', () => {
    expect(recordSettings({ everySec: 7.6 }, {}).everySec).toBe(8);
  });
});

describe('camera settings: when a camera applies', () => {
  const camera = { script: 'frames', when: { field: 'config.camera', equals: true } };

  it('follows the widget setting', () => {
    expect(cameraApplies(camera, { camera: true }, {})).toBe(true);
    expect(cameraApplies(camera, { camera: false }, {})).toBe(false);
    expect(cameraApplies(camera, {}, {})).toBe(false);
  });

  it('needs no `when` to apply, but always needs a script', () => {
    expect(cameraApplies({ script: 'frames' }, {}, {})).toBe(true);
    expect(cameraApplies({ script: '' }, {}, {})).toBe(false);
  });
});

describe('camera settings: when to record', () => {
  it('reads the widget\'s stored data and its settings', () => {
    const record = { when: { field: 'data.flags.busy', equals: 1 } };
    expect(recordApplies(record, { data: { flags: { busy: 1 } }, config: {} })).toBe(true);
    expect(recordApplies(record, { data: { flags: { busy: 0 } }, config: {} })).toBe(false);
    expect(recordApplies(record, { data: null, config: {} })).toBe(false);
    expect(recordApplies(undefined, { data: null, config: {} })).toBe(true);
    expect(recordApplies({}, { data: null, config: {} })).toBe(true);
  });
});

describe('camera settings: the arguments and the identity', () => {
  const params = {
    url: { type: 'string', pattern: '^https?://.+$' },
    name: { type: 'string', pattern: '^[a-z]*$', default: 'front' },
    interval_ms: { type: 'number', min: 100, max: 5000 },
    count: { type: 'number', min: 0, max: 100000 },
  };

  it('comes only from the stored settings and the declared defaults', () => {
    expect(cameraArgs({ url: 'config.base_url', name: 'config.camera_name' }, params, { base_url: 'http://cam/x', camera_name: 'gate' }))
      .toEqual({ url: 'http://cam/x', name: 'gate' });
    // An empty setting takes the parameter's default; an unmapped parameter keeps its own default (and none otherwise).
    expect(cameraArgs({ url: 'config.base_url', name: 'config.camera_name' }, params, { base_url: 'http://cam/x' }))
      .toEqual({ url: 'http://cam/x', name: 'front' });
    expect(cameraArgs({}, params, {})).toEqual({ name: 'front' });
  });

  it('is the same for two widgets watching the same camera, whatever the order of the arguments', () => {
    const a = cameraKey({ serverId: 's1', widgetType: 'webcam', args: { url: 'http://cam', name: 'front' } });
    const b = cameraKey({ serverId: 's1', widgetType: 'webcam', args: { name: 'front', url: 'http://cam' } });
    expect(a).toBe(b);
    expect(a).toMatch(/^c[a-f0-9]{32}$/);
  });

  it('differs for another server, another widget type or another camera', () => {
    const base = { serverId: 's1', widgetType: 'webcam', args: { url: 'http://cam' } };
    expect(cameraKey({ ...base, serverId: 's2' })).not.toBe(cameraKey(base));
    expect(cameraKey({ ...base, widgetType: 'doorbell' })).not.toBe(cameraKey(base));
    expect(cameraKey({ ...base, args: { url: 'http://other' } })).not.toBe(cameraKey(base));
  });
});
