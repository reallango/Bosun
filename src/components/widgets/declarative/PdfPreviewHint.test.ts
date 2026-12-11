import { describe, expect, it } from 'vitest';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { PdfPreviewHint } from './PdfPreviewHint';

describe('PdfPreviewHint', () => {
  it('always points at the header actions and adds an alert after an iframe error', () => {
    const normal = renderToStaticMarkup(createElement(PdfPreviewHint));
    expect(normal).toContain('If the PDF does not appear, use Open in new tab or Download.');
    expect(normal).not.toContain('role="alert"');

    const failed = renderToStaticMarkup(createElement(PdfPreviewHint, { failed: true }));
    expect(failed).toContain('role="alert"');
    expect(failed).toContain('If the PDF does not appear, use Open in new tab or Download.');
  });
});
