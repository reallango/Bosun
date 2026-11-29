/** The settings dialog's rules: an unknown look and a size that reaches no allowed shape are validation errors, not saved. */
import { describe, expect, it } from 'vitest';
import { lookProblem, sizeProblem, widgetSettingsProblem } from './settings-validation';
import type { LooksSpec } from './runtime/looks';

const looks: LooksSpec = {
  default: 'tiles',
  options: [
    { id: 'tiles', label: 'Tiles', min_size: { w: 4, h: 4 } },
    { id: 'bars', label: 'Bars', min_size: { w: 2, h: 2 } },
    { id: 'stack', label: 'Stack', min_sizes: [{ w: 6, h: 4 }, { w: 3, h: 7 }] },
  ],
};

describe('widgetSettingsProblem', () => {
  it('accepts a declared look and a size at its floor', () => {
    expect(widgetSettingsProblem({ looks, config: { look: 'bars' }, gridW: 2, gridH: 2, minW: 4, minH: 4 })).toBeNull();
  });

  it('accepts either shape of a look with alternatives', () => {
    expect(widgetSettingsProblem({ looks, config: { look: 'stack' }, gridW: 6, gridH: 4, minW: 3, minH: 4 })).toBeNull();
    expect(widgetSettingsProblem({ looks, config: { look: 'stack' }, gridW: 3, gridH: 7, minW: 3, minH: 4 })).toBeNull();
    expect(widgetSettingsProblem({ looks, config: { look: 'stack' }, gridW: 8, gridH: 9, minW: 3, minH: 4 })).toBeNull();
  });

  it('rejects an unknown look and lists the ones the widget offers', () => {
    const problem = widgetSettingsProblem({ looks, config: { look: 'sparkline' }, minW: 4, minH: 4 });
    expect(problem).toContain('Unknown look');
    expect(problem).toContain('tiles, bars');
  });

  it('rejects a size that reaches no allowed shape, naming the look', () => {
    const problem = widgetSettingsProblem({ looks, config: { look: 'stack' }, gridW: 4, gridH: 5, minW: 3, minH: 4 });
    expect(problem).toContain('grid_w x grid_h must reach at least one allowed size (6x4, 3x7) for the "stack" look');
  });

  it('falls back to the instance footprints when no look is selected', () => {
    expect(widgetSettingsProblem({ looks: undefined, config: {}, gridW: 3, gridH: 6, minW: 4, minH: 4 }))
      .toContain('must reach at least one allowed size (4x4)');
    expect(widgetSettingsProblem({ looks: undefined, config: {}, gridW: 4, gridH: 4, minW: 4, minH: 4 })).toBeNull();
    expect(widgetSettingsProblem({
      looks: undefined, config: {}, gridW: 3, gridH: 7, minW: 3, minH: 4,
      minSizes: [{ w: 6, h: 4 }, { w: 3, h: 7 }],
    })).toBeNull();
  });

  it('accepts any look when the widget declares no looks', () => {
    expect(widgetSettingsProblem({ looks: undefined, config: { look: 'anything' }, minW: 4, minH: 4 })).toBeNull();
  });

  it('ignores a size the caller did not send', () => {
    expect(widgetSettingsProblem({ looks, config: { look: 'tiles' }, minW: 8, minH: 8 })).toBeNull();
    expect(lookProblem(undefined, 'x')).toBeNull();
    expect(sizeProblem(undefined, undefined, undefined, undefined, 4, 4)).toBeNull();
  });
});
