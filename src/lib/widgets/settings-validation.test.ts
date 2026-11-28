/** The settings dialog's rules: an unknown look and a size below the floor are validation errors, not saved. */
import { describe, expect, it } from 'vitest';
import { lookProblem, sizeProblem, widgetSettingsProblem } from './settings-validation';
import type { LooksSpec } from './runtime/looks';

const looks: LooksSpec = {
  default: 'tiles',
  options: [
    { id: 'tiles', label: 'Tiles', min_size: { w: 4, h: 4 } },
    { id: 'bars', label: 'Bars', min_size: { w: 2, h: 2 } },
  ],
};

describe('widgetSettingsProblem', () => {
  it('accepts a declared look and a size at its floor', () => {
    expect(widgetSettingsProblem({ looks, config: { look: 'bars' }, gridW: 2, gridH: 2, minW: 4, minH: 4 })).toBeNull();
  });

  it('rejects an unknown look and lists the ones the widget offers', () => {
    const problem = widgetSettingsProblem({ looks, config: { look: 'sparkline' }, minW: 4, minH: 4 });
    expect(problem).toContain('Unknown look');
    expect(problem).toContain('tiles, bars');
  });

  it('rejects a size below the look floor, naming the look', () => {
    const problem = widgetSettingsProblem({ looks, config: { look: 'tiles' }, gridW: 3, minW: 4, minH: 4 });
    expect(problem).toContain('grid_w must be at least 4 for the "tiles" look');
  });

  it('falls back to the instance floor when no look is selected', () => {
    expect(widgetSettingsProblem({ looks: undefined, config: {}, gridW: 3, gridH: 6, minW: 4, minH: 4 }))
      .toContain('grid_w must be at least 4');
    expect(widgetSettingsProblem({ looks: undefined, config: {}, gridW: 4, gridH: 4, minW: 4, minH: 4 })).toBeNull();
  });

  it('accepts any look when the widget declares no looks', () => {
    expect(widgetSettingsProblem({ looks: undefined, config: { look: 'anything' }, minW: 4, minH: 4 })).toBeNull();
  });

  it('ignores a size the caller did not send', () => {
    expect(widgetSettingsProblem({ looks, config: { look: 'tiles' }, minW: 8, minH: 8 })).toBeNull();
  });
});
