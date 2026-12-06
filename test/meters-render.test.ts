import { describe, expect, it } from 'vitest';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { MetersBlock } from '@/components/widgets/declarative/LayoutView';
import { WidgetDensityContext, WidgetFillContext } from '@/components/widgets/declarative/fill';
import { WidgetSizeContext, type WidgetSizeInfo } from '@/components/dashboard/widget-size';
import type { Block } from '@/lib/widgets/runtime/spec-v2';

const block = {
  type: 'meters', path: 'cores', shape: 'bar', layout: 'columns', empty: 'No per-core data',
  item: { label: '{id}', value: '{usagePercent}', unit: '%', thresholds: { warning: 75, danger: 90 } },
} as Extract<Block, { type: 'meters' }>;

const ctx = {
  data: { cores: [{ id: '0', usagePercent: 12.5 }, { id: '1', usagePercent: 80 }, { id: '2', usagePercent: 100 }] },
} as never;

const render = (size: WidgetSizeInfo, density: 'comfortable' | 'compact' = 'comfortable') =>
  renderToStaticMarkup(createElement(WidgetFillContext.Provider, { value: true },
    createElement(WidgetDensityContext.Provider, { value: density },
      createElement(WidgetSizeContext.Provider, { value: size },
        createElement(MetersBlock as never, { block, ctx })))));

describe('the columns meter layout', () => {
  it('draws one line per item with its label, bar and value', () => {
    const html = render({ width: 360, height: 220, size: 'md', heightSize: 'lg' });
    const items = html.split('<li').slice(1);
    expect(items).toHaveLength(3);
    items.forEach((item, i) => {
      expect(item).toContain(`>${i}<`);
      expect(item).toContain('role="progressbar"');
      expect(item).toContain('text-right');
    });
    expect(items[0]).toContain('>12.5%<');
    expect(items[1]).toContain('>80%<');
    expect(items[2]).toContain('>100%<');
  });

  it('falls back to container-query styling until the list has its own measurement', () => {
    const html = render({ width: 360, height: 220, size: 'md', heightSize: 'lg' });
    expect(html).toContain('repeat(auto-fill,minmax(8rem,1fr))');
    expect(html).toContain('auto-rows-fr');
    expect(html).toContain('overflow-auto');
    expect(html).not.toContain('grid-template-columns:repeat(2');
  });

  it('tightens the gaps on a short widget', () => {
    const html = render({ width: 360, height: 100, size: 'sm', heightSize: 'lg' });
    expect(html).toContain('gap-x-2');
    expect(html).not.toContain('gap-x-3');
  });
});
