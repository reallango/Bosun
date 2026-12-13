import { describe, expect, it } from 'vitest';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { PdfPreviewFallback, PdfPreviewHint } from './PdfPreviewHint';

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

describe('PdfPreviewFallback', () => {
  it('shows the file name, size and both escape hatches', () => {
    const html = renderToStaticMarkup(createElement(PdfPreviewFallback, {
      name: 'report.pdf', size: 2048, openHref: '/api/report.pdf', onDownload: () => undefined,
    }));
    expect(html).toContain('report.pdf');
    expect(html).toContain('2.0 KB');
    expect(html).toContain('Open in new tab');
    expect(html).toContain('Download');
    expect(html).toContain('href="/api/report.pdf"');
  });
});
