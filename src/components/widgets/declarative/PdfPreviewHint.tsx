export function PdfPreviewHint({ failed = false }: { failed?: boolean }) {
  return (
    <div className="mt-2 space-y-1 text-xs text-muted-foreground">
      {failed && <p role="alert" className="text-amber-700 dark:text-amber-300">The PDF preview could not be shown.</p>}
      <p>If the PDF does not appear, use Open in new tab or Download.</p>
    </div>
  );
}
