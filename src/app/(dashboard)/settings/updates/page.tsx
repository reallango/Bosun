'use client';

import { useCallback, useEffect, useState } from 'react';
import { CircleAlert, CircleCheck, Loader2, RefreshCw, Download, RotateCcw, Search } from 'lucide-react';
import { PageHeader } from '@/components/settings/PageHeader';
import { Card, CardContent, CardHeader, CardTitle } from '@/components/ui/card';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import { LoadingSpinner } from '@/components/shared/LoadingSpinner';
import { ErrorState } from '@/components/shared/ErrorState';
import { AdminOnlyNotice } from '@/components/settings/access-ui';
import { RollbackDialog, type RollbackPackagePreview } from '@/components/settings/RollbackDialog';
import { useToast } from '@/components/ui/toast';
import { useAuth } from '@/hooks/useAuth';
import { fetchWithAuth } from '@/lib/api/fetchWithAuth';
import { readJson } from '@/lib/api/readJson';
import { hasRole } from '@/lib/auth/levels';
import { formatDistanceToNow } from '@/lib/utils/date';
import { cn } from '@/lib/utils';
import { channelName, channelOptionsWith } from '@/lib/channels';
import { recheckNodes, recheckSummary, recheckToast } from '@/lib/update/recheck-view';

/** How long the page waits for every node to answer a re-check before it reports the ones that did not. */
const RECHECK_WAIT_MS = 30_000;
const RECHECK_POLL_MS = 2_000;

interface Status {
  config: { image: string; channel: string; webPort: number };
  running: { commit: string; short: string; channel: string; version: string };
  latest: { commit: string | null; checked_at: string; error: string | null; version?: string | null } | null;
  nodes: { id: string; leader: boolean; reachable: boolean; healthy: boolean; web: string | null; commit: string | null; channel: string | null; version: string | null; self: boolean; record: { server_id: string | null; at?: string } | null }[];
  plan: { node: string; server_id: string | null; project: string | null; service: string | null; as: string | null; container: string | null; needs_host?: boolean; problem?: string | null }[];
  problems: string[];
  /** Nodes a fresh rollout is restarting right now. */
  updating: string[];
  previous: string | null;
  /** The widget packages a rollback would find (null when there is nothing to roll back to). */
  rollbackPackages: RollbackPackagePreview | null;
  /** The database version a rollback would meet (null when there is nothing to roll back to). */
  rollbackSchema: { commit: string; target: number | null; current: number | null; blocked: boolean; message: string | null } | null;
  rollout: {
    kind: 'update' | 'rollback'; target: string; from: string | null; image: string; started_by: string; started_at: string;
    finished_at: string | null; status: string; backup: string | null;
    steps: { node: string; self: boolean; status: string; message: string | null }[];
    package_rollback?: {
      choice: 'none' | 'all' | string[];
      restored: { id: string; name: string; from: string | null; to: string | null }[];
      skipped: { id: string; name: string; from: string | null; to: string | null; reason: string | null }[];
      incompatible: { id: string; name: string }[];
    } | null;
  } | null;
}

const short = (c: string | null | undefined) => (c && c !== 'unknown' ? c.slice(0, 7) : 'unknown');
const same = (a: string | null | undefined, b: string | null | undefined) => !!a && !!b && a !== 'unknown' && (a.startsWith(b.slice(0, 7)) || b.startsWith(a.slice(0, 7)));

export default function UpdatesPage() {
  const { user } = useAuth();
  const isAdmin = hasRole(user?.role, 'admin');
  const { toast } = useToast();
  const [s, setS] = useState<Status | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState<string | null>(null);
  const [form, setForm] = useState({ channel: '', image: '', webPort: '' });
  const [confirm, setConfirm] = useState(false);
  const [confirmRollback, setConfirmRollback] = useState(false);

  const load = useCallback(async (): Promise<Status | null> => {
    try {
      const res = await fetchWithAuth('/api/system/update');
      const json = await readJson<{ data?: Status; error?: { message?: string } }>(res);
      if (!res.ok || !json.data) { setError(json.error?.message || `HTTP ${res.status}`); return null; }
      const data = json.data;
      setS(data); setError(null);
      setForm(f => (f.channel ? f : { channel: data.config.channel, image: data.config.image, webPort: String(data.config.webPort) }));
      return data;
    } catch (e) { setError(e instanceof Error ? e.message : String(e)); return null; }
  }, []);

  useEffect(() => { if (isAdmin) void load(); }, [isAdmin, load]);
  // While an update runs, follow it.
  useEffect(() => {
    if (s?.rollout?.status !== 'running') return;
    const t = setInterval(load, 5000);
    return () => clearInterval(t);
  }, [s?.rollout?.status, load]);

  const post = async (body: unknown, label: string, rethrow = false) => {
    setBusy(label);
    try {
      const res = await fetchWithAuth('/api/system/update', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
      const json = await readJson<{ error?: { message?: string } }>(res);
      if (!res.ok) {
        const message = json.error?.message || `HTTP ${res.status}`;
        toast(message, { variant: 'error' });
        if (rethrow) throw new Error(message);
      }
      await load();
    } finally { setBusy(null); }
  };
  const saveConfig = async () => {
    setBusy('save');
    try {
      const res = await fetchWithAuth('/api/system/update', { method: 'PUT', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ channel: form.channel, image: form.image, web_port: Number(form.webPort) }) });
      const json = await readJson<{ error?: { message?: string } }>(res);
      if (!res.ok) toast(json.error?.message || `HTTP ${res.status}`, { variant: 'error' });
      else { toast('Saved', { variant: 'success' }); await post({ action: 'check' }, 'check'); }
    } finally { setBusy(null); }
  };

  /**
   * Ask every node to look again for its server now. This node answers at once; the others notice the request marker
   * within a few seconds. The page follows the nodes it was meant to help until they answer or the wait ends (a node on
   * an older build never reads the marker, so it is reported instead of spinning forever).
   */
  const recheckHosts = async () => {
    if (!s) return;
    const affected = s.plan.filter(p => p.needs_host).map(p => p.node);
    if (!affected.length) return;
    const before = new Map(s.nodes.filter(n => affected.includes(n.id)).map(n => [n.id, n.record?.at ?? null]));
    setBusy('recheck');
    try {
      const res = await fetchWithAuth('/api/system/update', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ action: 'recheck' }) });
      const json = await readJson<{ error?: { message?: string } }>(res);
      if (!res.ok) { toast(json.error?.message || `HTTP ${res.status}`, { variant: 'error' }); return; }
      const started = Date.now();
      let latest = await load();
      while (latest && Date.now() - started < RECHECK_WAIT_MS) {
        if (recheckSummary(before, recheckNodes(latest, affected), { timedOut: false }).phase === 'done') break;
        await new Promise(resolve => setTimeout(resolve, RECHECK_POLL_MS));
        latest = await load();
      }
      if (!latest) return;
      const result = recheckToast(recheckSummary(before, recheckNodes(latest, affected), { timedOut: true }));
      toast(result.title, { description: result.description, variant: result.variant });
    } finally { setBusy(null); }
  };

  if (!isAdmin && user) return (<><PageHeader title="Updates" /><div><AdminOnlyNotice /></div></>);

  const latest = s?.latest?.commit ?? null;
  const behind = s ? s.nodes.filter(n => latest && !same(n.commit, latest)) : [];
  const running = s?.rollout?.status === 'running';
  const previous = s?.previous ?? null;
  const rollback = s?.rollout?.kind === 'rollback';
  const rollbackSchema = s?.rollbackSchema ?? null;
  const recheckNeeded = s?.plan.some(p => p.needs_host) ?? false;

  return (
    <>
      <PageHeader title="Updates" description="Bosun version on each node." />
      <div className="space-y-4">
        {!s ? (error ? <ErrorState message={error} onRetry={load} /> : <LoadingSpinner />) : (
          <>
            <Card>
              <CardHeader><CardTitle>Bosun version</CardTitle></CardHeader>
              <CardContent className="space-y-3 text-sm">
                <p>This node runs <span className="font-mono">{s.running.version !== 'unknown' ? `${s.running.version} · ` : ''}{short(s.running.commit)}</span> ({channelName(s.running.channel)}).
                  {' '}Newest image for <strong>{channelName(s.config.channel)}</strong>:{' '}
                  {latest ? <span className="font-mono">{s.latest?.version ? `${s.latest.version} · ` : ''}{short(latest)}</span> : <span className="text-muted-foreground">{s.latest?.error ?? 'not checked yet'}</span>}
                  {s.latest && <span className="text-muted-foreground"> (checked {formatDistanceToNow(new Date(s.latest.checked_at))})</span>}
                </p>
                <div className="overflow-x-auto">
                  <table className="w-full text-left text-xs">
                    <thead className="text-muted-foreground"><tr><th className="py-1 pr-3">Node</th><th className="pr-3">Runs</th><th className="pr-3">State</th><th className="pr-3">Bosun stack</th></tr></thead>
                    <tbody>
                      {s.nodes.map(n => {
                        const p = s.plan.find(x => x.node === n.id);
                        const updating = s.updating.includes(n.id);
                        return (
                          <tr key={n.id} className="border-t">
                            <td className="py-1 pr-3 font-medium">{n.id}{n.self ? ' (this node)' : ''}{n.leader ? ' · leader' : ''}</td>
                            <td className="pr-3 font-mono">{n.version ? `${n.version} · ` : ''}{short(n.commit)}{latest && (same(n.commit, latest) ? <CircleCheck className="ml-1 inline size-3 text-success" aria-label="up to date" /> : <span className="ml-1 text-warning">update available</span>)}</td>
                            <td className="pr-3">{updating ? 'updating' : n.healthy && n.reachable ? 'running' : 'not reachable'}</td>
                            <td className="pr-3">{p?.project ? <span className="font-mono">{p.project}/{p.service} ({p.as})</span> : <span className="text-muted-foreground">unknown</span>}</td>
                          </tr>
                        );
                      })}
                    </tbody>
                  </table>
                </div>
                {s.problems.length > 0 && (
                  <div className="space-y-1 rounded-md border border-warning/40 bg-warning/10 p-2 text-xs">
                    <div className="font-medium">Before updating:</div>
                    <ul className="list-disc pl-5">{s.problems.map(p => <li key={p}>{p}</li>)}</ul>
                  </div>
                )}
                <div className="flex flex-wrap items-center gap-2">
                  <Button variant="outline" size="sm" onClick={() => post({ action: 'check' }, 'check')} disabled={busy !== null}><RefreshCw />{busy === 'check' ? 'Checking…' : 'Check now'}</Button>
                  {recheckNeeded && (
                    <Button variant="outline" size="sm" onClick={() => void recheckHosts()} disabled={busy !== null || running}>
                      {busy === 'recheck' ? <Loader2 className="animate-spin motion-reduce:animate-none" /> : <Search />}
                      {busy === 'recheck' ? 'Asking every node…' : 'Check again'}
                    </Button>
                  )}
                  {!confirm ? (
                    <Button size="sm" onClick={() => setConfirm(true)} disabled={busy !== null || running || !latest || behind.length === 0 || s.problems.length > 0}>
                      <Download />Update all nodes to {short(latest)}
                    </Button>
                  ) : (
                    <span className="flex flex-wrap items-center gap-2 rounded-md border p-2 text-xs">
                      The database is backed up, then each node restarts on the new version, one at a time (this node last).
                      <Button size="sm" onClick={() => { setConfirm(false); void post({ action: 'start', confirm: true }, 'start'); }}>Start the update</Button>
                      <Button size="sm" variant="outline" onClick={() => setConfirm(false)}>Cancel</Button>
                    </span>
                  )}
                  {previous && !running && (
                    <Button
                      variant="outline"
                      size="sm"
                      className="border-destructive/40 text-destructive hover:bg-destructive/10 hover:text-destructive"
                      onClick={() => setConfirmRollback(true)}
                      disabled={busy !== null || s.problems.length > 0 || !!rollbackSchema?.blocked}
                    >
                      <RotateCcw />Roll back to {short(previous)}
                    </Button>
                  )}
                  {rollbackSchema?.blocked && (
                    <p className="w-full rounded-md border border-destructive/30 bg-destructive/10 px-2 py-1.5 text-xs text-destructive">
                      {rollbackSchema.message}
                    </p>
                  )}
                </div>
              </CardContent>
            </Card>

            {s.rollout && (
              <Card>
                <CardHeader>
                  <CardTitle>
                    {rollback
                      ? running ? `Rolling back to ${short(s.rollout.target)}` : s.rollout.status === 'done' ? `Rolled back to ${short(s.rollout.target)}` : `Rollback to ${short(s.rollout.target)} stopped`
                      : running ? 'Updating' : s.rollout.status === 'done' ? 'Last update' : 'Last update (stopped)'}
                  </CardTitle>
                </CardHeader>
                <CardContent className="space-y-2 text-sm">
                  <p className="text-xs text-muted-foreground">
                    {s.rollout.from ? <>From <span className="font-mono">{short(s.rollout.from)}</span> to </> : <>To </>}
                    <span className="font-mono">{s.rollout.image}</span>, started by {s.rollout.started_by} {formatDistanceToNow(new Date(s.rollout.started_at))}
                    {s.rollout.backup && <> · database backup: <span className="font-mono">{s.rollout.backup}</span></>}
                  </p>
                  {s.rollout.package_rollback && (
                    <p className="text-xs text-muted-foreground">
                      Widget packages:{' '}
                      {s.rollout.package_rollback.restored.length
                        ? `${s.rollout.package_rollback.restored.map(r => `${r.name || r.id} ${r.from ?? '?'} → ${r.to ?? '?'}`).join(', ')}`
                        : s.rollout.package_rollback.choice === 'none' ? 'not rolled back' : 'none needed rolling back'}
                      {s.rollout.package_rollback.skipped.length > 0 && `; skipped ${s.rollout.package_rollback.skipped.map(r => `${r.name || r.id}${r.reason ? ` (${r.reason})` : ''}`).join(', ')}`}.
                    </p>
                  )}
                  <ul className="space-y-1">
                    {s.rollout.steps.map(st => (
                      <li key={st.node} className="flex items-center gap-2 text-xs">
                        {st.status === 'done' || st.status === 'skipped' ? <CircleCheck className="size-4 text-success" /> : st.status === 'failed' ? <CircleAlert className="size-4 text-destructive" /> : st.status === 'pending' ? <span className="size-4 rounded-full border" /> : <Loader2 className="size-4 animate-spin motion-reduce:animate-none" />}
                        <span className="font-medium">{st.node}{st.self ? ' (this node)' : ''}</span>
                        <span className={cn('text-muted-foreground', st.status === 'failed' && 'text-destructive')}>{st.status === 'restarting' ? 'restarting itself (reload this page in a minute)' : st.status}{st.message ? `: ${st.message}` : ''}</span>
                      </li>
                    ))}
                  </ul>
                </CardContent>
              </Card>
            )}

            <Card>
              <CardHeader><CardTitle>Repository</CardTitle></CardHeader>
              <CardContent className="space-y-3 text-sm">
                <p className="text-xs text-muted-foreground">Images are built by the repository&apos;s image workflow. <strong>Stable</strong> follows the main branch and <strong>Dev</strong> follows dev. Bosun recreates its own container on each node from the settings Docker reports for it, so no widget or imported stack is needed.</p>
                <div className="grid gap-3 sm:grid-cols-3">
                  <div className="space-y-1.5">
                    <Label htmlFor="u-ch">Channel</Label>
                    <select id="u-ch" className="form-select h-9 w-full" value={form.channel} onChange={e => setForm({ ...form, channel: e.target.value })}>
                      {channelOptionsWith(form.channel).map(o => <option key={o.value} value={o.value}>{o.label}</option>)}
                    </select>
                  </div>
                  <div className="space-y-1.5 sm:col-span-2"><Label htmlFor="u-img">Image</Label><Input id="u-img" value={form.image} onChange={e => setForm({ ...form, image: e.target.value })} placeholder="ghcr.io/reallango/bosun" /></div>
                  <div className="space-y-1.5"><Label htmlFor="u-port">Bosun web port on the nodes</Label><Input id="u-port" value={form.webPort} onChange={e => setForm({ ...form, webPort: e.target.value })} placeholder="3042" /></div>
                </div>
                <Button variant="outline" size="sm" onClick={saveConfig} disabled={busy !== null}>Save</Button>
              </CardContent>
            </Card>
          </>
        )}
      </div>

      <RollbackDialog
        open={confirmRollback && !!previous}
        onOpenChange={setConfirmRollback}
        targetShort={short(previous)}
        preview={s?.rollbackPackages ?? null}
        schema={rollbackSchema}
        busy={busy !== null}
        onRollback={async (packages) => { await post({ action: 'rollback', confirm: true, packages }, 'rollback', true); }}
      />
    </>
  );
}
