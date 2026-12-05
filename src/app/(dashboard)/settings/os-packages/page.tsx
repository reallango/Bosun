'use client';

import { useCallback, useEffect, useRef, useState } from 'react';
import { Lock, Package, ShieldAlert, Trash2, Upload } from 'lucide-react';
import { PageHeader } from '@/components/settings/PageHeader';
import { Button } from '@/components/ui/button';
import { LoadingSpinner } from '@/components/shared/LoadingSpinner';
import { useToast } from '@/components/ui/toast';
import { useAuth } from '@/hooks/useAuth';
import { fetchWithAuth } from '@/lib/api/fetchWithAuth';
import { readJson } from '@/lib/api/readJson';

interface OsPackageItem {
  id: string;
  name: string;
  label: string;
  icon: string;
  family: string;
  version: string;
  requiresApi: number;
  source: 'image' | 'db';
  protected: boolean;
  installed: boolean;
  fallbackReason: string | null;
  serversUsing?: number;
}

interface ReviewFile { name: string; size: number; sha256: string }
interface ReviewScript extends ReviewFile { reason: string }

interface ImportReview {
  id: string;
  name: string;
  version: string;
  family: string;
  requiresApi: number;
  installedVersion: string | null;
  files: ReviewFile[];
  scripts: ReviewScript[];
  warnings: string[];
  token: string;
}

type ApiResult<T> = { data?: T; error?: { message?: string; code?: string } };

class ApiError extends Error {
  code?: string;
  constructor(message: string, code?: string) {
    super(message);
    this.code = code;
  }
}

async function api<T>(url: string, init?: RequestInit): Promise<T> {
  const res = await fetchWithAuth(url, init);
  const json = await readJson<ApiResult<T>>(res);
  if (!res.ok || json.error) throw new ApiError(json.error?.message || `HTTP ${res.status}`, json.error?.code);
  return json.data as T;
}

const errText = (err: unknown) => (err instanceof Error ? err.message : undefined);
const kb = (bytes: number) => `${Math.max(1, Math.round(bytes / 1024))} KB`;

/** Settings → OS packages: the built-in and imported OS packages, import with review, and removal. */
export default function OsPackagesPage() {
  const { toast } = useToast();
  const { user } = useAuth();
  const isAdmin = user?.role === 'admin';
  const fileRef = useRef<HTMLInputElement>(null);

  const [packages, setPackages] = useState<OsPackageItem[]>([]);
  const [loading, setLoading] = useState(true);
  const [busy, setBusy] = useState<string | null>(null);
  const [reviewing, setReviewing] = useState<{ file: File; review: ImportReview } | null>(null);
  const [confirmRemove, setConfirmRemove] = useState<OsPackageItem | null>(null);
  const [inUse, setInUse] = useState<{ item: OsPackageItem; message: string } | null>(null);

  const load = useCallback(async () => {
    try {
      const d = await api<OsPackageItem[]>('/api/os-packages?usage=1');
      setPackages(d);
    } catch (err) {
      toast('Failed to load OS packages', { variant: 'error', description: errText(err) });
    } finally {
      setLoading(false);
    }
  }, [toast]);

  useEffect(() => { if (isAdmin) void load(); else setLoading(false); }, [isAdmin, load]);

  const preview = async (file: File) => {
    setBusy('import');
    try {
      const review = await api<ImportReview>('/api/os-packages/import?review=1', {
        method: 'POST', headers: { 'Content-Type': 'application/zip' }, body: file,
      });
      setReviewing({ file, review });
    } catch (err) {
      toast('Import failed', { variant: 'error', description: errText(err) });
    } finally {
      setBusy(null);
      if (fileRef.current) fileRef.current.value = '';
    }
  };

  const confirmImport = async () => {
    const current = reviewing;
    if (!current) return;
    setReviewing(null);
    setBusy('import');
    try {
      const r = await api<{ id: string; version: string }>(`/api/os-packages/import?token=${encodeURIComponent(current.review.token)}`, {
        method: 'POST', headers: { 'Content-Type': 'application/zip' }, body: current.file,
      });
      toast(`Imported ${r.id} ${r.version}`, { variant: 'success' });
      await load();
    } catch (err) {
      toast('Import failed', { variant: 'error', description: errText(err) });
    } finally {
      setBusy(null);
    }
  };

  const remove = async (item: OsPackageItem, force = false) => {
    setBusy(item.id);
    try {
      await api(`/api/os-packages/${encodeURIComponent(item.id)}${force ? '?force=1' : ''}`, { method: 'DELETE' });
      toast('OS package removed', { variant: 'success' });
      setConfirmRemove(null);
      setInUse(null);
      await load();
    } catch (err) {
      if (err instanceof ApiError && err.code === 'IN_USE') setInUse({ item, message: err.message });
      else toast('Remove failed', { variant: 'error', description: errText(err) });
    } finally {
      setBusy(null);
    }
  };

  if (!isAdmin && !loading) {
    return (
      <>
        <PageHeader title="OS packages" />
        <div><p className="text-sm text-muted-foreground">Managing OS packages needs Full access.</p></div>
      </>
    );
  }

  return (
    <>
      <PageHeader
        title="OS packages"
        description="The operating systems Bosun can manage. Linux and Windows are built in; import another one as a zip."
        actions={
          <Button size="sm" onClick={() => fileRef.current?.click()} disabled={busy !== null}>
            <Upload className="mr-1 size-4" /> Import package
          </Button>
        }
      />
      <input ref={fileRef} type="file" accept=".zip,application/zip" className="sr-only" aria-label="Import an OS package zip"
        onChange={e => { const f = e.target.files?.[0]; if (f) void preview(f); }} />

      {loading ? <LoadingSpinner /> : (
        <div className="overflow-x-auto rounded-xl border bg-card">
          <table className="w-full min-w-[720px] text-sm">
            <thead className="border-b bg-muted/40 text-left text-xs uppercase tracking-wide text-muted-foreground">
              <tr>
                <th className="px-4 py-2.5 font-medium">Name</th>
                <th className="px-4 py-2.5 font-medium">Id</th>
                <th className="px-4 py-2.5 font-medium">Version</th>
                <th className="px-4 py-2.5 font-medium">Source</th>
                <th className="px-4 py-2.5 font-medium">Family</th>
                <th className="px-4 py-2.5 font-medium">Servers</th>
                <th className="px-4 py-2.5 font-medium text-right">Actions</th>
              </tr>
            </thead>
            <tbody className="divide-y">
              {packages.map(p => (
                <tr key={p.id} className="align-top">
                  <td className="px-4 py-3">
                    <div className="flex items-center gap-2 font-medium">
                      <Package className="size-4 shrink-0 text-primary" aria-hidden />
                      {p.name}
                      {p.protected && (
                        <span className="inline-flex items-center gap-1 rounded bg-primary/10 px-1.5 py-0.5 text-[10px] uppercase text-primary">
                          <Lock className="size-3" aria-hidden /> protected
                        </span>
                      )}
                    </div>
                    {p.fallbackReason && (
                      <p className="mt-1 flex items-start gap-1 text-xs text-amber-700 dark:text-amber-400" role="status">
                        <ShieldAlert className="mt-0.5 size-3.5 shrink-0" aria-hidden />
                        Image copy in use: {p.fallbackReason}
                      </p>
                    )}
                  </td>
                  <td className="px-4 py-3"><code className="rounded bg-muted px-1 text-xs">{p.id}</code></td>
                  <td className="px-4 py-3">v{p.version}</td>
                  <td className="px-4 py-3">
                    <span className={`rounded px-1.5 py-0.5 text-[10px] uppercase ${p.installed ? 'bg-primary/10 text-primary' : 'bg-muted text-muted-foreground'}`}>
                      {p.installed ? (p.protected ? 'preinstalled' : 'imported') : 'image'}
                    </span>
                  </td>
                  <td className="px-4 py-3 text-muted-foreground">{p.family}</td>
                  <td className="px-4 py-3 text-muted-foreground">{p.serversUsing ?? 0}</td>
                  <td className="px-4 py-3 text-right">
                    {!p.protected && (
                      <Button variant="ghost" size="icon-sm" aria-label={`Remove ${p.name}`} disabled={busy !== null}
                        onClick={() => setConfirmRemove(p)}>
                        <Trash2 className="text-destructive" />
                      </Button>
                    )}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}

      {reviewing && (
        <section className="space-y-3 rounded-xl border border-amber-500/50 bg-amber-500/5 p-4 text-sm" role="alertdialog" aria-label={`Review ${reviewing.review.name} before importing`}>
          <h2 className="font-semibold">Review {reviewing.review.name} v{reviewing.review.version} before importing</h2>
          <p className="text-muted-foreground">
            This package provides the scripts Bosun runs on hosts of this platform. Check every hash below against a source you trust.
          </p>
          <dl className="grid grid-cols-2 gap-x-4 gap-y-1 sm:grid-cols-4">
            <div><dt className="text-xs text-muted-foreground">Id</dt><dd><code>{reviewing.review.id}</code></dd></div>
            <div><dt className="text-xs text-muted-foreground">Family</dt><dd>{reviewing.review.family}</dd></div>
            <div><dt className="text-xs text-muted-foreground">Needs OS API</dt><dd>{reviewing.review.requiresApi}</dd></div>
            <div><dt className="text-xs text-muted-foreground">Installed</dt><dd>{reviewing.review.installedVersion ?? '—'}</dd></div>
          </dl>
          {reviewing.review.warnings.length > 0 && (
            <ul className="list-disc space-y-1 pl-5 text-amber-700 dark:text-amber-400">
              {reviewing.review.warnings.map((w, i) => <li key={i}>{w}</li>)}
            </ul>
          )}
          {reviewing.review.scripts.length > 0 && (
            <div>
              <h3 className="text-xs font-semibold uppercase tracking-wide text-muted-foreground">Script files</h3>
              <ul className="mt-1 space-y-1">
                {reviewing.review.scripts.map(s => (
                  <li key={s.name} className="rounded-lg bg-amber-500/10 p-2 font-mono text-xs">
                    <div className="flex flex-wrap items-center gap-2">
                      <span className="font-semibold">{s.name}</span>
                      <span className="text-muted-foreground">{kb(s.size)} · {s.reason}</span>
                    </div>
                    <div className="break-all text-muted-foreground">{s.sha256}</div>
                  </li>
                ))}
              </ul>
            </div>
          )}
          <div>
            <h3 className="text-xs font-semibold uppercase tracking-wide text-muted-foreground">All files</h3>
            <ul className="mt-1 divide-y rounded-lg border bg-card">
              {reviewing.review.files.map(f => (
                <li key={f.name} className="flex flex-wrap items-center gap-2 px-2 py-1.5 font-mono text-xs">
                  <span className="min-w-0 flex-1 break-all">{f.name}</span>
                  <span className="text-muted-foreground">{kb(f.size)}</span>
                  <span className="break-all text-muted-foreground">{f.sha256}</span>
                </li>
              ))}
            </ul>
          </div>
          <div className="flex justify-end gap-2">
            <Button variant="outline" onClick={() => setReviewing(null)}>Cancel</Button>
            <Button onClick={() => void confirmImport()} disabled={busy !== null}>
              {busy === 'import' ? 'Importing…' : 'Import package'}
            </Button>
          </div>
        </section>
      )}

      {confirmRemove && (
        <div className="flex flex-wrap items-center gap-2 rounded-xl border border-destructive/40 bg-destructive/5 p-3 text-sm" role="alertdialog" aria-label={`Confirm removing ${confirmRemove.name}`}>
          <span className="min-w-0 flex-1">Remove <strong>{confirmRemove.name}</strong>? Hosts of this platform will show &quot;Unknown platform&quot; until a package is installed again.</span>
          <Button variant="destructive" size="sm" onClick={() => void remove(confirmRemove)} disabled={busy !== null}>
            {busy === confirmRemove.id ? 'Removing…' : 'Remove'}
          </Button>
          <Button variant="outline" size="sm" onClick={() => setConfirmRemove(null)}>Cancel</Button>
        </div>
      )}

      {inUse && (
        <div className="flex flex-wrap items-center gap-2 rounded-xl border border-destructive/40 bg-destructive/5 p-3 text-sm" role="alertdialog" aria-label={`Force removal of ${inUse.item.name}`}>
          <span className="min-w-0 flex-1">{inUse.message}</span>
          <Button variant="destructive" size="sm" onClick={() => void remove(inUse.item, true)} disabled={busy !== null}>
            {busy === inUse.item.id ? 'Removing…' : 'Force remove'}
          </Button>
          <Button variant="outline" size="sm" onClick={() => setInUse(null)}>Cancel</Button>
        </div>
      )}
    </>
  );
}
