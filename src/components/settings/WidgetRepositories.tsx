'use client';

import { useMemo, useRef, useState } from 'react';
import { Plus, RefreshCw, Trash2, Upload } from 'lucide-react';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import { Dialog, DialogBody, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from '@/components/ui/dialog';
import { ConfirmActionDialog } from '@/components/widgets/shared/ConfirmActionDialog';
import { useToast } from '@/components/ui/toast';
import { fetchWithAuth } from '@/lib/api/fetchWithAuth';
import { readJson } from '@/lib/api/readJson';
import { channelOptionsWith } from '@/lib/channels';
import { parseRepositoryFile } from '@/lib/widgets/repository-input';

export interface WidgetRepository {
  id: string;
  name: string;
  repo: string;
  path: string;
  stableRef: string;
  devRef: string;
  builtin: boolean;
}

interface Props {
  repositories: WidgetRepository[];
  selectedId: string | null;
  channel: string;
  stableRef?: string;
  devRef?: string;
  disabled?: boolean;
  importDisabled?: boolean;
  refreshing?: boolean;
  onSelect: (id: string) => Promise<void>;
  onChangeChannel: (ref: string) => Promise<void> | void;
  onRefresh: () => Promise<void> | void;
  onImportWidget: () => void;
  onChanged: () => Promise<void>;
}

interface ApiResult<T> { data?: T; error?: { message?: string } }

async function api<T>(url: string, init?: RequestInit): Promise<T> {
  const res = await fetchWithAuth(url, init);
  const json = await readJson<ApiResult<T>>(res);
  if (!res.ok || json.error) throw new Error(json.error?.message || `HTTP ${res.status}`);
  return json.data as T;
}

const blankForm = { name: '', repo: '', path: 'widgets', stableRef: 'main', devRef: 'dev' };

/** Repository and channel picker, manual add, text-file import and removal for widget packages. */
export function WidgetRepositories({
  repositories, selectedId, channel, stableRef, devRef, disabled, importDisabled, refreshing,
  onSelect, onChangeChannel, onRefresh, onImportWidget, onChanged,
}: Props) {
  const { toast } = useToast();
  const fileRef = useRef<HTMLInputElement>(null);
  const [adding, setAdding] = useState(false);
  const [mode, setMode] = useState<'manual' | 'file'>('manual');
  const [form, setForm] = useState(blankForm);
  const [text, setText] = useState('');
  const [busy, setBusy] = useState(false);
  const [removing, setRemoving] = useState<WidgetRepository | null>(null);
  const preview = useMemo(() => parseRepositoryFile(text), [text]);
  const selected = repositories.find(r => r.id === selectedId) ?? null;

  const openAdd = () => {
    setMode('manual');
    setAdding(true);
  };

  const add = async () => {
    setBusy(true);
    try {
      await api('/api/widget-repositories', {
        method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(form),
      });
      toast('Repository added', { variant: 'success' });
      setAdding(false);
      setForm(blankForm);
      await onChanged();
    } catch (err) {
      toast('Could not add repository', { variant: 'error', description: err instanceof Error ? err.message : String(err) });
    } finally { setBusy(false); }
  };

  const importText = async () => {
    setBusy(true);
    try {
      const r = await api<{ created: unknown[]; skipped: { repo: string; reason: string }[]; errors: unknown[] }>('/api/widget-repositories/import', {
        method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ text }),
      });
      toast(`Added ${r.created.length} repositor${r.created.length === 1 ? 'y' : 'ies'}`, {
        variant: 'success',
        description: r.skipped.length ? `${r.skipped.length} skipped: ${r.skipped.map(s => `${s.repo} (${s.reason})`).join(', ')}` : undefined,
      });
      setAdding(false);
      setMode('manual');
      setText('');
      await onChanged();
    } catch (err) {
      toast('Import failed', { variant: 'error', description: err instanceof Error ? err.message : String(err) });
    } finally { setBusy(false); }
  };

  const remove = async () => {
    if (!removing) return;
    await api(`/api/widget-repositories/${encodeURIComponent(removing.id)}`, { method: 'DELETE' });
    toast('Repository removed', { variant: 'success' });
    setRemoving(null);
    await onChanged();
  };

  const readFile = async (file: File) => {
    setText(await file.text());
    if (fileRef.current) fileRef.current.value = '';
  };

  const modeClass = (id: 'manual' | 'file') => `flex items-center justify-center gap-1.5 rounded-md px-2 py-1 text-xs font-medium transition-colors ${
    mode === id ? 'bg-background text-foreground shadow-sm' : 'text-muted-foreground hover:text-foreground'
  }`;

  return (
    <>
      <div className="rounded-xl border bg-card p-3 text-sm">
        <div className="grid grid-cols-1 gap-x-3 gap-y-2 sm:grid-cols-[5.5rem_minmax(0,1fr)_auto] sm:items-center">
          <label htmlFor="widget-repository" className="font-medium">Repository</label>
          <div className="flex min-w-0 flex-wrap items-center gap-2">
            <select id="widget-repository" className="form-select h-8 w-full min-w-0 sm:w-auto sm:max-w-[20rem]" value={selectedId ?? ''} disabled={disabled || busy || !repositories.length}
              onChange={e => void onSelect(e.target.value)} aria-label="Package repository">
              {repositories.map(r => <option key={r.id} value={r.id}>{r.name} ({r.repo})</option>)}
            </select>
            {selected && <span className="text-xs text-muted-foreground">folder <code className="break-all rounded bg-muted px-1">{selected.path}</code></span>}
            {selected && !selected.builtin && (
              <Button variant="ghost" size="icon-sm" className="shrink-0" onClick={() => setRemoving(selected)} disabled={disabled || busy} aria-label={`Remove ${selected.name}`} title="Remove repository">
                <Trash2 className="text-destructive" />
              </Button>
            )}
          </div>
          <div className="flex flex-wrap items-center gap-2 sm:justify-self-end">
            <Button variant="outline" size="sm" className="shrink-0" onClick={openAdd} disabled={disabled || busy}>
              <Plus /> Add repository
            </Button>
          </div>
        </div>

        <div className="mt-3 grid grid-cols-1 gap-x-3 gap-y-2 border-t pt-3 sm:grid-cols-[5.5rem_minmax(0,1fr)_auto] sm:items-center">
          <label htmlFor="widget-channel" className="font-medium">Channel</label>
          <div className="flex min-w-0 flex-wrap items-center gap-2">
            <select id="widget-channel" className="form-select h-8 w-full min-w-0 sm:w-auto" value={channel} disabled={disabled}
              onChange={e => void onChangeChannel(e.target.value)} aria-label="Package channel">
              {channelOptionsWith(channel, stableRef, devRef).map(o => <option key={o.value} value={o.value}>{o.label}</option>)}
            </select>
          </div>
          <div className="flex flex-wrap items-center gap-2 sm:justify-self-end">
            <Button variant="outline" size="sm" className="shrink-0" onClick={() => void onRefresh()} disabled={disabled || refreshing}>
              <RefreshCw className={refreshing ? 'animate-spin motion-reduce:animate-none' : ''} /> Refresh
            </Button>
            <Button variant="outline" size="sm" className="shrink-0" onClick={onImportWidget} disabled={importDisabled ?? disabled}>
              <Upload /> Import widget
            </Button>
          </div>
        </div>
      </div>

      <Dialog open={adding} onOpenChange={open => { if (!busy) setAdding(open); }}>
        <DialogContent size={mode === 'file' ? 'lg' : 'md'}>
          <DialogHeader>
            <DialogTitle>Add a widget repository</DialogTitle>
            <DialogDescription>
              Packages from a repository can run commands on your servers. Only add repositories you trust.
            </DialogDescription>
          </DialogHeader>
          <DialogBody className="space-y-3">
            <div role="tablist" aria-label="How to add repositories" className="grid grid-cols-2 gap-1 rounded-lg bg-muted p-1">
              <button type="button" role="tab" aria-selected={mode === 'manual'} onClick={() => setMode('manual')} className={modeClass('manual')}>
                Enter manually
              </button>
              <button type="button" role="tab" aria-selected={mode === 'file'} onClick={() => setMode('file')} className={modeClass('file')}>
                <Upload className="size-3.5" /> Import from file
              </button>
            </div>

            {mode === 'manual' ? (
              <div role="tabpanel" aria-label="Enter manually" className="space-y-3">
                <div className="space-y-1.5"><Label htmlFor="repo-name">Name</Label><Input id="repo-name" value={form.name} onChange={e => setForm({ ...form, name: e.target.value })} placeholder="Acme widgets" /></div>
                <div className="space-y-1.5"><Label htmlFor="repo-url">GitHub repository</Label><Input id="repo-url" value={form.repo} onChange={e => setForm({ ...form, repo: e.target.value })} placeholder="owner/name or https://github.com/owner/name" /></div>
                <div className="grid gap-3 sm:grid-cols-3">
                  <div className="space-y-1.5"><Label htmlFor="repo-path">Path</Label><Input id="repo-path" value={form.path} onChange={e => setForm({ ...form, path: e.target.value })} placeholder="widgets" /></div>
                  <div className="space-y-1.5"><Label htmlFor="repo-stable">Stable branch</Label><Input id="repo-stable" value={form.stableRef} onChange={e => setForm({ ...form, stableRef: e.target.value })} placeholder="main" /></div>
                  <div className="space-y-1.5"><Label htmlFor="repo-dev">Dev branch</Label><Input id="repo-dev" value={form.devRef} onChange={e => setForm({ ...form, devRef: e.target.value })} placeholder="dev" /></div>
                </div>
              </div>
            ) : (
              <div role="tabpanel" aria-label="Import from file" className="space-y-3">
                <p className="text-xs text-muted-foreground">
                  A .txt file with one repository per line: <code>[name =] owner/name-or-URL [path] [stable] [dev]</code>. Blank lines and # comments are ignored.
                </p>
                <input ref={fileRef} type="file" accept=".txt,text/plain" className="block w-full text-sm" aria-label="Repository list file"
                  onChange={e => { const f = e.target.files?.[0]; if (f) void readFile(f); }} />
                <div className="space-y-1.5">
                  <Label htmlFor="repo-text">File contents</Label>
                  <textarea id="repo-text" value={text} onChange={e => setText(e.target.value)} rows={7}
                    className="w-full rounded-md border border-input bg-transparent px-2 py-1.5 font-mono text-xs" placeholder="Acme = https://github.com/acme/widgets packages main dev" />
                </div>
                {preview.rows.length > 0 && (
                  <div className="rounded-md border">
                    <div className="border-b px-2 py-1 text-xs font-medium">{preview.rows.length} repositor{preview.rows.length === 1 ? 'y' : 'ies'} to add</div>
                    <ul className="max-h-40 overflow-auto p-2 text-xs">
                      {preview.rows.map(r => <li key={r.repo}><span className="font-medium">{r.name}</span> · {r.repo} · <code>{r.path}</code> · Stable {r.stableRef} · Dev {r.devRef}</li>)}
                    </ul>
                  </div>
                )}
                {preview.errors.length > 0 && (
                  <ul className="space-y-1 rounded-md border border-destructive/30 bg-destructive/10 p-2 text-xs text-destructive">
                    {preview.errors.map(e => <li key={`${e.line}-${e.error}`}>Line {e.line}: {e.error} <span className="text-muted-foreground">({e.text})</span></li>)}
                  </ul>
                )}
              </div>
            )}
          </DialogBody>
          <DialogFooter>
            <Button variant="outline" onClick={() => setAdding(false)} disabled={busy}>Cancel</Button>
            {mode === 'manual' ? (
              <Button onClick={add} disabled={busy || !form.repo.trim()}>{busy ? 'Adding…' : 'Add repository'}</Button>
            ) : (
              <Button onClick={importText} disabled={busy || preview.rows.length === 0}>{busy ? 'Adding…' : `Add ${preview.rows.length || ''} repositor${preview.rows.length === 1 ? 'y' : 'ies'}`}</Button>
            )}
          </DialogFooter>
        </DialogContent>
      </Dialog>

      <ConfirmActionDialog
        open={!!removing}
        onOpenChange={open => !open && setRemoving(null)}
        title={`Remove ${removing?.name ?? 'repository'}?`}
        description={<>It leaves the list of sources. Packages already installed from it stay installed and keep working.</>}
        confirmLabel="Remove repository"
        destructive
        onConfirm={remove}
      />
    </>
  );
}
