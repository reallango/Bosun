import { describe, expect, it } from 'vitest';
import { MIGRATIONS, SCHEMA_VERSION } from './index';
import { widgetGridUpdateStatements } from '../grid-scale';

describe('the finer_grid migration', () => {
  const migration = MIGRATIONS.find(m => m.name === 'finer_grid');

  it('is the newest migration and has a data step for the JSON columns', () => {
    expect(migration).toBeDefined();
    expect(migration!.version).toBe(31);
    expect(SCHEMA_VERSION).toBe(31);
    expect(MIGRATIONS[MIGRATIONS.length - 1].version).toBe(31);
    expect(migration!.data).toBeTypeOf('function');
  });

  it('doubles the stored rects, layouts and minimum footprints in one update', () => {
    const statements = widgetGridUpdateStatements(
      ['id', 'grid_x', 'grid_y', 'grid_w', 'grid_h', 'grid_min_w', 'grid_min_h', 'layouts', 'grid_min_sizes'],
      [{
        id: 'w1', grid_x: 2, grid_y: 3, grid_w: 6, grid_h: 4, grid_min_w: 3, grid_min_h: 2,
        layouts: '{"xl":{"x":1,"y":2,"w":15,"h":6},"xxs":{"x":0,"y":0,"w":2,"h":7}}',
        grid_min_sizes: '[{"w":3,"h":2},{"w":6,"h":4}]',
      }],
    );
    expect(statements).toHaveLength(1);
    expect(statements[0].params).toEqual([
      4, 6, 12, 8, 6, 4,
      '{"xl":{"x":2,"y":4,"w":30,"h":12},"xxs":{"x":0,"y":0,"w":4,"h":14}}',
      '[{"w":6,"h":4},{"w":12,"h":8}]',
      'w1',
    ]);
  });
});
