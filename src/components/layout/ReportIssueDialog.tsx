'use client';

import { useEffect, useMemo, useState, type FormEvent } from 'react';
import { useTheme } from '@/providers/ThemeProvider';
import { Button } from '@/components/ui/button';
import {
  Dialog,
  DialogBody,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '@/components/ui/dialog';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import { cn } from '@/lib/utils';
import { buildIssueUrl, systemDetails, type IssueType } from '@/lib/report-issue';

interface HealthResponse {
  version?: { version?: string; commit?: string; short?: string; channel?: string };
  widget_api_level?: number;
}

const PLACEHOLDERS: Record<IssueType, string> = {
  bug: 'What happened? What did you expect? Steps to reproduce',
  feature: 'What would you like Bosun to do, and why?',
};

const segmentedClass = (selected: boolean) => cn(
  'flex items-center justify-center rounded-md px-2 py-1.5 text-sm font-medium transition-colors',
  selected ? 'bg-background text-foreground shadow-sm' : 'text-muted-foreground hover:text-foreground',
);

export function ReportIssueDialog({ open, onOpenChange }: { open: boolean; onOpenChange: (open: boolean) => void }) {
  const { theme } = useTheme();
  const [type, setType] = useState<IssueType>('bug');
  const [title, setTitle] = useState('');
  const [description, setDescription] = useState('');
  const [includeDetails, setIncludeDetails] = useState(true);
  const [previewOpen, setPreviewOpen] = useState(true);
  const [health, setHealth] = useState<HealthResponse | null>(null);
  const [pathname, setPathname] = useState('/');
  const [userAgent, setUserAgent] = useState('');
  const [viewport, setViewport] = useState<{ width: number; height: number } | null>(null);

  useEffect(() => {
    if (!open) return;
    setPathname(window.location.pathname);
    setUserAgent(navigator.userAgent);
    setViewport({ width: window.innerWidth, height: window.innerHeight });
    setPreviewOpen(true);
    let cancelled = false;
    void fetch('/api/health', { cache: 'no-store' })
      .then(async res => {
        if (!res.ok) throw new Error(`Health check failed: ${res.status}`);
        return await res.json() as HealthResponse;
      })
      .then(data => { if (!cancelled) setHealth(data); })
      .catch(() => { if (!cancelled) setHealth(null); });
    return () => { cancelled = true; };
  }, [open]);

  const detailsText = useMemo(() => systemDetails({
    version: health?.version?.version,
    commit: health?.version?.short || health?.version?.commit,
    channel: health?.version?.channel,
    widgetApiLevel: health?.widget_api_level,
    pathname,
    userAgent,
    viewport,
    theme,
  }), [health, pathname, userAgent, viewport, theme]);

  const submit = (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    const cleanTitle = title.trim();
    if (!cleanTitle) return;
    const url = buildIssueUrl({
      type,
      title: cleanTitle,
      description,
      details: includeDetails ? detailsText : null,
    });
    window.open(url, '_blank', 'noopener,noreferrer');
    onOpenChange(false);
  };

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent size="md">
        <DialogHeader>
          <DialogTitle>Report a bug or request a feature</DialogTitle>
          <DialogDescription>Tell us what went wrong, or what you would like Bosun to do.</DialogDescription>
        </DialogHeader>

        <form onSubmit={submit} className="flex min-h-0 flex-1 flex-col gap-4">
          <DialogBody className="space-y-4">
            <div className="space-y-1.5">
              <span className="text-sm font-medium">Type</span>
              <div role="tablist" aria-label="Issue type" className="grid grid-cols-2 gap-1 rounded-lg bg-muted p-1">
                <button type="button" role="tab" aria-selected={type === 'bug'} onClick={() => setType('bug')} className={segmentedClass(type === 'bug')}>
                  Bug
                </button>
                <button type="button" role="tab" aria-selected={type === 'feature'} onClick={() => setType('feature')} className={segmentedClass(type === 'feature')}>
                  Feature request
                </button>
              </div>
            </div>

            <div className="space-y-1.5">
              <Label htmlFor="report-title">Title</Label>
              <Input
                id="report-title"
                value={title}
                onChange={e => setTitle(e.target.value)}
                placeholder="A short summary"
                required
              />
            </div>

            <div className="space-y-1.5">
              <Label htmlFor="report-description">Description</Label>
              <textarea
                id="report-description"
                value={description}
                onChange={e => setDescription(e.target.value)}
                placeholder={PLACEHOLDERS[type]}
                rows={6}
                className="min-h-28 w-full resize-y rounded-lg border border-input bg-transparent px-2.5 py-2 text-base outline-none transition-colors placeholder:text-muted-foreground focus-visible:border-ring focus-visible:ring-3 focus-visible:ring-ring/50 md:text-sm dark:bg-input/30"
              />
            </div>

            <div className="space-y-2">
              <label className="flex items-start gap-2 text-sm">
                <input
                  type="checkbox"
                  className="mt-0.5 size-4 rounded border-input accent-primary"
                  checked={includeDetails}
                  onChange={e => {
                    setIncludeDetails(e.target.checked);
                    if (e.target.checked) setPreviewOpen(true);
                  }}
                />
                <span>Include system details</span>
              </label>
              {includeDetails && (
                <details
                  open={previewOpen}
                  onToggle={e => setPreviewOpen(e.currentTarget.open)}
                  className="rounded-md border border-border bg-muted/30 text-xs"
                >
                  <summary className="cursor-pointer px-2 py-1.5 font-medium">System details preview</summary>
                  <pre className="max-h-48 overflow-auto whitespace-pre-wrap break-words border-t border-border px-2 py-1.5 font-mono text-[11px] leading-relaxed text-muted-foreground">
                    {detailsText}
                  </pre>
                </details>
              )}
            </div>

            <p className="text-xs text-muted-foreground">
              This opens GitHub in a new tab. Issues are public; you need a GitHub account.
            </p>
          </DialogBody>

          <DialogFooter>
            <Button type="button" variant="outline" onClick={() => onOpenChange(false)}>Cancel</Button>
            <Button type="submit" disabled={!title.trim()}>Open GitHub issue</Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  );
}
