import { describe, expect, it } from 'vitest';
import { scaleGridRect, scaleLayouts, scaleMinSizes, scaleWidgetGridRow, widgetGridUpdateStatements } from './grid-scale';

describe('doubling stored dashboard grid units', () => {
  it('doubles every coordinate and size of a rectangle', () => {
    expect(scaleGridRect({ x: 1, y: 2, w: 3, h: 4, minW: 5, minH: 6, maxW: 7, maxH: 8, keep: 'yes' }))
      .toEqual({ x: 2, y: 4, w: 6, h: 8, minW: 10, minH: 12, maxW: 14, maxH: 16, keep: 'yes' });
  });

  it('doubles every breakpoint rect in layouts JSON', () => {
    expect(scaleLayouts('{"md":{"x":1,"y":2,"w":3,"h":4},"xs":{"x":0,"y":0,"w":2,"h":9}}'))
      .toBe('{"md":{"x":2,"y":4,"w":6,"h":8},"xs":{"x":0,"y":0,"w":4,"h":18}}');
  });

  it('doubles every alternative minimum footprint', () => {
    expect(scaleMinSizes('[{"w":3,"h":4},{"w":6,"h":2}]')).toBe('[{"w":6,"h":8},{"w":12,"h":4}]');
  });

  it('doubles a whole widget row and leaves non-grid columns alone', () => {
    expect(scaleWidgetGridRow({
      id: 'w1', grid_x: 1, grid_y: 2, grid_w: 3, grid_h: 4, grid_min_w: 2, grid_min_h: 3,
      phone_height: 7, layouts: '{"lg":{"x":0,"y":0,"w":12,"h":6}}', grid_min_sizes: '[{"w":2,"h":3}]', config: '{}',
    })).toMatchObject({
      id: 'w1', grid_x: 2, grid_y: 4, grid_w: 6, grid_h: 8, grid_min_w: 4, grid_min_h: 6,
      phone_height: 14, layouts: '{"lg":{"x":0,"y":0,"w":24,"h":12}}', grid_min_sizes: '[{"w":4,"h":6}]', config: '{}',
    });
  });

  it('builds updates only for columns the table actually has', () => {
    const statements = widgetGridUpdateStatements(
      ['id', 'grid_x', 'grid_y', 'grid_w', 'grid_h', 'layouts', 'grid_min_sizes'],
      [{ id: 'w1', grid_x: 1, grid_y: 2, grid_w: 3, grid_h: 4, layouts: '{"md":{"x":0,"y":0,"w":5,"h":6}}', grid_min_sizes: '[{"w":2,"h":3}]' }],
    );
    expect(statements).toHaveLength(1);
    expect(statements[0].sql).toContain('grid_x = ?');
    expect(statements[0].sql).toContain('layouts = ?');
    expect(statements[0].sql).not.toContain('phone_height');
    expect(statements[0].params).toEqual([
      2, 4, 6, 8, '{"md":{"x":0,"y":0,"w":10,"h":12}}', '[{"w":4,"h":6}]', 'w1',
    ]);
  });
});
