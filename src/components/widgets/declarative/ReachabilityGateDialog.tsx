'use client';

import { useCallback, useEffect, useMemo, useState } from 'react';
import { AlertTriangle, Loader2, Trash2 } from 'lucide-react';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import { Dialog, DialogBody, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from '@/components/ui/dialog';
import { fetchWithAuth } from '@/lib/api/fetchWithAuth';
import { readJson } from '@/lib/api/readJson';
import type { ReachabilityGate } from '@/lib/reachability/dto';
import type { ReachabilityOptionSpec, ReachabilitySpec } from '@/lib/widgets/runtime/spec-reachability';
import { fillTemplate } from '@/lib/widgets/runtime/spec';
import { useAuth } from '@/hooks/useAuth';

const baseUrl = (serverId: string) => `/api/servers/${encodeURIComponent(serverId)}/gates`;

/** The gates of one server, by resource name. Fetched only when the widget declares `reachability`. */
export function useGates(serverId: string, enabled: boolean) {
  const [gates, setGates] = useState<ReachabilityGate[]>([]);
  const [version, setVersion] = useState(0);
  const reload = useCallback(() => setVersion(v => v + 1), []);
  useEffect(() => {
    if (!enabled) { setGates([]); return; }
    let live = true;
    (async () => {
      try {
        const res = await fetchWithAuth(baseUrl(serverId));
        const json = await readJson<{ data?: { gates: ReachabilityGate[] }; error?: { message?: string } }>(res);
        if (live && res.ok && json.data) setGates(json.data.gates);
      } catch {
        // A widget that cannot show the gate list still shows its resources.
      }
    })();
    return () => { live = false; };
  }, [serverId, enabled, version]);
  const byResource = useMemo(() => new Map(gates.map(g => [g.resource.name, g])), [gates]);
  return { gates, byResource, reload };
}

export function ReachabilityBadge({ gate }: { gate: ReachabilityGate | undefined }) {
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

function resultLine(gate: ReachabilityGate): string {
  const r = gate.last_result;
  if (!r) return 'No check has run yet.';
  if (r.kind === 'unknown') return `Unknown: ${r.error || 'the check could not run'} (${when(r.at)})`;
  const status = r.status === null ? 'no status' : `status ${r.status}`;
  const ms = r.ms === null ? '' : ` in ${r.ms} ms`;
  const state = r.state ? ` · state ${r.state}` : '';
  const detail = r.detail ? ` · ${r.detail}` : '';
  return `${r.kind === 'ok' ? 'Answered' : 'Did not answer'}: ${status}${ms}${state}${detail}${r.error ? ` · ${r.error}` : ''} (${when(r.at)})`;
}

const DEFAULTS = { url: 'http://', interval_s: '30', timeout_s: '5', fail_after: '3', recover_after: '2', accept: '200-399', enabled: true };
type Form = typeof DEFAULTS;
type OptionValue = string | boolean;

interface Props {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  serverId: string;
  widgetType: string;
  resource: string;
  reachability: ReachabilitySpec;
  /** The caller may create a gate for this resource (the stop action's permission). */
  canCreate: boolean;
  onChanged: () => void;
}

function defaultValue(spec: ReachabilityOptionSpec): OptionValue {
  if (spec.type === 'boolean') return spec.default === true;
  return spec.default === undefined ? '' : String(spec.default);
}

function optionValues(reachability: ReachabilitySpec, stored: Record<string, string> | null): Record<string, OptionValue> {
  return Object.fromEntries(Object.entries(reachability.options).map(([name, spec]) => {
    const value = stored && name in stored ? stored[name] : undefined;
    if (value === undefined) return [name, defaultValue(spec)];
    return [name, spec.type === 'boolean' ? value === 'true' : value];
  }));
}

function optionArgs(values: Record<string, OptionValue>, specs: Record<string, ReachabilityOptionSpec>): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const [name, spec] of Object.entries(specs)) {
    const value = values[name];
    if (value === undefined) continue;
    if (spec.type === 'boolean') out[name] = value === true;
    else if (String(value) !== '') out[name] = String(value);
  }
  return out;
}

/** "Run only while reachable…": the gate form, its current state, and a read-only check of the URL. */
export function ReachabilityGateDialog({ open, onOpenChange, serverId, widgetType, resource, reachability, canCreate, onChanged }: Props) {
  const { user } = useAuth();
  const [gate, setGate] = useState<ReachabilityGate | null>(null);
  const [form, setForm] = useState<Form>(DEFAULTS);
  const [options, setOptions] = useState<Record<string, OptionValue>>({});
  const [loading, setLoading] = useState(false);
  const [saving, setSaving] = useState(false);
  const [checking, setChecking] = useState(false);
  const [deleteAsk, setDeleteAsk] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [check, setCheck] = useState<Record<string, unknown> | null>(null);

  const gatePath = `${baseUrl(serverId)}/${encodeURIComponent(reachability.target)}/${encodeURIComponent(resource)}`;

  useEffect(() => {
    if (!open) return;
    let live = true;
    setLoading(true); setError(null); setCheck(null); setDeleteAsk(false);
    (async () => {
      try {
        const res = await fetchWithAuth(gatePath);
        const json = await readJson<{ data?: { gate: ReachabilityGate }; error?: { message?: string; code?: string } }>(res);
        if (!live) return;
        if (res.status === 404) {
          setGate(null);
          setForm({ ...DEFAULTS, url: 'http://' });
          setOptions(optionValues(reachability, null));
          return;
        }
        if (!res.ok || !json.data) throw new Error(json.error?.message || `HTTP ${res.status}`);
        const g = json.data.gate;
        setGate(g);
        setForm({
          url: g.url, interval_s: String(g.interval_s), timeout_s: String(g.timeout_s),
          fail_after: String(g.fail_after), recover_after: String(g.recover_after), accept: g.accept, enabled: g.enabled,
        });
        setOptions(optionValues(reachability, g.options));
      } catch (err) {
        if (live) setError(err instanceof Error ? err.message : String(err));
      } finally {
        if (live) setLoading(false);
      }
    })();
    return () => { live = false; };
  }, [open, gatePath, reachability]);

  const field = (name: keyof Form, value: string | boolean) => setForm(f => ({ ...f, [name]: value }));
  const option = (name: string, value: OptionValue) => setOptions(o => ({ ...o, [name]: value }));

  const save = async () => {
    setSaving(true); setError(null);
    try {
      const res = await fetchWithAuth(gatePath, {
        method: 'PUT', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          widget_type: widgetType,
          url: form.url, options: optionArgs(options, reachability.options),
          interval_s: Number(form.interval_s), timeout_s: Number(form.timeout_s),
          fail_after: Number(form.fail_after), recover_after: Number(form.recover_after),
          accept: form.accept, enabled: form.enabled,
        }),
      });
      const json = await readJson<{ data?: { gate: ReachabilityGate }; error?: { message?: string } }>(res);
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
          ...optionArgs(options, reachability.options),
          [reachability.checkParam]: resource,
          url: form.url, timeout_s: Number(form.timeout_s), accept: form.accept,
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
      const res = await fetchWithAuth(gatePath, { method: 'DELETE' });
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

  const optionField = (name: string, spec: ReachabilityOptionSpec) => {
    const id = `gate-option-${name}`;
    const label = spec.label || name;
    const value = options[name];
    if (spec.type === 'boolean') {
      return (
        <label key={name} className="flex items-center gap-2 text-sm">
          <input id={id} type="checkbox" checked={value === true} onChange={e => option(name, e.target.checked)} /> {label}
          {spec.help && <span className="text-xs text-muted-foreground">{spec.help}</span>}
        </label>
      );
    }
    return (
      <label key={name} className="space-y-1">
        <Label htmlFor={id}>{label}</Label>
        {spec.type === 'text'
          ? <textarea id={id} value={String(value ?? '')} onChange={e => option(name, e.target.value)} placeholder={spec.placeholder}
              className="flex min-h-16 w-full rounded-md border border-input bg-transparent px-3 py-2 text-sm shadow-sm" />
          : <Input id={id} type={spec.type === 'number' ? 'number' : 'text'} min={spec.type === 'number' ? spec.min : undefined}
              max={spec.type === 'number' ? spec.max : undefined} value={String(value ?? '')}
              onChange={e => option(name, e.target.value)} placeholder={spec.placeholder} />}
        {spec.help && <span className="text-xs text-muted-foreground">{spec.help}</span>}
      </label>
    );
  };

  const checkState = check && typeof check[reachability.state.field] === 'string' ? String(check[reachability.state.field]) : 'unknown';

  return (
    <Dialog open={open} onOpenChange={value => { if (!saving) onOpenChange(value); }}>
      <DialogContent size="lg">
        <DialogHeader>
          <DialogTitle>Run {resource} only while reachable</DialogTitle>
          <DialogDescription>
            Bosun checks the URL from {gate?.server_name || 'the host'} and stops this {reachability.noun} after repeated failures.
            It starts it again after repeated successes, but only if this gate stopped it. A {reachability.noun} you stop by hand
            stays stopped. The gates of this host are listed on the {reachability.settings.tabLabel} tab of {fillTemplate(reachability.settings.screenLabel, { server: { name: gate?.server_name || 'this host' } }).trim() || 'its page'}.
          </DialogDescription>
        </DialogHeader>
        <DialogBody className="space-y-3">
          {loading ? <div className="flex items-center gap-2 text-sm text-muted-foreground"><Loader2 className="size-4 animate-spin" aria-hidden /> Loading…</div> : (
            <>
              <div className="grid gap-3 sm:grid-cols-2">
                <label className="space-y-1 sm:col-span-2">
                  <Label htmlFor="gate-url">URL to check</Label>
                  <Input id="gate-url" value={form.url} onChange={e => field('url', e.target.value)} placeholder="http://bosun:3042/api/health" />
                  <span className="text-xs text-muted-foreground">An absolute http or https URL.</span>
                </label>
                {Object.entries(reachability.options).map(([name, spec]) => optionField(name, spec))}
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
                <p className="text-xs text-muted-foreground sm:col-span-2">Turning this off or deleting the gate leaves a {reachability.noun} the gate stopped stopped. Runs as {gate?.created_by.name || user?.username || 'you'}; saving makes you the creator.</p>
                {reachability.help && <p className="text-xs text-muted-foreground sm:col-span-2">{reachability.help}</p>}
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
                  <div><span className="font-medium">Result:</span> {checkState} · {check.ok ? 'answered' : 'did not answer'}
                    {check.status !== null && check.status !== undefined ? ` · status ${String(check.status)}` : ''}
                    {check.ms !== null && check.ms !== undefined ? ` · ${String(check.ms)} ms` : ''}
                  </div>
                  {typeof check.detail === 'string' && check.detail && <div className="text-muted-foreground">{check.detail}</div>}
                  {typeof check.error === 'string' && check.error && <div className="text-destructive">{check.error}</div>}
                </div>
              )}

              {deleteAsk && (
                <div role="alert" className="space-y-2 rounded-md border border-destructive/30 bg-destructive/10 p-2 text-sm text-destructive">
                  <div className="flex items-start gap-2"><AlertTriangle className="mt-0.5 size-4 shrink-0" aria-hidden />
                    <span>Delete this gate? The {reachability.noun} {gate?.held ? 'stays stopped' : 'stays as it is'}; Bosun will not start it for you.</span>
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
