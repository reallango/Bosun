import { describe, expect, it } from 'vitest';
import { validateWidgetSpec } from './spec';

const widget = (extra: Record<string, unknown> = {}) => ({
  version: 2,
  scripts: {
    run: { as: 'service', linux: 'scripts/run.sh', params: {} },
    probe: { as: 'service', linux: 'scripts/probe.sh', params: {} },
  },
  data: { source: 'command', as: 'service', command: '', script: 'run', parse: 'json', cacheSec: 30, timeoutSec: 20, permission: 'demo.view' },
  actions: [],
  view: { type: 'layout', blocks: [{ type: 'text', text: 'hi' }] },
  ...extra,
});

const validate = (spec: unknown) => validateWidgetSpec(spec, ['demo.view', 'demo.scan']);

describe('`when` on a collector (level 20)', () => {
  it('accepts a condition over the widget settings and the server', () => {
    const m = validate(widget({ data: { ...widget().data, when: { all: [{ field: 'config.vm.usable_count', gt: 0 }, { field: 'server.platform', equals: 'linux' }] } } }));
    expect(m.ok, m.ok ? '' : m.error).toBe(true);
    if (m.ok) expect(m.value.data).toMatchObject({ when: { all: [{ field: 'config.vm.usable_count', gt: 0 }, { field: 'server.platform', equals: 'linux' }] } });
  });

  it('accepts a `when` on a state probe', () => {
    const m = validate(widget({
      state: { script: 'probe', periodSec: 60, fields: { 'svc.up': 'boolean' }, when: { field: 'config.vm.usable_count', gt: 0 } },
    }));
    expect(m.ok, m.ok ? '' : m.error).toBe(true);
    if (m.ok) expect(m.value.state?.when).toEqual({ field: 'config.vm.usable_count', gt: 0 });
  });

  it('refuses a condition that reads the widget data or a lookup', () => {
    for (const field of ['data.items', 'state.ready', 'lookups.latest']) {
      const m = validate(widget({ data: { ...widget().data, when: { field, exists: true } } }));
      expect(m.ok, field).toBe(false);
      if (!m.ok) expect(m.error).toContain('must be a setting of the widget');
    }
  });

  it('refuses a nested `when` that hides a data path', () => {
    const m = validate(widget({ data: { ...widget().data, when: { not: { count: { path: 'data.rows' }, gt: 0 } } } }));
    expect(m.ok).toBe(false);
  });
});

describe('`stores: "config"` (level 20)', () => {
  const scan = (over: Record<string, unknown> = {}) => ({
    id: 'scan', label: 'Scan', permission: 'demo.scan', kind: 'script', variants: [{ script: 'run' }], params: {},
    stores: 'config', configMap: { 'vm.scanned_at': 'scanned_at', 'vm.backends': 'backends' }, ...over,
  });

  it('accepts a script action that saves mapped fields into the settings', () => {
    const m = validate(widget({ actions: [scan()] }));
    expect(m.ok, m.ok ? '' : m.error).toBe(true);
    if (m.ok) expect(m.value.actions[0]).toMatchObject({ stores: 'config', configMap: { 'vm.scanned_at': 'scanned_at', 'vm.backends': 'backends' } });
  });

  it('needs a configMap, and only with stores "config"', () => {
    expect(validate(widget({ actions: [scan({ configMap: undefined })] })).ok).toBe(false);
    expect(validate(widget({ actions: [scan({ stores: 'data' })] })).ok).toBe(false);
    expect(validate(widget({ actions: [scan({ stores: undefined, configMap: { a: 'a' } })] })).ok).toBe(false);
  });

  it('refuses key paths that are not dotted identifiers', () => {
    for (const key of ['VM.at', 'vm..at', 'vm.at-1', '.vm', 'vm.']) {
      const m = validate(widget({ actions: [scan({ configMap: { [key]: 'at' } })] }));
      expect(m.ok, key).toBe(false);
    }
  });

  it('refuses a field that is not a field of the script output', () => {
    expect(validate(widget({ actions: [scan({ configMap: { 'vm.at': 'a..b' } })] })).ok).toBe(false);
  });

  it('refuses a key an editor declares as secret/sealed', () => {
    const m = validate(widget({
      actions: [scan({ configMap: { settings: 'settings' } })],
      view: { type: 'layout', blocks: [{ type: 'editor', fields: [{ name: 'settings', label: 'Settings', key: 'settings', input: 'textarea', mask: 'secret-names' }], submits: [{ action: 'scan', label: 'Save', style: 'primary', params: {} }] }] },
    }));
    expect(m.ok).toBe(false);
    if (!m.ok) expect(m.error).toContain('secret setting "settings"');
  });

  it('allows a key an editor declares without a mask', () => {
    const m = validate(widget({
      actions: [scan({ configMap: { settings: 'settings' } })],
      view: { type: 'layout', blocks: [{ type: 'editor', fields: [{ name: 'settings', label: 'Settings', key: 'settings', input: 'textarea' }], submits: [{ action: 'scan', label: 'Save', style: 'primary', params: {} }] }] },
    }));
    expect(m.ok).toBe(true);
  });
});
