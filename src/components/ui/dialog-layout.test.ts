import { describe, it, expect } from 'vitest';
import fs from 'fs';
import path from 'path';

const read = (p: string) => fs.readFileSync(path.join(process.cwd(), p), 'utf8');

describe('dialog layout', () => {
  it('scrolls the body and keeps the footer outside the scroll area', () => {
    const src = read('src/components/ui/dialog.tsx');
    const body = src.slice(src.indexOf('function DialogBody'), src.indexOf('function DialogFooter'));
    expect(body).toContain('overflow-y-auto');
    // Bottom padding keeps the last body content clear of the sticky footer.
    expect(body).toContain('pb-6');
    expect(body).toContain('sm:pb-8');
    const footer = src.slice(src.indexOf('function DialogFooter'));
    // The footer is flush with the dialog edge, and its sticky inset matches that negative margin so it cannot ride
    // up over the content above.
    expect(footer).toContain('sticky -bottom-4');
    expect(footer).toContain('-mb-4');
    expect(footer).toContain('sm:-bottom-6');
    expect(footer).toContain('sm:-mb-6');
    expect(footer).toContain('bg-popover');
    expect(footer).toContain('z-10');
    expect(src).toMatch(/DialogContent[\s\S]*?flex flex-col[\s\S]*?overflow-hidden/);
  });

  it('keeps a confirm dialog description from shrinking under the footer', () => {
    const src = read('src/components/widgets/shared/ConfirmActionDialog.tsx');
    expect(src).toContain('<DialogHeader className="shrink-0">');
    expect(src).toContain('break-words');
  });

  it('keeps the last help text inside the body, above the footer', () => {
    const src = read('src/components/dialogs/WidgetSettingsDialog.tsx');
    const bodyEnd = src.indexOf('</DialogBody>');
    const footerStart = src.indexOf('<DialogFooter>');
    const help = src.indexOf('Applies to the desktop (24-column) layout');
    expect(help).toBeGreaterThan(-1);
    expect(help).toBeLessThan(bodyEnd);
    expect(bodyEnd).toBeLessThan(footerStart);
    expect(src.slice(Math.max(0, help - 200), bodyEnd)).toContain('text-xs text-muted-foreground');
  });
});
