'use client';

import { useCallback, useEffect, useMemo, useState } from 'react';
import { AlertTriangle, Loader2, Trash2 } from 'lucide-react';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import { Dialog, DialogBody, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from '@/components/ui/dialog';
import { fetchWithAuth } from '@/lib/api/fetchWithAuth';
import { readJson } from '@/lib/api/readJson';
import type { ReachabilitySpec } from '@/lib/widgets/runtime/spec-reachability';
import { useAuth } from '@/hooks/useAuth';

export interface ContainerGate {
  id: string;
  server_id: string;
  server_name: string | null;
  widget_type: string;
  resource: { kind: 'container'; name: string };
  url: string;
  network: string;
  interval_s: number;
  timeout_s: number;
  fail_after: number;
  recover_after: number;
  accept: string;
  enabled: boolean;
  consecutive_fail: number;
  consecutive_ok: number;
  last_checked_at: string | null;
  last_ok_at: string | null;
  last_result: {
    kind: 'ok' | 'fail' | 'unknown'; status: number | null; error: string | null;
    ms: number | null; container_state: string | null; resolved_via: string | null; at: string;
  } | null;
  held: boolean;
  held_at: string | null;
  paused_reason: string | null;
  created_by: { type: 'user' | 'api_key'; id: string; name: string };
  created_at: string;
  updated_at: string;
  can_manage: boolean;
}

const baseUrl = (serverId: string) => `/api/servers/${encodeURIComponent(serverId)}/container-gates`;

/** The gates of one server, by container name. Fetched only when the widget declares `reachability`. */
export function useContainerGates(serverId: string, enabled: boolean) {
  const [gates, setGates] = useState<ContainerGate[]>([]);
  const [version, setVersion] = useState(0);
  const reload = useCallback(() => setVersion(v => v + 1), []);
  useEffect(() => {
    if (!enabled) { setGates([]); return; }
    let live = true;
    (async () => {
      try {
        const res = await fetchWithAuth(baseUrl(serverId));
        const json = await readJson<{ data?: { gates: ContainerGate[] }; error?: { message?: string } }>(res);
        if (live && res.ok && json.data) setGates(json.data.gates);
      } catch {
        // A widget that cannot show the gate list still shows its containers.
      }
    })();
    return () => { live = false; };
  }, [serverId, enabled, version]);
  const byContainer = useMemo(() => new Map(gates.map(g => [g.resource.name, g])), [gates]);
  return { gates, byContainer, reload };
}

export function ReachabilityBadge({ gate }: { gate: ContainerGate | undefined }) {
  if (!gate) return null;
  if (gate.paused_reason) {
    return <span title={gate.paused_reason} className="truncate rounded bg-amber-500/15 px-1 text-[10px] text-amber-700 dark:text-amber-300">checks paused: {gate.paused_reason}</span>;
  }
  if (gate.held) {
    return <span title={`The gate stopped it at ${gate.held_at ? new Date(gate.held_at).toLocaleString() : 'an earlier check'}.`} className="truncate rounded bg-amber-500/15 px-1 text-[10px] text-amber-700 dark:text-amber-300">Stopped by reachability check</span>;
  }
  return null;
}

function when(iso: string | null): string {
  if (!iso) return 'never';
  const d = new Date(iso);
  return Number.isNaN(d.getTime()) ? 'never' : d.toLocaleString(undefined, { dateStyle: 'medium', timeStyle: 'short' });
}

function resultLine(gate: ContainerGate): string {
  const r = gate.last_result;
  if (!r) return 'No check has run yet.';
  if (r.kind === 'unknown') return `Unknown: ${r.error || 'the check could not run'} (${when(r.at)})`;
  const status = r.status === null ? 'no status' : `status ${r.status}`;
  const ms = r.ms === null ? '' : ` in ${r.ms} ms`;
  const where = r.resolved_via ? ` · ${r.resolved_via}` : '';
  return `${r.kind === 'ok' ? 'Answered' : 'Did not answer'}: ${status}${ms}${where}${r.error ? ` · ${r.error}` : ''} (${when(r.at)})`;
}

const DEFAULTS = { url: 'http://', net: '', interval_s: '30', timeout_s: '5', fail_after: '3', recover_after: '2', accept: '200-399', enabled: true };
type Form = typeof DEFAULTS;

interface Props {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  serverId: string;
  widgetType: string;
  container: string;
  reachability: ReachabilitySpec;
  /** The check dataset's parameter that carries the container name. */
  checkParam: string;
  /** The caller may create a gate for this container (the stop action's permission). */
  canCreate: boolean;
  onChanged: () => void;
}

/** "Run only while reachable…": the gate form, its current state, and a read-only check of the URL. */
export function ReachabilityGateDialog({ open, onOpenChange, serverId, widgetType, container, reachability, checkParam, canCreate, onChanged }: Props) {
  const { user } = useAuth();
  const [gate, setGate] = useState<ContainerGate | null>(null);
  const [form, setForm] = useState<Form>(DEFAULTS);
  const [loading, setLoading] = useState(false);
  const [saving, setSaving] = useState(false);
  const [checking, setChecking] = useState(false);
  const [deleteAsk, setDeleteAsk] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [check, setCheck] = useState<Record<string, unknown> | null>(null);

  useEffect(() => {
    if (!open) return;
    let live = true;
    setLoading(true); setError(null); setCheck(null); setDeleteAsk(false);
    (async () => {
      try {
        const res = await fetchWithAuth(`${baseUrl(serverId)}/${encodeURIComponent(container)}`);
        const json = await readJson<{ data?: { gate: ContainerGate }; error?: { message?: string; code?: string } }>(res);
        if (!live) return;
        if (res.status === 404) {
          setGate(null);
          setForm({ ...DEFAULTS, url: 'http://' });
          return;
        }
        if (!res.ok || !json.data) throw new Error(json.error?.message || `HTTP ${res.status}`);
        const g = json.data.gate;
        setGate(g);
        setForm({
          url: g.url, net: g.network, interval_s: String(g.interval_s), timeout_s: String(g.timeout_s),
          fail_after: String(g.fail_after), recover_after: String(g.recover_after), accept: g.accept, enabled: g.enabled,
        });
      } catch (err) {
        if (live) setError(err instanceof Error ? err.message : String(err));
      } finally {
        if (live) setLoading(false);
      }
    })();
    return () => { live = false; };
  }, [open, serverId, container]);

  const field = (name: keyof Form, value: string | boolean) => setForm(f => ({ ...f, [name]: value }));

  const save = async () => {
    setSaving(true); setError(null);
    try {
      const res = await fetchWithAuth(`${baseUrl(serverId)}/${encodeURIComponent(container)}`, {
        method: 'PUT', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          widget_type: widgetType,
          url: form.url, network: form.net || '*',
          interval_s: Number(form.interval_s), timeout_s: Number(form.timeout_s),
          fail_after: Number(form.fail_after), recover_after: Number(form.recover_after),
          accept: form.accept, enabled: form.enabled,
        }),
      });
      const json = await readJson<{ data?: { gate: ContainerGate }; error?: { message?: string } }>(res);
      if (!res.ok || !json.data) throw new Error(json.error?.message || `HTTP ${res.status}`);
      onChanged();
      onOpenChange(false);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setSaving(false);
    }
  };

  const runCheck = async () => {
    setChecking(true); setError(null); setCheck(null);
    try {
      const res = await fetchWithAuth(`/api/servers/${encodeURIComponent(serverId)}/widget-datasets/${encodeURIComponent(widgetType)}/${encodeURIComponent(reachability.check)}`, {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ args: {
          [checkParam]: container,
          url: form.url, network: form.net || '*',
          timeout_s: Number(form.timeout_s), accept: form.accept,
        } }),
      });
      const json = await readJson<{ data?: { data: unknown }; error?: { message?: string } }>(res);
      if (!res.ok || !json.data) throw new Error(json.error?.message || `HTTP ${res.status}`);
      const data = json.data.data;
      setCheck(data && typeof data === 'object' && !Array.isArray(data) ? data as Record<string, unknown> : { result: data });
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setChecking(false);
    }
  };

  const remove = async () => {
    setSaving(true); setError(null);
    try {
      const res = await fetchWithAuth(`${baseUrl(serverId)}/${encodeURIComponent(container)}`, { method: 'DELETE' });
      const json = await readJson<{ error?: { message?: string } }>(res);
      if (!res.ok) throw new Error(json.error?.message || `HTTP ${res.status}`);
      onChanged();
      onOpenChange(false);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setSaving(false);
    }
  };

  return (
    <Dialog open={open} onOpenChange={value => { if (!saving) onOpenChange(value); }}>
      <DialogContent size="lg">
        <DialogHeader>
          <DialogTitle>Run {container} only while reachable</DialogTitle>
          <DialogDescription>
            Bosun checks the URL from {gate?.server_name || 'the host'} and stops the container after repeated failures.
            It starts it again after repeated successes, but only if this gate stopped it. A container you stop by hand
            stays stopped. The gates of this host are listed on the Reachability tab of Manage.
          </DialogDescription>
        </DialogHeader>
        <DialogBody className="space-y-3">
          {loading ? <div className="flex items-center gap-2 text-sm text-muted-foreground"><Loader2 className="size-4 animate-spin" aria-hidden /> Loading…</div> : (
            <>
              <div className="grid gap-3 sm:grid-cols-2">
                <label className="space-y-1 sm:col-span-2">
                  <Label htmlFor="gate-url">URL to check</Label>
                  <Input id="gate-url" value={form.url} onChange={e => field('url', e.target.value)} placeholder="http://bosun:3042/api/health" />
                  <span className="text-xs text-muted-foreground">http or https. A host that names a container is resolved on the Docker network.</span>
                </label>
                <label className="space-y-1">
                  <Label htmlFor="gate-network">Network (optional)</Label>
                  <Input id="gate-network" value={form.net} onChange={e => field('net', e.target.value)} placeholder="default: every network of the container" />
                </label>
                <label className="space-y-1">
                  <Label htmlFor="gate-accept">Accept statuses</Label>
                  <Input id="gate-accept" value={form.accept} onChange={e => field('accept', e.target.value)} placeholder="200-399" />
                </label>
                <label className="space-y-1">
                  <Label htmlFor="gate-interval">Check every (seconds)</Label>
                  <Input id="gate-interval" type="number" min={10} max={3600} value={form.interval_s} onChange={e => field('interval_s', e.target.value)} />
                </label>
                <label className="space-y-1">
                  <Label htmlFor="gate-timeout">Timeout (seconds)</Label>
                  <Input id="gate-timeout" type="number" min={1} max={120} value={form.timeout_s} onChange={e => field('timeout_s', e.target.value)} />
                </label>
                <label className="space-y-1">
                  <Label htmlFor="gate-fails">Stop after failures</Label>
                  <Input id="gate-fails" type="number" min={1} max={20} value={form.fail_after} onChange={e => field('fail_after', e.target.value)} />
                </label>
                <label className="space-y-1">
                  <Label htmlFor="gate-oks">Start after successes</Label>
                  <Input id="gate-oks" type="number" min={1} max={20} value={form.recover_after} onChange={e => field('recover_after', e.target.value)} />
                </label>
                <label className="flex items-center gap-2 text-sm sm:col-span-2">
                  <input type="checkbox" checked={form.enabled} onChange={e => field('enabled', e.target.checked)} /> Check the URL on this interval
                </label>
                <p className="text-xs text-muted-foreground sm:col-span-2">Turning this off or deleting the gate leaves a container the gate stopped stopped. Runs as {gate?.created_by.name || user?.username || 'you'}; saving makes you the creator.</p>
                <p className="text-xs text-muted-foreground sm:col-span-2">A stop made by a gate survives <code>unless-stopped</code>, not <code>always</code>: if Docker restarts the container anyway, Bosun treats it as a manual start and releases the gate.</p>
              </div>

              {gate && (
                <div className="space-y-1 rounded-md border border-border bg-muted/30 p-2 text-xs">
                  <div className="flex flex-wrap items-center gap-2">
                    {gate.held && <span className="rounded bg-amber-500/15 px-1.5 py-0.5 text-amber-700 dark:text-amber-300">Stopped by reachability check</span>}
                    {gate.paused_reason && <span className="rounded bg-amber-500/15 px-1.5 py-0.5 text-amber-700 dark:text-amber-300">checks paused: {gate.paused_reason}</span>}
                    <span className="text-muted-foreground">fails in a row: {gate.consecutive_fail} · oks in a row: {gate.consecutive_ok}</span>
                  </div>
                  <div className="text-muted-foreground">{resultLine(gate)}</div>
                </div>
              )}

              <div className="flex flex-wrap items-center gap-2">
                <Button type="button" variant="outline" size="sm" onClick={runCheck} disabled={checking || saving || !form.url}>
                  {checking && <Loader2 className="size-3 animate-spin" aria-hidden />} Check now
                </Button>
                <span className="text-xs text-muted-foreground">Runs once without changing the saved state.</span>
              </div>
              {check && (
                <div className="rounded-md border border-border bg-muted/30 p-2 text-xs">
                  <div><span className="font-medium">Result:</span> {String(check.container_state ?? 'unknown')} · {check.ok ? 'answered' : 'did not answer'}
                    {check.status !== null && check.status !== undefined ? ` · status ${String(check.status)}` : ''}
                    {check.ms !== null && check.ms !== undefined ? ` · ${String(check.ms)} ms` : ''}
                  </div>
                  {typeof check.resolved_via === 'string' && check.resolved_via && <div className="text-muted-foreground">resolved to {check.resolved_via}</div>}
                  {typeof check.error === 'string' && check.error && <div className="text-destructive">{check.error}</div>}
                </div>
              )}

              {deleteAsk && (
                <div role="alert" className="space-y-2 rounded-md border border-destructive/30 bg-destructive/10 p-2 text-sm text-destructive">
                  <div className="flex items-start gap-2"><AlertTriangle className="mt-0.5 size-4 shrink-0" aria-hidden />
                    <span>Delete this gate? The container stays {gate?.held ? 'stopped' : 'as it is'}; Bosun will not start it for you.</span>
                  </div>
                  <div className="flex gap-2">
                    <Button type="button" variant="destructive" size="sm" onClick={remove} disabled={saving}>Delete gate</Button>
                    <Button type="button" variant="outline" size="sm" onClick={() => setDeleteAsk(false)} disabled={saving}>Keep it</Button>
                  </div>
                </div>
              )}
              {error && <p role="alert" className="rounded-md border border-destructive/30 bg-destructive/10 px-2 py-1.5 text-sm text-destructive">{error}</p>}
            </>
          )}
        </DialogBody>
        <DialogFooter>
          {gate && !deleteAsk && (
            <Button type="button" variant="ghost" size="sm" className="mr-auto text-destructive" onClick={() => setDeleteAsk(true)} disabled={saving || checking}>
              <Trash2 className="size-3" aria-hidden /> Delete
            </Button>
          )}
          <Button type="button" variant="outline" onClick={() => onOpenChange(false)} disabled={saving}>Cancel</Button>
          <Button type="button" onClick={save} disabled={saving || loading || !form.url || !(gate ? gate.can_manage : canCreate)}>
            {saving && <Loader2 className="size-3 animate-spin" aria-hidden />} Save
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
