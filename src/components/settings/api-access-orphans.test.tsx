import { describe, expect, it } from 'vitest';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { CreatorDeletedBadge } from './api-access-orphans';

describe('API keys whose creator was deleted', () => {
  it('marks a row and says the key no longer works', () => {
    const html = renderToStaticMarkup(createElement(CreatorDeletedBadge));
    expect(html).toContain('Creator deleted');
    expect(html).toContain('no longer works');
  });
});
