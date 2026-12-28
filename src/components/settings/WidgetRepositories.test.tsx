import { describe, expect, it } from 'vitest';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { AccessTokenField } from './WidgetRepositories';

const render = (value = '', disabled = false) => renderToStaticMarkup(createElement(AccessTokenField, {
  id: 'repo-token', value, onChange: () => undefined, disabled,
}));

describe('the repository access-token field', () => {
  it('is a password field with browser help turned off', () => {
    const html = render('typed-secret');
    expect(html).toContain('Access token');
    expect(html).toContain('type="password"');
    expect(html).toMatch(/autocomplete="off"/i);
    expect(html).toMatch(/autocapitalize="none"/i);
    expect(html).toMatch(/autocorrect="off"/i);
    expect(html).toMatch(/spellcheck="false"/i);
    expect(html).toContain('value="typed-secret"');
  });

  it('says a fine-grained token with read-only Contents access is enough', () => {
    const html = render();
    expect(html).toMatch(/fine-grained token/i);
    expect(html).toMatch(/read-only Contents access to just this repository/i);
  });

  it('is disabled while a save is in flight', () => {
    expect(render('', true)).toContain('disabled=""');
  });
});
