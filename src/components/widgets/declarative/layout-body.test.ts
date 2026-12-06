import { describe, expect, it } from 'vitest';
import { bodyBlockClass, fillsBody, FIELDS_BODY_CLASS, FILLED_BODY_CLASS } from './layout-body';

describe('layout body blocks', () => {
  it('gives a list the flex column its own scroll area needs', () => {
    const block = { type: 'view', view: { type: 'list' } };
    expect(fillsBody(block)).toBe(true);
    // The list's `flex-1 overflow-auto` only scrolls inside a flex column with a bounded height.
    expect(bodyBlockClass(true, block)).toBe(FILLED_BODY_CLASS);
    expect(FILLED_BODY_CLASS).toContain('flex');
    expect(FILLED_BODY_CLASS).toContain('min-h-0');
    expect(FILLED_BODY_CLASS).toContain('overflow-hidden');
  });

  it('fills the body for tables, charts, tiles, rings and meters but not a text line', () => {
    for (const view of ['table', 'chart', 'list']) expect(fillsBody({ type: 'view', view: { type: view } })).toBe(true);
    for (const type of ['stat', 'gauges', 'meters', 'terminal']) expect(fillsBody({ type })).toBe(true);
    expect(fillsBody({ type: 'text' })).toBe(false);
    expect(fillsBody({ type: 'view', view: { type: 'fields' } })).toBe(false);
  });

  it('gives a fields view a bounded flex column without a second scroller', () => {
    const block = { type: 'view', view: { type: 'fields' } };
    expect(bodyBlockClass(true, block)).toBe(FIELDS_BODY_CLASS);
    expect(FIELDS_BODY_CLASS).toContain('flex-1');
    expect(FIELDS_BODY_CLASS).toContain('min-h-0');
    expect(FIELDS_BODY_CLASS).not.toContain('overflow');
  });

  it('treats a kv block like a fields view, so its rows fit the body instead of being clipped', () => {
    expect(bodyBlockClass(true, { type: 'kv' })).toBe(FIELDS_BODY_CLASS);
    expect(bodyBlockClass(false, { type: 'kv' })).toBeUndefined(); // a dialog or page keeps natural rows
  });

  it('keeps an info line at the bottom and outside does not assign a class', () => {
    expect(bodyBlockClass(true, { type: 'info' })).toBe('mt-auto shrink-0');
    expect(bodyBlockClass(false, { type: 'stat' })).toBeUndefined();
  });
});
