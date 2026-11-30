'use client';

import { useEffect, useMemo, useState, type FormEvent } from 'react';
import { Copy } from 'lucide-react';
import { useTheme } from '@/providers/ThemeProvider';
import { Button } from '@/components/ui/button';
import { useToast } from '@/components/ui/toast';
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
import { fetchWithAuth } from '@/lib/api/fetchWithAuth';
import { readJson } from '@/lib/api/readJson';
import {
  buildIssueUrl, compactSystemDetails, detailSections, systemDetails, type IssueType, type PageWidgetInput,
} from '@/lib/report-issue';
import type { DiagnosticsReport } from '@/lib/diagnostics/types';
import { listPageWidgets } from '@/lib/diagnostics/page-widgets';
import { recentBrowserErrors } from '@/lib/diagnostics/browser-errors';
import { scrub } from '@/lib/diagnostics/scrub';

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
  const { toast } = useToast();
  const [type, setType] = useState<IssueType>('bug');
  const [title, setTitle] = useState('');
  const [description, setDescription] = useState('');
  const [includeDetails, setIncludeDetails] = useState(true);
  const [previewOpen, setPreviewOpen] = useState(true);
  const [health, setHealth] = useState<HealthResponse | null>(null);
  const [diagnostics, setDiagnostics] = useState<DiagnosticsReport | null>(null);
  const [diagnosticsLoading, setDiagnosticsLoading] = useState(false);
  const [diagnosticsError, setDiagnosticsError] = useState<string | null>(null);
  const [pageWidgets, setPageWidgets] = useState<PageWidgetInput[]>([]);
  const [browserErrors, setBrowserErrors] = useState<string[]>([]);
  const [pathname, setPathname] = useState('/');
  const [userAgent, setUserAgent] = useState('');
  const [viewport, setViewport] = useState<{ width: number; height: number } | null>(null);

  useEffect(() => {
    if (!open) return;
    setPathname(window.location.pathname);
    setUserAgent(navigator.userAgent);
    setViewport({ width: window.innerWidth, height: window.innerHeight });
    setPreviewOpen(true);
    setBrowserErrors(recentBrowserErrors());

    const widgets = listPageWidgets();
    setPageWidgets(widgets.map(w => ({ type: w.type, look: w.look })));
    const types = Array.from(new Set(widgets.map(w => w.type)));

    let cancelled = false;
    void fetch('/api/health', { cache: 'no-store' })
      .then(async res => {
        if (!res.ok) throw new Error(`Health check failed: ${res.status}`);
        return await res.json() as HealthResponse;
      })
      .then(data => { if (!cancelled) setHealth(data); })
      .catch(() => { if (!cancelled) setHealth(null); });

    setDiagnosticsLoading(true);
    setDiagnosticsError(null);
    const query = types.length ? `?types=${encodeURIComponent(types.join(','))}` : '';
    void fetchWithAuth(`/api/diagnostics/report${query}`, { cache: 'no-store' })
      .then(async res => {
        const json = await readJson<{ data?: DiagnosticsReport; error?: { message?: string } }>(res);
        if (!res.ok || !json.data) throw new Error(json.error?.message || `Diagnostics failed: ${res.status}`);
        return json.data;
      })
      .then(data => { if (!cancelled) setDiagnostics(data); })
      .catch(err => { if (!cancelled) setDiagnosticsError(scrub(err instanceof Error ? err.message : String(err))); })
      .finally(() => { if (!cancelled) setDiagnosticsLoading(false); });

    return () => { cancelled = true; };
  }, [open]);

  const detailsInput = useMemo(() => ({
    version: health?.version?.version,
    commit: health?.version?.short || health?.version?.commit,
    channel: health?.version?.channel,
    widgetApiLevel: health?.widget_api_level,
    pathname,
    userAgent,
    viewport,
    theme,
    diagnostics,
    pageWidgets: pageWidgets.length ? pageWidgets : null,
    browserErrors,
  }), [health, pathname, userAgent, viewport, theme, diagnostics, pageWidgets, browserErrors]);

  const sections = useMemo(() => detailSections(detailsInput), [detailsInput]);
  const detailsText = useMemo(() => systemDetails(detailsInput), [detailsInput]);
  const compactText = useMemo(() => compactSystemDetails(detailsInput), [detailsInput]);

  const copyDetails = async () => {
    try {
      await navigator.clipboard.writeText(detailsText);
      toast('Full details copied', { variant: 'success' });
    } catch {
      toast('Could not copy the details', { variant: 'error' });
    }
  };

  const submit = (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    const cleanTitle = title.trim();
    if (!cleanTitle) return;
    const url = buildIssueUrl({
      type,
      title: cleanTitle,
      description,
      details: includeDetails ? detailsText : null,
      compactDetails: includeDetails ? compactText : null,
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
                  <div className="max-h-56 overflow-auto border-t border-border">
                    {sections.map(section => (
                      <section key={section.title} className="border-b border-border/60 px-2 py-1.5 last:border-b-0">
                        <h4 className="text-[10px] font-semibold uppercase tracking-wide text-foreground/70">{section.title}</h4>
                        <pre className="whitespace-pre-wrap break-words font-mono text-[11px] leading-relaxed text-muted-foreground">
                          {section.lines.join('\n')}
                        </pre>
                      </section>
                    ))}
                  </div>
                  <div className="flex items-center justify-between gap-2 border-t border-border px-2 py-1.5">
                    <span className="text-[11px] text-muted-foreground">
                      {diagnosticsLoading
                        ? 'Loading diagnostics…'
                        : diagnosticsError
                          ? `Some details are unavailable: ${diagnosticsError}`
                          : 'Safe to share: no server names, addresses or secrets.'}
                    </span>
                    <Button type="button" variant="outline" size="sm" onClick={copyDetails}>
                      <Copy className="size-3.5" />
                      Copy full details
                    </Button>
                  </div>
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
