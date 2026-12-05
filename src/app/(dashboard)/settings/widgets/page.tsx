'use client';

import { useCallback, useEffect, useRef, useState } from 'react';
import Link from 'next/link';
import { Download, KeyRound, Lock, Package, Settings as Cog, Trash2, TriangleAlert } from 'lucide-react';
import { PageHeader } from '@/components/settings/PageHeader';
import { Button } from '@/components/ui/button';
import { LoadingSpinner } from '@/components/shared/LoadingSpinner';
import { useToast } from '@/components/ui/toast';
import { useAuth } from '@/hooks/useAuth';
import { fetchWithAuth } from '@/lib/api/fetchWithAuth';
import { readJson } from '@/lib/api/readJson';
import WidgetTypeSettings, { WidgetTypeRow } from '@/components/settings/WidgetTypeSettings';
import PackageSecrets from '@/components/settings/PackageSecrets';
import { ConfirmActionDialog } from '@/components/widgets/shared/ConfirmActionDialog';
import { WidgetRepositories, type WidgetRepository } from '@/components/settings/WidgetRepositories';
import { channelName } from '@/lib/channels';
import { WIDGET_API_LEVEL } from '@/lib/widgets/api-level';
import type { ApiLevelBanner, BlockedUpdate } from '@/lib/widgets/api-level-status';
import { platformLabel, usePlatforms } from '@/hooks/usePlatforms';

interface InstalledItem {
  id: string;
  name: string;
  version: string;
  description: string;
  author: string;
  system: boolean;
  source: 'system' | 'github' | 'upload' | 'bundled';
  sourceRef: string | null;
  /** The GitHub repository a github package came from. */
  sourceRepo: string | null;
  widgetTypes: string[];
  permissions: string[];
  /** The widget API level this package needs. */
  requiresApi: number;
  secrets?: { id: string; label: string; description: string }[];
}

interface AvailableItem {
  id: string;
  name: string;
  version: string;
  description: string;
  author: string;
  widgetTypes: string[];
  permissions: string[];
  /** The widget API level this package needs. */
  requiresApi: number;
  installedVersion: string | null;
  upgradable: boolean;
  /** The repository the installed package came from, and whether this one is a different repository. */
  installedRepository?: string | null;
  differentRepository?: boolean;
  /** False when this Bosun is too old for the package; `blockedReason` says why. */
  installable: boolean;
  blockedReason: string | null;
  /** Fingerprint of the reviewed manifest; the install request sends it back so nothing else gets installed. */
  manifestHash: string;
  /** Installing replaces a package from another source or author, so the secrets stored for it are deleted. */
  secretsWillBeCleared?: boolean;
  review: PackageReview;
}

interface PackageReview {
  widgets: {
    type: string; name: string;
    commands: { what: string; as: 'service' | 'shell' | 'terminal'; command: string; permission?: string; confirm: boolean; [key: string]: unknown }[];
    scripts: { id: string; as: 'service' | 'shell'; timeoutSec: number; params: string[]; secrets?: string[]; usedBy: string[]; files: { platform: string; file: string; sha256?: string; text?: string; truncated?: boolean }[] }[];
  }[];
  permissions: { id: string; label: string; risk: string; defaultLevel: string }[];
  network: string[];
  runsAsService: boolean;
  commandCount: number;
}

/** What the admin confirms before a package is installed. */
type Reviewing =
  | { kind: 'github'; item: AvailableItem; name: string; version: string; upgrade: boolean; replace?: boolean; secretsWillBeCleared?: boolean; review: PackageReview }
  | { kind: 'zip'; file: File; name: string; version: string; installedVersion: string | null; secretsWillBeCleared?: boolean; review: PackageReview };

interface SourceInfo { repo: string; ref: string; refs: string[]; repository: WidgetRepository }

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

/**
 * Settings → Widgets: widget packages. Available packages (the `widgets/` folder of the Bosun
 * repository on the chosen branch) are on the left, installed ones on the right. System widgets
 * are built in: they show their version but cannot be removed or upgraded here.
 */
/** Extra platform-specific command variants a review command carries (for example its Windows form). */
function commandVariants(command: Record<string, unknown>): { platform: string; command: string }[] {
  return Object.entries(command)
    .filter(([key, value]) => key.endsWith('Command') && typeof value === 'string')
    .map(([key, value]) => ({ platform: key.slice(0, -'Command'.length), command: value as string }));
}

export default function WidgetPackagesPage() {
  const { toast } = useToast();
  const platforms = usePlatforms();
  const { user } = useAuth();
  const isAdmin = user?.role === 'admin';
  const fileRef = useRef<HTMLInputElement>(null);

  const [installed, setInstalled] = useState<InstalledItem[]>([]);
  const [repositories, setRepositories] = useState<WidgetRepository[]>([]);
  const [source, setSource] = useState<SourceInfo | null>(null);
  const [available, setAvailable] = useState<AvailableItem[]>([]);
  const [apiLevel, setApiLevel] = useState(WIDGET_API_LEVEL);
  const [banner, setBanner] = useState<ApiLevelBanner | null>(null);
  const [installedBanner, setInstalledBanner] = useState<ApiLevelBanner | null>(null);
  const [blockedUpdates, setBlockedUpdates] = useState<Record<string, BlockedUpdate | null>>({});
  const [skipped, setSkipped] = useState<{ dir: string; error: string }[]>([]);
  const [availableError, setAvailableError] = useState('');
  const [loading, setLoading] = useState(true);
  const [loadingAvailable, setLoadingAvailable] = useState(false);
  const [busy, setBusy] = useState<string | null>(null);
  const [confirmRemove, setConfirmRemove] = useState<string | null>(null);
  const [reviewing, setReviewing] = useState<Reviewing | null>(null);
  // A zip that is older than the installed version, held until the admin confirms replacing it.
  const [replacePrompt, setReplacePrompt] = useState<{ file: File; message: string } | null>(null);
  // A package installed from another repository, held until the admin confirms replacing that code.
  const [crossRepoPrompt, setCrossRepoPrompt] = useState<{ item: AvailableItem; upgrade: boolean } | null>(null);
  const [rows, setRows] = useState<Record<string, WidgetTypeRow>>({});
  const [openCog, setOpenCog] = useState<string | null>(null);
  const [openSecrets, setOpenSecrets] = useState<string | null>(null);

  const proceedInstall = (p: AvailableItem, upgrade: boolean, replace = false) => {
    if (p.review.commandCount === 0 && !p.secretsWillBeCleared) void install(p, upgrade, replace);
    else setReviewing({ kind: 'github', item: p, name: p.name, version: p.version, upgrade, replace, secretsWillBeCleared: p.secretsWillBeCleared, review: p.review });
  };

  const askInstall = (p: AvailableItem, upgrade: boolean) => {
    if (p.differentRepository) setCrossRepoPrompt({ item: p, upgrade });
    else proceedInstall(p, upgrade);
  };

  const loadInstalled = useCallback(async () => {
    try {
      const d = await api<{ installed: InstalledItem[]; source: SourceInfo; repositories: WidgetRepository[]; apiLevel?: number; banner?: ApiLevelBanner | null }>('/api/widget-packages');
      setInstalled(d.installed);
      setSource(d.source);
      setRepositories(d.repositories);
      setApiLevel(d.apiLevel ?? WIDGET_API_LEVEL);
      setInstalledBanner(d.banner ?? null);
      const w = await api<{ widgets: WidgetTypeRow[] }>('/api/custom-widgets');
      setRows(Object.fromEntries(w.widgets.map(r => [r.type, r])));
    } catch (err) {
      toast('Failed to load widget packages', { variant: 'error', description: errText(err) });
    } finally {
      setLoading(false);
    }
  }, [toast]);

  const loadAvailable = useCallback(async (refresh = false) => {
    setLoadingAvailable(true);
    setAvailableError('');
    try {
      const d = await api<{
        packages: AvailableItem[]; skipped: { dir: string; error: string }[]; apiLevel?: number;
        banner?: ApiLevelBanner | null; installed?: { id: string; blockedUpdate: BlockedUpdate | null }[];
      }>(`/api/widget-packages/available${refresh ? '?refresh=1' : ''}`);
      setAvailable(d.packages);
      setSkipped(d.skipped);
      setApiLevel(d.apiLevel ?? WIDGET_API_LEVEL);
      setBanner(d.banner ?? null);
      setBlockedUpdates(Object.fromEntries((d.installed ?? []).map(p => [p.id, p.blockedUpdate])));
    } catch (err) {
      setAvailable([]);
      setSkipped([]);
      setBanner(null);
      setBlockedUpdates({});
      setAvailableError(errText(err) || 'Could not load the list');
    } finally {
      setLoadingAvailable(false);
    }
  }, []);

  useEffect(() => { if (isAdmin) { loadInstalled(); loadAvailable(); } else setLoading(false); }, [isAdmin, loadInstalled, loadAvailable]);

  const refreshAll = async (forceRemote = false) => {
    await Promise.all([loadInstalled(), loadAvailable(forceRemote)]);
  };

  const changeRef = async (ref: string) => {
    setBusy('ref');
    try {
      await api('/api/widget-packages/settings', { method: 'PUT', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ ref }) });
      await refreshAll(true);
    } catch (err) {
      toast('Could not change the channel', { variant: 'error', description: errText(err) });
    } finally {
      setBusy(null);
    }
  };

  const changeRepository = async (repoId: string) => {
    setBusy('repo');
    try {
      await api('/api/widget-packages/settings', { method: 'PUT', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ repo_id: repoId }) });
      await refreshAll(true);
    } catch (err) {
      toast('Could not change the repository', { variant: 'error', description: errText(err) });
    } finally {
      setBusy(null);
    }
  };

  const install = async (p: AvailableItem, upgrade: boolean, replace = false) => {
    setBusy(p.id);
    try {
      // The version and fingerprint of what was reviewed: the server refuses the install if the branch now holds something else.
      const r = await api<{ secretsCleared?: boolean }>('/api/widget-packages/install', {
        method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ id: p.id, version: p.version, manifestHash: p.manifestHash, replace }),
      });
      toast(upgrade ? 'Package upgraded' : 'Package installed', { variant: 'success', description: r?.secretsCleared ? 'The secrets stored for the previous package were cleared.' : undefined });
      await refreshAll();
    } catch (err) {
      toast(upgrade ? 'Upgrade failed' : 'Install failed', { variant: 'error', description: errText(err) });
      if (err instanceof ApiError && err.code === 'CHANGED_SINCE_REVIEW') await loadAvailable(true);
      if (err instanceof ApiError && err.code === 'REPO_CHANGED') setCrossRepoPrompt({ item: p, upgrade });
    } finally {
      setBusy(null);
    }
  };

  // Zip imports are checked first (dry run) so the admin can review what the package runs before anything is installed.
  const previewZip = async (file: File) => {
    setBusy('import');
    try {
      const r = await api<{ name: string; version: string; installedVersion: string | null; secretsWillBeCleared?: boolean; review: PackageReview }>('/api/widget-packages/import?dry_run=1', {
        method: 'POST', headers: { 'Content-Type': 'application/zip' }, body: file,
      });
      if (r.review.commandCount === 0 && !r.secretsWillBeCleared) { setBusy(null); await importZip(file); return; }
      setReviewing({ kind: 'zip', file, name: r.name, version: r.version, installedVersion: r.installedVersion, secretsWillBeCleared: r.secretsWillBeCleared, review: r.review });
    } catch (err) {
      toast('Import failed', { variant: 'error', description: errText(err) });
    } finally {
      setBusy(null);
      if (fileRef.current) fileRef.current.value = '';
    }
  };

  const confirmReview = async () => {
    const r = reviewing;
    setReviewing(null);
    if (!r) return;
    if (r.kind === 'github') await install(r.item, r.upgrade, r.replace);
    else await importZip(r.file, r.installedVersion !== null);
  };

  const importZip = async (file: File, replace = false): Promise<void> => {
    setBusy('import');
    try {
      const r = await api<{ id: string; version: string; secretsCleared?: boolean }>(`/api/widget-packages/import${replace ? '?replace=1' : ''}`, {
        method: 'POST', headers: { 'Content-Type': 'application/zip' }, body: file,
      });
      toast(`Imported ${r.id} ${r.version}`, { variant: 'success', description: r.secretsCleared ? 'The secrets stored for the previous package were cleared.' : undefined });
      await refreshAll();
    } catch (err) {
      if (err instanceof ApiError && err.code === 'NOT_NEWER' && !replace) {
        setReplacePrompt({ file, message: err.message });
      } else {
        toast('Import failed', { variant: 'error', description: errText(err) });
      }
    } finally {
      setBusy(null);
      if (fileRef.current) fileRef.current.value = '';
    }
  };

  const remove = async (id: string, withWidgets: boolean) => {
    setBusy(id);
    try {
      const r = await api<{ removedWidgets: number }>(`/api/widget-packages/${encodeURIComponent(id)}${withWidgets ? '?remove_widgets=1' : ''}`, { method: 'DELETE' });
      toast(r.removedWidgets ? `Package removed with ${r.removedWidgets} widget${r.removedWidgets === 1 ? '' : 's'}` : 'Package removed', { variant: 'success' });
      setConfirmRemove(null);
      await refreshAll();
    } catch (err) {
      toast('Remove failed', { variant: 'error', description: errText(err) });
    } finally {
      setBusy(null);
    }
  };

  const system = installed.filter(p => p.system);
  const added = installed.filter(p => !p.system);
  const warning = banner ?? installedBanner;

  if (!isAdmin && !loading) {
    return (
      <>
        <PageHeader title="Widgets" />
        <div><p className="text-sm text-muted-foreground">Managing widget packages needs Full access.</p></div>
      </>
    );
  }

  return (
    <>
      <PageHeader
        title="Widgets"
        description="Install, update and configure widget packages."
        actions={<span className="rounded-md border bg-muted px-2 py-1 text-xs text-muted-foreground">Widget API {apiLevel}</span>}
      />
      <div className="space-y-4">
        {warning && (
          <div role="status" className="flex items-start gap-2 rounded-md border border-yellow-500/40 bg-yellow-500/10 p-3 text-sm">
            <TriangleAlert className="mt-0.5 size-4 shrink-0 text-yellow-700 dark:text-yellow-400" aria-hidden />
            <p>{warning.message} <Link className="underline" href="/settings/updates">Settings → Updates</Link></p>
          </div>
        )}
        <p className="text-sm text-muted-foreground">
          Widget packages add widgets and the permissions they need. Available packages come from the folder chosen under a repository&apos;s Stable or Dev channel;
          you can also import a package zip. System widgets are built in to Bosun. Use the cog of an installed widget to change its sizes, refresh interval and platforms.
        </p>

        <WidgetRepositories
          repositories={repositories}
          selectedId={source?.repository.id ?? null}
          channel={source?.ref ?? 'main'}
          stableRef={source?.repository.stableRef}
          devRef={source?.repository.devRef}
          disabled={busy !== null || !source}
          importDisabled={busy !== null}
          refreshing={loadingAvailable}
          onSelect={changeRepository}
          onChangeChannel={changeRef}
          onRefresh={() => refreshAll(true)}
          onImportWidget={() => fileRef.current?.click()}
          onChanged={() => refreshAll(true)}
        />
        <input ref={fileRef} type="file" accept=".zip,application/zip" className="sr-only" aria-label="Import a widget package zip"
          onChange={e => { const f = e.target.files?.[0]; if (f) previewZip(f); }} />

        {reviewing && (
          <section className="space-y-3 rounded-xl border border-amber-500/50 bg-amber-500/5 p-4 text-sm" role="alertdialog" aria-label={`Review ${reviewing.name} before installing`}>
            <h2 className="font-semibold">
              Review {reviewing.name} v{reviewing.version} before installing
            </h2>
            <p className="text-muted-foreground">
              This package runs commands on your servers, from widgets or when someone with the matching permission uses an action.
              {reviewing.review.runsAsService && <> Some run as the <strong>privileged service account</strong> (unrestricted sudo).</>} Only install packages you trust.
            </p>
            {reviewing.review.widgets.map(w => (
              <div key={w.type} className="space-y-1.5">
                <div className="font-medium">{w.name} <code className="rounded bg-muted px-1 text-xs">{w.type}</code></div>
                <ul className="space-y-1.5">
                  {w.commands.map((c, i) => (
                    <li key={i} className="rounded-lg bg-muted/60 p-2">
                      <div className="flex flex-wrap items-center gap-2 text-xs">
                        <span className="font-medium">{c.what}</span>
                        <span className={`rounded px-1 uppercase ${c.as === 'service' ? 'bg-amber-500/20 text-amber-700 dark:text-amber-400' : 'bg-muted text-muted-foreground'}`}>
                          {c.as === 'service' ? 'service account' : c.as === 'terminal' ? 'web terminal' : 'non-admin account'}
                        </span>
                        {c.permission && <span className="text-muted-foreground">needs <code>{c.permission}</code></span>}
                        {c.confirm && <span className="text-muted-foreground">asks to confirm</span>}
                      </div>
                      <pre className="mt-1 overflow-x-auto whitespace-pre-wrap break-all font-mono text-xs">{c.command}</pre>
                      {commandVariants(c).map(v => (
                        <pre key={v.platform} className="mt-1 overflow-x-auto whitespace-pre-wrap break-all font-mono text-xs">
                          <span className="text-muted-foreground">{platformLabel(platforms, v.platform)}: </span>{v.command}
                        </pre>
                      ))}
                    </li>
                  ))}
                </ul>
                {w.scripts.length > 0 && (
                  <div className="space-y-1.5">
                    <div className="text-xs font-medium text-muted-foreground">Scripts of this widget</div>
                    <ul className="space-y-1.5">
                      {w.scripts.map(s => (
                        <li key={s.id} className="rounded-lg bg-muted/60 p-2 text-xs">
                          <div className="flex flex-wrap items-center gap-2">
                            <code className="font-medium">{s.id}</code>
                            <span className={`rounded px-1 uppercase ${s.as === 'service' ? 'bg-amber-500/20 text-amber-700 dark:text-amber-400' : 'bg-muted text-muted-foreground'}`}>
                              {s.as === 'service' ? 'service account' : 'non-admin account'}
                            </span>
                            <span className="text-muted-foreground">up to {s.timeoutSec} s{s.params.length ? `, takes ${s.params.join(', ')}` : ''}{s.secrets?.length ? `, receives the secret ${s.secrets.join(', ')}` : ''}</span>
                          </div>
                          {s.usedBy.length > 0 && <div className="mt-0.5 text-muted-foreground">Used by {s.usedBy.join('; ')}</div>}
                          {s.files.map(f => (
                            <details key={f.file} className="mt-1">
                              <summary className="cursor-pointer">
                                {platformLabel(platforms, f.platform)}: <code>{f.file}</code>
                                {f.sha256 && <span className="text-muted-foreground"> sha256 {f.sha256.slice(0, 16)}…</span>}
                              </summary>
                              {f.text !== undefined
                                ? <pre className="mt-1 max-h-64 overflow-auto whitespace-pre-wrap break-all font-mono">{f.text}{f.truncated ? '\n… (shortened)' : ''}</pre>
                                : <p className="mt-1 text-muted-foreground">The text is shown when you import the package as a zip.</p>}
                            </details>
                          ))}
                        </li>
                      ))}
                    </ul>
                  </div>
                )}
              </div>
            ))}
            {reviewing.secretsWillBeCleared && (
              <p className="text-xs font-medium text-amber-700 dark:text-amber-400">
                This replaces an installed package with the same id from another source or author. The secrets stored for it will be cleared; set them again afterwards if you trust this package with them.
              </p>
            )}
            {reviewing.review.network.length > 0 && (
              <p className="text-xs text-muted-foreground">
                May contact over https: {reviewing.review.network.map(h => <code key={h} className="mr-1 rounded bg-muted px-1">{h}</code>)}
              </p>
            )}
            {reviewing.review.permissions.length > 0 && (
              <p className="text-xs text-muted-foreground">
                Adds permissions: {reviewing.review.permissions.map(p => `${p.label} (${p.risk} risk)`).join(', ')}. Nobody holds them until you grant them in a permission group.
              </p>
            )}
            <div className="flex flex-wrap gap-2">
              <Button size="sm" onClick={confirmReview} disabled={busy !== null}>
                {reviewing.kind === 'github'
                  ? (reviewing.replace ? 'Replace' : reviewing.upgrade ? 'Upgrade' : 'Install')
                  : reviewing.installedVersion ? 'Replace installed version' : 'Install'}
              </Button>
              <Button size="sm" variant="outline" onClick={() => setReviewing(null)}>Cancel</Button>
            </div>
          </section>
        )}

        {loading ? <LoadingSpinner /> : (
          <div className="grid grid-cols-1 gap-4 lg:grid-cols-2">
            <section aria-labelledby="available-h" className="space-y-3">
              <h2 id="available-h" className="text-sm font-semibold">Available</h2>
              {loadingAvailable && available.length === 0 ? <LoadingSpinner /> : availableError ? (
                <div className="rounded-xl border border-dashed p-4 text-sm text-destructive" role="alert">{availableError}</div>
              ) : available.length === 0 ? (
                <div className="rounded-xl border border-dashed py-10 text-center text-sm text-muted-foreground">
                  No packages on the <strong>{channelName(source?.ref, source?.repository.stableRef, source?.repository.devRef)}</strong> channel yet
                </div>
              ) : (
                <ul className="space-y-3">
                  {available.map(p => (
                    <li key={p.id} className="rounded-xl border bg-card p-4">
                      <div className="flex flex-wrap items-start gap-3">
                        <Package className="mt-0.5 size-4 shrink-0 text-primary" aria-hidden />
                        <div className="min-w-0 flex-1">
                          <div className="flex flex-wrap items-center gap-2">
                            <span className="font-medium">{p.name}</span>
                            <span className="rounded bg-muted px-1 text-xs">v{p.version}</span>
                            <span className={`text-xs ${p.requiresApi > apiLevel ? 'text-destructive' : 'text-muted-foreground'}`}>needs API {p.requiresApi}</span>
                            {p.installedVersion && !p.upgradable && !p.differentRepository && <span className="rounded bg-green-500/15 px-1 text-[10px] uppercase text-green-700 dark:text-green-400">installed</span>}
                          </div>
                          {p.description && <p className="mt-0.5 text-sm text-muted-foreground">{p.description}</p>}
                          {p.differentRepository && (
                            <p className="mt-1 text-xs text-amber-700 dark:text-amber-400">
                              Installed from {p.installedRepository || 'another repository'}; this package is from {source?.repository.repo}.
                            </p>
                          )}
                          {!p.installable && p.blockedReason && (
                            <p className="mt-1 text-xs text-destructive" role="status">{p.blockedReason}</p>
                          )}
                          <p className="mt-1 text-xs text-muted-foreground">
                            {p.widgetTypes.length} widget{p.widgetTypes.length === 1 ? '' : 's'}
                            {p.permissions.length > 0 && <> · adds {p.permissions.length} permission{p.permissions.length === 1 ? '' : 's'}</>}
                            {p.author && <> · {p.author}</>}
                          </p>
                        </div>
                        {p.installable && (p.differentRepository ? (
                          <Button size="sm" variant="outline" onClick={() => askInstall(p, p.upgradable)} disabled={busy !== null}>
                            {busy === p.id ? 'Replacing…' : `Replace (from ${p.installedRepository || 'another repository'})`}
                          </Button>
                        ) : p.upgradable ? (
                          <Button size="sm" onClick={() => askInstall(p, true)} disabled={busy !== null}>
                            {busy === p.id ? 'Upgrading…' : `Upgrade from ${p.installedVersion}`}
                          </Button>
                        ) : !p.installedVersion ? (
                          <Button size="sm" onClick={() => askInstall(p, false)} disabled={busy !== null}>
                            {busy === p.id ? 'Installing…' : 'Install'}
                          </Button>
                        ) : null)}
                      </div>
                    </li>
                  ))}
                </ul>
              )}
              {skipped.length > 0 && (
                <details className="rounded-xl border p-3 text-xs text-muted-foreground">
                  <summary className="cursor-pointer">{skipped.length} package{skipped.length === 1 ? '' : 's'} skipped (not valid)</summary>
                  <ul className="mt-2 space-y-1">
                    {skipped.map(s => <li key={s.dir}><code>{s.dir}</code>: {s.error}</li>)}
                  </ul>
                </details>
              )}
            </section>

            <section aria-labelledby="installed-h" className="space-y-3">
              <h2 id="installed-h" className="text-sm font-semibold">Installed</h2>
              {added.length > 0 && (
                <ul className="space-y-3">
                  {added.map(p => (
                    <li key={p.id} className="rounded-xl border bg-card p-4">
                      <div className="flex items-start gap-3">
                        <Package className="mt-0.5 size-4 shrink-0 text-primary" aria-hidden />
                        <div className="min-w-0 flex-1">
                          <div className="flex flex-wrap items-center gap-2">
                            <span className="font-medium">{p.name}</span>
                            <span className="rounded bg-muted px-1 text-xs">v{p.version}</span>
                            <span className={`text-xs ${p.requiresApi > apiLevel ? 'text-destructive' : 'text-muted-foreground'}`}>needs API {p.requiresApi}</span>
                            <span className={`rounded px-1 text-[10px] uppercase ${p.source === 'upload' ? 'bg-primary/10 text-primary' : 'bg-muted text-muted-foreground'}`}>{p.source === 'upload' ? 'custom' : 'optional'}</span>
                            <span className="rounded bg-muted px-1 text-[10px] uppercase text-muted-foreground">
                              {p.source === 'github'
                                ? `${p.sourceRepo ?? source?.repository.repo ?? 'github'} · ${channelName(p.sourceRef, source?.repository.stableRef, source?.repository.devRef)}`
                                : p.source === 'bundled' ? 'preinstalled' : 'zip import'}
                            </span>
                          </div>
                          {p.description && <p className="mt-0.5 text-sm text-muted-foreground">{p.description}</p>}
                          {blockedUpdates[p.id] && <p className="mt-1 text-xs text-amber-700 dark:text-amber-400" role="status">{blockedUpdates[p.id]?.message}</p>}
                        </div>
                      </div>
                      {(() => {
                        const own = p.widgetTypes.filter(t => rows[t]);
                        const single = own.length === 1 ? own[0] : null;   // one widget: its cog sits with the package's own buttons
                        return (
                          <>
                            <div className="mt-1 flex items-end justify-between gap-2 pl-7">
                              <span className="text-xs text-muted-foreground">
                                {p.permissions.length > 0 ? `${p.permissions.length} permission${p.permissions.length === 1 ? '' : 's'}` : ''}
                                {single && rows[single].enabled !== 1 && <span className="ml-2 rounded bg-yellow-500/15 px-1 text-[10px] uppercase text-yellow-700 dark:text-yellow-400">disabled</span>}
                              </span>
                              <div className="flex items-center gap-1">
                                {(p.secrets?.length ?? 0) > 0 && (
                                  <Button variant="ghost" size="icon-sm" aria-expanded={openSecrets === p.id} aria-label={`Secrets of ${p.name}`} title="Secrets"
                                    onClick={() => setOpenSecrets(openSecrets === p.id ? null : p.id)}><KeyRound /></Button>
                                )}
                                {single && (
                                  <Button variant="ghost" size="icon-sm" aria-expanded={openCog === single} aria-label={`Settings of ${rows[single].display_name}`} title="Widget settings"
                                    onClick={() => setOpenCog(openCog === single ? null : single)}><Cog /></Button>
                                )}
                                <a className="inline-flex size-8 items-center justify-center rounded-md hover:bg-muted" href={`/api/widget-packages/${encodeURIComponent(p.id)}/export`} download aria-label={`Export ${p.name}`} title="Export zip">
                                  <Download className="size-4" />
                                </a>
                                <Button variant="ghost" size="icon-sm" onClick={() => setConfirmRemove(confirmRemove === p.id ? null : p.id)} disabled={busy !== null} aria-label={`Remove ${p.name}`}>
                                  <Trash2 className="text-destructive" />
                                </Button>
                              </div>
                            </div>
                            {openSecrets === p.id && <div className="pl-7"><PackageSecrets packageId={p.id} /></div>}
                            {single && openCog === single && <div className="pl-7"><WidgetTypeSettings row={rows[single]} onChanged={loadInstalled} /></div>}
                            {!single && own.length > 1 && (
                              <ul className="mt-2 space-y-1 pl-7">
                                {own.map(wt => (
                                  <li key={wt}>
                                    <div className="flex items-center gap-2 text-sm">
                                      <span className={rows[wt].enabled === 1 ? 'text-muted-foreground' : 'text-muted-foreground line-through'}>{rows[wt].display_name}</span>
                                      {rows[wt].enabled !== 1 && <span className="rounded bg-yellow-500/15 px-1 text-[10px] uppercase text-yellow-700 dark:text-yellow-400">disabled</span>}
                                      <Button variant="ghost" size="icon-sm" className="ml-auto" aria-expanded={openCog === wt} aria-label={`Settings of ${rows[wt].display_name}`}
                                        onClick={() => setOpenCog(openCog === wt ? null : wt)}><Cog /></Button>
                                    </div>
                                    {openCog === wt && <WidgetTypeSettings row={rows[wt]} onChanged={loadInstalled} />}
                                  </li>
                                ))}
                              </ul>
                            )}
                          </>
                        );
                      })()}
                      {confirmRemove === p.id && (
                        <div className="mt-3 flex flex-wrap items-center gap-2 rounded-lg bg-muted p-2 text-sm" role="alertdialog" aria-label={`Confirm removing ${p.name}`}>
                          <span className="min-w-0 flex-1">Remove <strong>{p.name}</strong>? Its permissions and any dashboard widgets that use it are removed too.</span>
                          <Button variant="destructive" size="sm" onClick={() => remove(p.id, true)} disabled={busy !== null}>{busy === p.id ? 'Removing…' : 'Remove'}</Button>
                          <Button variant="outline" size="sm" onClick={() => setConfirmRemove(null)}>Cancel</Button>
                        </div>
                      )}
                    </li>
                  ))}
                </ul>
              )}
              {added.length === 0 && (
                <div className="rounded-xl border border-dashed py-6 text-center text-sm text-muted-foreground">No packages installed yet</div>
              )}

              <h3 className="pt-2 text-xs font-semibold uppercase tracking-wide text-muted-foreground">System widgets (built in)</h3>
              <ul className="divide-y rounded-xl border bg-card">
                {system.map(p => (
                  <li key={p.id} className="flex flex-wrap items-center gap-2 px-4 py-2.5 text-sm">
                    <Lock className="size-3.5 shrink-0 text-muted-foreground" aria-hidden />
                    <span className="font-medium">{p.name}</span>
                    <span className="rounded bg-muted px-1 text-xs">v{p.version}</span>
                    <span className={`text-xs ${p.requiresApi > apiLevel ? 'text-destructive' : 'text-muted-foreground'}`}>needs API {p.requiresApi}</span>
                    <span className="rounded bg-primary/10 px-1 text-[10px] uppercase text-primary">system</span>
                    <span className="min-w-0 basis-full text-xs text-muted-foreground sm:basis-auto sm:flex-1">{p.description}</span>
                  </li>
                ))}
              </ul>
              <p className="text-xs text-muted-foreground">System widgets update with Bosun itself and cannot be removed or replaced by a package.</p>
            </section>
          </div>
        )}
      </div>

      <ConfirmActionDialog
        open={!!crossRepoPrompt}
        onOpenChange={open => !open && setCrossRepoPrompt(null)}
        title="Replace a package from another repository?"
        description={
          <>
            <strong>{crossRepoPrompt?.item.name}</strong> is installed from {crossRepoPrompt?.item.installedRepository || 'another repository'}; this one is from {source?.repository.repo}.
            Installing it replaces the installed code, and the secrets stored for the package are cleared. Only continue if you trust this repository.
          </>
        }
        confirmLabel="Replace package"
        destructive
        onConfirm={async () => {
          const prompt = crossRepoPrompt;
          setCrossRepoPrompt(null);
          if (prompt) proceedInstall(prompt.item, prompt.upgrade, true);
        }}
      />

      <ConfirmActionDialog
        open={!!replacePrompt}
        onOpenChange={open => !open && setReplacePrompt(null)}
        title="Replace the installed version?"
        description={
          <>
            {replacePrompt?.message}
            <br />
            Replace the installed version with this one anyway?
          </>
        }
        confirmLabel="Replace"
        onConfirm={async () => {
          const prompt = replacePrompt;
          setReplacePrompt(null);
          if (prompt) await importZip(prompt.file, true);
        }}
      />
    </>
  );
}
