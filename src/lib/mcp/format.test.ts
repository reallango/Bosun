/** A truncated result must still be JSON: whole items only, and enough metadata to ask for the rest. */
import { describe, expect, it } from 'vitest';
import { fitJsonText, JSON_MAX_CHARS, pageValue, truncate } from './format';

const rows = (n: number) => Array.from({ length: n }, (_, i) => ({ id: `row-${i}`, name: `row ${i}`, payload: 'x'.repeat(100) }));

describe('fitJsonText', () => {
  it('leaves a value that fits byte-for-byte intact', () => {
    const data = { items: rows(3), success: true };
    const fit = fitJsonText(data);
    expect(fit.truncated).toBe(false);
    expect(JSON.parse(fit.text)).toEqual(data);
  });

  it('drops whole array items and says how to get the rest', () => {
    const data = rows(500);
    const fit = fitJsonText(data);
    expect(fit.text.length).toBeLessThanOrEqual(JSON_MAX_CHARS);
    const parsed = JSON.parse(fit.text);
    expect(parsed.truncated).toBe(true);
    expect(parsed.total).toBe(500);
    expect(parsed.offset).toBe(0);
    expect(parsed.limit).toBeGreaterThan(0);
    expect(parsed.limit).toBeLessThan(500);
    expect(parsed.next_offset).toBe(parsed.limit);
    expect(parsed.items).toEqual(data.slice(0, parsed.limit));
  });

  it('pages the main list inside an object and keeps the other fields', () => {
    const data = { success: true, generatedAt: 'now', items: rows(300) };
    const parsed = JSON.parse(fitJsonText(data).text);
    expect(parsed).toMatchObject({ success: true, generatedAt: 'now', truncated: true, total: 300, offset: 0 });
    expect(parsed.items.length).toBe(parsed.limit);
    expect(parsed.items).toEqual(data.items.slice(0, parsed.limit));
  });

  it('honours a caller-supplied offset and total', () => {
    const data = rows(10);
    const fit = fitJsonText(data, { max: 600, offset: 4, total: 100 });
    const parsed = JSON.parse(fit.text);
    expect(parsed.offset).toBe(4);
    expect(parsed.total).toBe(100);
    expect(parsed.items).toEqual(data.slice(0, parsed.limit));
    expect(parsed.truncated).toBe(true);
  });

  it('reports truncated: false when the last page holds everything that is left', () => {
    const data = rows(4);
    const parsed = JSON.parse(fitJsonText(data, { max: 10_000, offset: 2, total: 6 }).text);
    expect(parsed).toMatchObject({ truncated: false, total: 6, offset: 2, limit: 4, next_offset: 6 });
  });

  it('drops whole fields, largest first, when there is no list to page', () => {
    const data = { huge: 'x'.repeat(20_000), small: 1, medium: 'y'.repeat(5_000) };
    const fit = fitJsonText(data, { max: 4_000 });
    const parsed = JSON.parse(fit.text);
    expect(fit.truncated).toBe(true);
    expect(parsed.truncated).toBe(true);
    expect(parsed.omitted_keys).toContain('huge');
    expect(parsed.small).toBe(1);
    expect(fit.text.length).toBeLessThanOrEqual(4_000);
  });

  it('keeps every truncated result parseable, for every shape', () => {
    const shapes: unknown[] = [
      rows(400), { data: rows(400) }, { nested: { data: rows(400) }, ok: true },
      { a: 'x'.repeat(40_000) }, { list: rows(2), blob: 'z'.repeat(40_000) }, [], {}, 7, 'text', null,
      Array.from({ length: 60 }, (_, i) => ({ i, text: 'abc'.repeat(i % 40) })),
    ];
    for (const data of shapes) {
      for (const max of [200, 1_000, 8_000, JSON_MAX_CHARS]) {
        const fit = fitJsonText(data, { max });
        expect(() => JSON.parse(fit.text), `${JSON.stringify(data).slice(0, 40)} at max ${max}`).not.toThrow();
        expect(fit.text.length).toBeLessThanOrEqual(max);
        expect(JSON.parse(fit.text)).toEqual(fit.value);
      }
    }
  });
});

describe('pageValue', () => {
  it('slices a top-level array after offset, up to limit', () => {
    expect(pageValue([1, 2, 3, 4], 1, 2)).toEqual({ value: [2, 3], offset: 1, total: 4 });
  });

  it('slices the main list and leaves other fields alone', () => {
    expect(pageValue({ data: [1, 2, 3], ok: true }, 2)).toEqual({ value: { data: [3], ok: true }, offset: 2, total: 3 });
  });

  it('returns a value without a list unchanged', () => {
    expect(pageValue({ ok: true }, 3)).toEqual({ value: { ok: true }, offset: 0, total: 0 });
  });

  it('clamps an offset past the end to an empty page', () => {
    expect(pageValue([1, 2], 10, 5)).toEqual({ value: [], offset: 2, total: 2 });
  });
});

describe('truncate', () => {
  it('still shortens prose with a note', () => {
    const text = 'a'.repeat(120);
    const cut = truncate(text, 100);
    expect(cut.startsWith('a'.repeat(100))).toBe(true);
    expect(cut).toContain('20 more characters');
  });
});
