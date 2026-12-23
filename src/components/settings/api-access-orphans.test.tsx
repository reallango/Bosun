import { describe, expect, it } from 'vitest';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { CreatorDeletedBadge, OrphanedKeysWarning, creatorDeletedActiveCount } from './api-access-orphans';

const key = (creator_deleted: boolean, status: 'active' | 'revoked' | 'expired') => ({ creator_deleted, status });

describe('API keys whose creator was deleted', () => {
  it('counts only the ones still active', () => {
    expect(creatorDeletedActiveCount([
      key(true, 'active'), key(true, 'revoked'), key(true, 'expired'), key(false, 'active'),
    ])).toBe(1);
  });

  it('marks a row', () => {
    expect(renderToStaticMarkup(createElement(CreatorDeletedBadge))).toContain('Creator deleted');
  });

  it('warns with the count and what it means', () => {
    const html = renderToStaticMarkup(createElement(OrphanedKeysWarning, { count: 3 }));
    expect(html).toContain('3 active API keys have no creator');
    expect(html).toContain('full access level');
    expect(html).toContain('Revoke the ones you do not recognise');
    expect(renderToStaticMarkup(createElement(OrphanedKeysWarning, { count: 0 }))).toBe('');
  });
});
