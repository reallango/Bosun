'use client';

import { useCallback, useEffect, useState } from 'react';
import { Loader2, Trash2 } from 'lucide-react';
import { PageHeader } from '@/components/settings/PageHeader';
import { Card, CardContent } from '@/components/ui/card';
import { Button } from '@/components/ui/button';
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from '@/components/ui/table';
import { LoadingSpinner } from '@/components/shared/LoadingSpinner';
import { ErrorState } from '@/components/shared/ErrorState';
import { ConfirmActionDialog } from '@/components/widgets/shared/ConfirmActionDialog';
import { fetchWithAuth } from '@/lib/api/fetchWithAuth';
import { readJson } from '@/lib/api/readJson';
import type { ContainerGate } from '@/components/widgets/declarative/ReachabilityGateDialog';

function when(iso: string | null): string {
  if (!iso) return 'never';
  const d = new Date(iso);
  return Number.isNaN(d.getTime()) ? 'never' : d.toLocaleString(undefined, { dateStyle: 'medium', timeStyle: 'short' });
}

function lastResult(gate: ContainerGate): string {
  const r = gate.last_result;
  if (!r) return 'not checked yet';
  if (r.kind === 'unknown') return `unknown: ${r.error || 'the check could not run'}`;
  return `${r.kind === 'ok' ? 'ok' : 'failed'}${r.status === null ? '' : ` · ${r.status}`}${r.ms === null ? '' : ` · ${r.ms} ms`}${r.resolved_via ? ` · ${r.resolved_via}` : ''}`;
}

export default function ReachabilitySettingsPage() {
  const [gates, setGates] = useState<ContainerGate[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState<string | null>(null);
  const [confirm, setConfirm] = useState<ContainerGate | null>(null);

  const load = useCallback(async () => {
    setError(null);
    try {
      const res = await fetchWithAuth('/api/container-gates');
      const json = await readJson<{ data?: { gates: ContainerGate[] }; error?: { message?: string } }>(res);
      if (!res.ok || !json.data) throw new Error(json.error?.message || `HTTP ${res.status}`);
      setGates(json.data.gates);
    } catch (err) {
      setGates([]);
      setError(err instanceof Error ? err.message : String(err));
    }
  }, []);
  useEffect(() => { void load(); }, [load]);

  const toggle = async (gate: ContainerGate, enabled: boolean) => {
    setBusy(gate.id); setError(null);
    try {
      const res = await fetchWithAuth(`/api/servers/${encodeURIComponent(gate.server_id)}/container-gates/${encodeURIComponent(gate.resource.name)}`, {
        method: 'PUT', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ enabled }),
      });
      const json = await readJson<{ error?: { message?: string } }>(res);
      if (!res.ok) throw new Error(json.error?.message || `HTTP ${res.status}`);
      await load();
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally { setBusy(null); }
  };

  const remove = async (gate: ContainerGate) => {
    const res = await fetchWithAuth(`/api/servers/${encodeURIComponent(gate.server_id)}/container-gates/${encodeURIComponent(gate.resource.name)}`, { method: 'DELETE' });
    const json = await readJson<{ error?: { message?: string } }>(res);
    if (!res.ok) throw new Error(json.error?.message || `HTTP ${res.status}`);
    await load();
  };

  return (
    <div className="page">
      <PageHeader title="Reachability" description="Containers that Bosun keeps running only while a URL answers. A gate stops a container after repeated failed checks and starts it again after repeated successful ones." />
      <Card>
        <CardContent className="space-y-3 pt-4">
          {error && <ErrorState message={`Could not load the gates: ${error}`} onRetry={() => void load()} />}
          {!gates ? <LoadingSpinner /> : gates.length === 0 ? (
            <p className="text-sm text-muted-foreground">No gates yet. Open a container’s menu on a widget that supports reachability and choose “Run only while reachable…”.</p>
          ) : (
            <div className="overflow-x-auto">
              <Table>
                <TableHeader>
                  <TableRow>
                    <TableHead>Container</TableHead>
                    <TableHead>URL</TableHead>
                    <TableHead>State</TableHead>
                    <TableHead>Last check</TableHead>
                    <TableHead className="w-0">Enabled</TableHead>
                    <TableHead className="w-0" />
                  </TableRow>
                </TableHeader>
                <TableBody>
                  {gates.map(gate => (
                    <TableRow key={gate.id}>
                      <TableCell>
                        <div className="font-mono text-xs">{gate.resource.name}</div>
                        <div className="text-[11px] text-muted-foreground">{gate.server_name || gate.server_id.slice(0, 8)}</div>
                      </TableCell>
                      <TableCell className="max-w-[14rem] truncate font-mono text-xs" title={gate.url}>{gate.url}</TableCell>
                      <TableCell>
                        <div className="flex flex-wrap gap-1">
                          {gate.paused_reason && <span className="rounded bg-amber-500/15 px-1.5 py-0.5 text-[11px] text-amber-700 dark:text-amber-300">checks paused: {gate.paused_reason}</span>}
                          {gate.held && <span className="rounded bg-amber-500/15 px-1.5 py-0.5 text-[11px] text-amber-700 dark:text-amber-300">Stopped by reachability check</span>}
                          {!gate.paused_reason && !gate.held && <span className="rounded bg-muted px-1.5 py-0.5 text-[11px] text-muted-foreground">{gate.enabled ? 'checking' : 'off'}</span>}
                        </div>
                      </TableCell>
                      <TableCell className="max-w-[16rem] whitespace-normal text-xs text-muted-foreground" title={lastResult(gate)}>
                        <div className="line-clamp-2 break-words">{lastResult(gate)}</div>
                        <div className="text-[11px]">{when(gate.last_checked_at)}</div>
                      </TableCell>
                      <TableCell>
                        <input type="checkbox" checked={gate.enabled} disabled={busy === gate.id || !gate.can_manage}
                          aria-label={`${gate.enabled ? 'Disable' : 'Enable'} the gate for ${gate.resource.name}`}
                          onChange={e => void toggle(gate, e.target.checked)} />
                      </TableCell>
                      <TableCell>
                        <Button type="button" variant="ghost" size="sm" className="text-destructive" disabled={busy === gate.id || !gate.can_manage}
                          onClick={() => setConfirm(gate)} aria-label={`Delete the gate for ${gate.resource.name}`}>
                          {busy === gate.id ? <Loader2 className="size-3 animate-spin" aria-hidden /> : <Trash2 className="size-3" aria-hidden />}
                        </Button>
                      </TableCell>
                    </TableRow>
                  ))}
                </TableBody>
              </Table>
            </div>
          )}
        </CardContent>
      </Card>

      <ConfirmActionDialog
        open={!!confirm}
        onOpenChange={value => { if (!value) setConfirm(null); }}
        title={confirm ? `Delete the gate for ${confirm.resource.name}?` : 'Delete gate?'}
        description={confirm?.held
          ? 'The container the gate stopped stays stopped. Bosun will not start it for you.'
          : 'Bosun stops checking this URL. The container stays as it is.'}
        confirmLabel="Delete gate"
        destructive
        onConfirm={async () => { if (confirm) await remove(confirm); setConfirm(null); }}
      />
    </div>
  );
}
