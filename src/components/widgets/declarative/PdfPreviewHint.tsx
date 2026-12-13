import { formatBytes } from '@/lib/widgets/runtime/files';

export function PdfPreviewHint({ failed = false }: { failed?: boolean }) {
  return (
    <div className="mt-2 space-y-1 text-xs text-muted-foreground">
      {failed && <p role="alert" className="text-amber-700 dark:text-amber-300">The PDF preview could not be shown.</p>}
      <p>If the PDF does not appear, use Open in new tab or Download.</p>
    </div>
  );
}

export function PdfPreviewFallback({ name, size, openHref, onDownload }: {
  name: string;
  size?: number;
  openHref: string;
  onDownload?: () => void;
}) {
  return (
    <div className="rounded border border-border bg-muted/30 p-3 text-xs">
      <p className="truncate font-medium">{name}</p>
      <p className="mt-0.5 text-muted-foreground">{formatBytes(size)}</p>
      <p className="mt-2 text-muted-foreground">This browser has no built-in PDF viewer. Open the file in a new tab or download it.</p>
      <div className="mt-2 flex flex-wrap gap-2">
        <a href={openHref} target="_blank" rel="noopener noreferrer" className="rounded border border-border bg-background px-2 py-1 hover:bg-accent">Open in new tab</a>
        {onDownload && <button type="button" onClick={onDownload} className="rounded border border-border bg-background px-2 py-1 hover:bg-accent">Download</button>}
      </div>
    </div>
  );
}
