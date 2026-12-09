import { describe, it, expect } from 'vitest';
import {
  applyLookMinSize, instanceMinSizes, minSizeStatements, parseMinSize, parseStoredMinSizes, type MinSizeRow,
} from './instance-min-size';

const row = (over: Partial<MinSizeRow> = {}): MinSizeRow => ({
  id: 'w1', widget_type: 'cpu_memory', grid_min_w: 4, grid_min_h: 5, ...over,
});

const declared = (w: number, h: number) => new Map([['cpu_memory', [{ w, h }]]]);
const declaredOptions = (options: { w: number; h: number }[]) => new Map([['cpu_memory', options]]);
const update = (w: number, h: number, list: unknown[], id = 'w1') => ({
  sql: 'UPDATE widgets SET grid_min_w = ?, grid_min_h = ?, grid_min_sizes = ? WHERE id = ?',
  params: [w, h, JSON.stringify(list), id],
});

describe('parseMinSize and stored options', () => {
  it('reads a stored min_size', () => {
    expect(parseMinSize('{"w":4,"h":3}')).toEqual({ w: 4, h: 3 });
    expect(parseMinSize('{"w":6.4,"h":2.6}')).toEqual({ w: 6, h: 3 });
  });

  it('falls back to the installer default when the value is missing or unreadable', () => {
    expect(parseMinSize(null)).toEqual({ w: 4, h: 4 });
    expect(parseMinSize('not json')).toEqual({ w: 4, h: 4 });
    expect(parseMinSize('{"w":"x","h":3}')).toEqual({ w: 4, h: 4 });
  });

  it('reads an option list, and treats a missing list as the single floor', () => {
    expect(parseStoredMinSizes('[{"w":6,"h":4},{"w":3,"h":7}]')).toEqual([{ w: 6, h: 4 }, { w: 3, h: 7 }]);
    expect(parseStoredMinSizes(null)).toBeNull();
    expect(parseStoredMinSizes('nonsense')).toBeNull();
    expect(instanceMinSizes(row())).toEqual([{ w: 4, h: 5 }]);
    expect(instanceMinSizes(row({ grid_min_sizes: '[{"w":3,"h":7}]' }))).toEqual([{ w: 3, h: 7 }]);
  });
});

describe('lowering the minimum stored on widget instances', () => {
  it('lowers a stored minimum that is above the package minimum, in both directions', () => {
    expect(minSizeStatements([row()], declared(4, 3))).toEqual([update(4, 3, [{ w: 4, h: 3 }])]);
    expect(minSizeStatements([row({ grid_min_w: 8, grid_min_h: 6 })], declared(4, 3))[0].params).toEqual([4, 3, JSON.stringify([{ w: 4, h: 3 }]), 'w1']);
  });

  it('lowers only the axis that is above the new minimum', () => {
    expect(minSizeStatements([row({ grid_min_w: 4, grid_min_h: 5 })], declared(4, 3))[0].params).toEqual([4, 3, JSON.stringify([{ w: 4, h: 3 }]), 'w1']);
    expect(minSizeStatements([row({ grid_min_w: 6, grid_min_h: 3 })], declared(4, 3))[0].params).toEqual([4, 3, JSON.stringify([{ w: 4, h: 3 }]), 'w1']);
  });

  it('raises the floor when the package needs more room, without touching the size', () => {
    // The old floor let the widget break; the new one applies from the next resize. Only floors are written.
    const out = minSizeStatements([row({ grid_min_w: 2, grid_min_h: 2 })], declared(6, 5));
    expect(out).toEqual([update(6, 5, [{ w: 6, h: 5 }])]);
    expect(out[0].sql).not.toMatch(/grid_w|grid_h/);
  });

  it('leaves an instance that already matches alone, and ignores types this package does not declare', () => {
    expect(minSizeStatements([row({ grid_min_w: 4, grid_min_h: 3 })], declared(4, 3))).toEqual([]);
    expect(minSizeStatements([row({ widget_type: 'other_widget' })], declared(4, 3))).toEqual([]);
  });

  it('handles several instances independently', () => {
    const rows = [row({ id: 'a' }), row({ id: 'b', grid_min_h: 3 }), row({ id: 'c', grid_min_w: 2, grid_min_h: 9 })];
    // Each instance gets the package's floor, whatever it had before.
    expect(minSizeStatements(rows, declared(4, 3))).toEqual([
      update(4, 3, [{ w: 4, h: 3 }], 'a'), update(4, 3, [{ w: 4, h: 3 }], 'c'), // b already matches
    ]);
  });

  it('keeps the floor an instance’s selected look asks for', () => {
    // cpu_memory declares 4x3, but its "cores" look needs 8x6: an instance on that look is at 8x6 (the settings route
    // put it there), and an upgrade must not lower it to 4x3, or the per-core grid can be shrunk below its floor.
    const looks = new Map([['cpu_memory', {
      default: 'tiles',
      options: [
        { id: 'tiles', label: 'Tiles' },
        { id: 'cores', label: 'Cores', min_size: { w: 8, h: 6 }, default_size: { w: 10, h: 6 } },
      ],
    }]]);
    const cores = row({ grid_min_w: 8, grid_min_h: 6, config: JSON.stringify({ look: 'cores' }) });
    expect(minSizeStatements([cores], declared(4, 3), looks)).toEqual([]);
    // The same instance on a look without a floor follows the package's new minimum.
    const tiles = row({ grid_min_w: 8, grid_min_h: 6, config: JSON.stringify({ look: 'tiles' }) });
    expect(minSizeStatements([tiles], declared(4, 3), looks)).toEqual([update(4, 3, [{ w: 4, h: 3 }])]);
    // No stored settings (or unreadable ones) mean the default look, which here has no floor of its own.
    expect(minSizeStatements([row({ grid_min_w: 8, grid_min_h: 6, config: 'nonsense' })], declared(4, 3), looks)[0].params).toEqual([4, 3, JSON.stringify([{ w: 4, h: 3 }]), 'w1']);
    expect(minSizeStatements([row({ grid_min_w: 8, grid_min_h: 6 })], declared(4, 3), looks)[0].params).toEqual([4, 3, JSON.stringify([{ w: 4, h: 3 }]), 'w1']);
  });

  it('gives an instance with no look of its own the floors of the package default look', () => {
    // OS Update Check: the package says 3x2 (6x4 here) but its default "tiles" look needs 12x6 or 6x8. A widget added today
    // gets those; one added before the look existed (settings `{}`) used to keep the looser 6x4 across every upgrade.
    const looks = new Map([['cpu_memory', {
      default: 'tiles',
      options: [
        { id: 'tiles', label: 'Tiles', min_sizes: [{ w: 12, h: 6 }, { w: 6, h: 8 }] },
        { id: 'details', label: 'Details', min_size: { w: 8, h: 4 } },
      ],
    }]]);
    const expected = update(6, 6, [{ w: 12, h: 6 }, { w: 6, h: 8 }]);
    for (const config of [undefined, '{}', 'nonsense', JSON.stringify({ look: 'gone' }), JSON.stringify({ look: 'tiles' })]) {
      expect(minSizeStatements([row({ grid_min_w: 6, grid_min_h: 4, config })], declared(6, 4), looks), String(config)).toEqual([expected]);
    }
    // An instance on another look keeps that look's floor, and one already on the default look's floors is left alone.
    expect(minSizeStatements([row({ grid_min_w: 6, grid_min_h: 4, config: JSON.stringify({ look: 'details' }) })], declared(6, 4), looks))
      .toEqual([update(8, 4, [{ w: 8, h: 4 }])]);
    expect(minSizeStatements([row({ grid_min_w: 6, grid_min_h: 6, grid_min_sizes: JSON.stringify([{ w: 12, h: 6 }, { w: 6, h: 8 }]), config: '{}' })], declared(6, 4), looks)).toEqual([]);
  });

  it('adopts the alternative options of the package, looser or stricter', () => {
    // Old: one shape 6x4. New: 6x4 or 3x7. Every old allowed size (>= 6x4) still reaches 6x4, so adopt.
    expect(minSizeStatements([row({ grid_min_w: 6, grid_min_h: 4 })], declaredOptions([{ w: 6, h: 4 }, { w: 3, h: 7 }])))
      .toEqual([update(3, 4, [{ w: 6, h: 4 }, { w: 3, h: 7 }])]);
    // Old: 3x7. New: 6x4 or 3x7 still allows 3x7, so adopt and lower the width floor.
    expect(minSizeStatements([row({ grid_min_w: 3, grid_min_h: 7, grid_min_sizes: '[{"w":3,"h":7}]' })], declaredOptions([{ w: 6, h: 4 }, { w: 3, h: 7 }])))
      .toEqual([update(3, 4, [{ w: 6, h: 4 }, { w: 3, h: 7 }])]);
    // Old: 6x4. New: only 3x7. Adopted too: the widget snaps to 3x7 or wider the next time it is resized.
    expect(minSizeStatements([row({ grid_min_w: 6, grid_min_h: 4 })], declaredOptions([{ w: 3, h: 7 }]))).toEqual([update(3, 7, [{ w: 3, h: 7 }])]);
  });
});

describe('applyLookMinSize', () => {
  it('lowers and raises the floor with the look', () => {
    const current = { grid_min_w: 4, grid_min_h: 4, grid_w: 8, grid_h: 6 };
    expect(applyLookMinSize(current, [{ w: 2, h: 2 }])).toEqual({ grid_min_w: 2, grid_min_h: 2, grid_w: 8, grid_h: 6 });
    expect(applyLookMinSize(current, [{ w: 6, h: 5 }])).toEqual({ grid_min_w: 6, grid_min_h: 5, grid_w: 8, grid_h: 6 });
  });

  it('grows an invalid current shape to the nearest option', () => {
    const current = { grid_min_w: 2, grid_min_h: 2, grid_w: 3, grid_h: 2 };
    expect(applyLookMinSize(current, [{ w: 4, h: 3 }])).toEqual({ grid_min_w: 4, grid_min_h: 3, grid_w: 4, grid_h: 3 });
    expect(applyLookMinSize(
      { grid_min_w: 2, grid_min_h: 2, grid_w: 4, grid_h: 5 },
      [{ w: 6, h: 4 }, { w: 3, h: 7 }],
    )).toEqual({ grid_min_w: 3, grid_min_h: 4, grid_w: 4, grid_h: 7 });
  });

  it('returns null when the look does not change anything', () => {
    const current = { grid_min_w: 4, grid_min_h: 4, grid_w: 8, grid_h: 6 };
    expect(applyLookMinSize(current, [{ w: 4, h: 4 }])).toBeNull();
    expect(applyLookMinSize(current, null)).toBeNull();
  });
});
