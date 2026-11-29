import { describe, expect, it } from 'vitest';
import fs from 'fs';
import path from 'path';
import { validateManifest } from './package-manifest';

describe('the metrics chart settings', () => {
  const raw = JSON.parse(fs.readFileSync(path.join(process.cwd(), 'widgets/metrics_chart/manifest.json'), 'utf8'));

  it('declares the metrics and window fields as the settings dialog understands them', () => {
    const parsed = validateManifest(raw);
    expect(parsed.ok).toBe(true);
    if (!parsed.ok) return;
    const schema = JSON.parse(String(parsed.value.widgets[0].columns.config_schema));
    expect(schema[0]).toMatchObject({
      key: 'metrics', type: 'multiselect', optionsFrom: 'metrics', default: ['cpu.usage', 'mem.used_pct'],
    });
    expect(schema[1]).toMatchObject({ key: 'range', type: 'select', default: '24h' });
    expect(schema[1].options).toEqual(['1h', '6h', '24h', '7d', '30d']);
    expect(parsed.value.widgets[0].spec?.looks?.default).toBe('chart');
  });

  it('keeps the chart look names the view uses', () => {
    const looks = raw.widgets[0].spec.looks;
    expect(looks.options.map((o: { id: string }) => o.id)).toEqual(['chart', 'tiles']);
  });
});
