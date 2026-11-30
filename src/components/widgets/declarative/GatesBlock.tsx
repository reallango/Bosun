'use client';

import { useCallback, useEffect, useState } from 'react';
import { Loader2, Pencil, Trash2 } from 'lucide-react';
import { Button } from '@/components/ui/button';
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from '@/components/ui/table';
import { LoadingSpinner } from '@/components/shared/LoadingSpinner';
import { ErrorState } from '@/components/shared/ErrorState';
import { ConfirmActionDialog } from '@/components/widgets/shared/ConfirmActionDialog';
import { fetchWithAuth } from '@/lib/api/fetchWithAuth';
import { readJson } from '@/lib/api/readJson';
import { useAuth } from '@/providers/AuthProvider';
import type { ReachabilityGate } from '@/lib/reachability/dto';
import type { ReachabilitySpec } from '@/lib/widgets/runtime/spec-reachability';
import { ReachabilityGateDialog } from './ReachabilityGateDialog';

const baseUrl = (serverId: string) => `/api/servers/${encodeURIComponent(serverId)}/gates`;

function when(iso: string | null): string {
  if (!iso) return 'never';
  const d = new Date(iso);
  return Number.isNaN(d.getTime()) ? 'never' : d.toLocaleString(undefined, { dateStyle: 'medium', timeStyle: 'short' });
}

function lastResult(gate: ReachabilityGate): string {
  const r = gate.last_result;
  if (!r) return 'not checked yet';
  if (r.kind === 'unknown') return `unknown: ${r.error || 'the check could not run'}`;
  if (r.urls?.length) {
    const down = r.urls.filter(u => !u.ok);
    return `${r.kind === 'ok' ? 'ok' : 'failed'} · ${r.urls.length - down.length}/${r.urls.length} answered${down.length ? ` · down: ${down.map(u => u.url).join(', ')}` : ''}${r.ms === null ? '' : ` · ${r.ms} ms`}`;
  }
  const state = r.state ? ` · ${r.state}` : '';
  const detail = r.detail ? ` · ${r.detail}` : '';
  return `${r.kind === 'ok' ? 'ok' : 'failed'}${r.status === null ? '' : ` · ${r.status}`}${r.ms === null ? '' : ` · ${r.ms} ms`}${state}${detail}`;
}

/** The URLs in the table: one line, or the first plus "+N" when there are many, with failing ones marked. */
function GateUrls({ gate }: { gate: ReachabilityGate }) {
  const urls = gate.urls?.length ? gate.urls : [gate.url];
  const down = new Set((gate.last_result?.urls ?? []).filter(u => !u.ok).map(u => u.url));
  const shown = urls.length <= 2 ? urls : urls.slice(0, 1);
  return (
    <div className="max-w-[14rem] space-y-0.5 font-mono text-xs" title={urls.map(u => `${down.has(u) ? 'down: ' : ''}${u}`).join('\n')}>
      {shown.map(url => <div key={url} className={down.has(url) ? 'truncate text-destructive' : 'truncate'}>{url}</div>)}
      {urls.length > shown.length && (
        <div className={down.size ? 'text-destructive' : 'text-muted-foreground'}>
          +{urls.length - shown.length} more{down.size ? ` · ${down.size} down` : ''}
        </div>
      )}
    </div>
  );
}

interface TableProps {
  gates: ReachabilityGate[];
  noun: string;
  viewerId: string | null;
  busy: string | null;
  empty: string;
  showServer?: boolean;
  onToggle: (gate: ReachabilityGate, enabled: boolean) => void;
  onTakeOver: (gate: ReachabilityGate) => void;
  onTakeOverAll: () => void;
  onEdit?: (gate: ReachabilityGate) => void;
  onDelete: (gate: ReachabilityGate) => Promise<void>;
}

/** The gate rows without any data loading, so a render test and the block share one table. */
export function GatesTable({ gates, noun, viewerId, busy, empty, showServer, onToggle, onTakeOver, onTakeOverAll, onEdit, onDelete }: TableProps) {
  const [confirm, setConfirm] = useState<ReachabilityGate | null>(null);
  const notMine = (gate: ReachabilityGate) => gate.can_manage && !!viewerId && (gate.created_by.type !== 'user' || gate.created_by.id !== viewerId);
  const others = gates.filter(notMine);
  const heading = noun.charAt(0).toUpperCase() + noun.slice(1);
  if (gates.length === 0) return <p className="text-sm text-muted-foreground">{empty}</p>;
  return (
    <>
      <div className="overflow-x-auto">
        {others.length > 1 && (
          <div className="mb-2 flex items-center justify-between gap-2 rounded-md bg-muted/50 px-3 py-2 text-xs text-muted-foreground">
            <span>{others.length} gates run as someone else. They pause if that person or API key loses access.</span>
            <Button type="button" size="sm" variant="outline" disabled={busy !== null} onClick={onTakeOverAll}>
              {busy === 'all' ? <Loader2 className="size-3 animate-spin" aria-hidden /> : null} Run all as me
            </Button>
          </div>
        )}
        <Table>
          <TableHeader>
            <TableRow>
              <TableHead>{heading}</TableHead>
              {showServer && <TableHead>Server</TableHead>}
              <TableHead>URLs</TableHead>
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
                  <div className="text-[11px] text-muted-foreground">
                    {gate.resource.kind} · runs as {gate.created_by.name}{gate.created_by.type === 'api_key' ? ' (API key)' : ''}
                    {notMine(gate) && (
                      <button type="button" className="ml-1 underline underline-offset-2 hover:text-foreground disabled:opacity-50" disabled={busy !== null}
                        onClick={() => onTakeOver(gate)}>Run as me</button>
                    )}
                  </div>
                </TableCell>
                {showServer && <TableCell className="whitespace-nowrap text-xs">{gate.server_name || gate.server_id}</TableCell>}
                <TableCell><GateUrls gate={gate} /></TableCell>
                <TableCell>
                  <div className="flex flex-wrap gap-1">
                    {gate.paused_reason && <span className="rounded bg-amber-500/15 px-1.5 py-0.5 text-[11px] text-amber-700 dark:text-amber-300">checks paused: {gate.paused_reason}</span>}
                    {gate.held && <span className="rounded bg-amber-500/15 px-1.5 py-0.5 text-[11px] text-amber-700 dark:text-amber-300">Stopped by dependency check</span>}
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
                    onChange={e => onToggle(gate, e.target.checked)} />
                </TableCell>
                <TableCell>
                  <div className="flex items-center">
                    {onEdit && (
                      <Button type="button" variant="ghost" size="sm" disabled={busy === gate.id}
                        onClick={() => onEdit(gate)} aria-label={`Edit the gate for ${gate.resource.name}`}>
                        <Pencil className="size-3" aria-hidden /> Edit
                      </Button>
                    )}
                    <Button type="button" variant="ghost" size="sm" className="text-destructive" disabled={busy === gate.id || !gate.can_manage}
                      onClick={() => setConfirm(gate)} aria-label={`Delete the gate for ${gate.resource.name}`}>
                      {busy === gate.id ? <Loader2 className="size-3 animate-spin" aria-hidden /> : <Trash2 className="size-3" aria-hidden />}
                    </Button>
                  </div>
                </TableCell>
              </TableRow>
            ))}
          </TableBody>
        </Table>
      </div>
      <ConfirmActionDialog
        open={!!confirm}
        onOpenChange={value => { if (!value) setConfirm(null); }}
        title={confirm ? `Delete the gate for ${confirm.resource.name}?` : 'Delete gate?'}
        description={confirm?.held
          ? `The ${noun} the gate stopped stays stopped. Bosun will not start it for you.`
          : `Bosun stops checking this URL. The ${noun} stays as it is.`}
        confirmLabel="Delete gate"
        destructive
        onConfirm={async () => { if (confirm) await onDelete(confirm); setConfirm(null); }}
      />
    </>
  );
}

interface Props {
  serverId: string;
  widgetType: string;
  reachability?: ReachabilitySpec;
  empty?: string;
}

/** The server's gates of this widget type, with enable, delete, Run as me and an editor for each resource. */
export function GatesBlock({ serverId, widgetType, reachability, empty }: Props) {
  const { user } = useAuth();
  const [gates, setGates] = useState<ReachabilityGate[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState<string | null>(null);
  const [editing, setEditing] = useState<ReachabilityGate | null>(null);

  const load = useCallback(async () => {
    setError(null);
    try {
      const res = await fetchWithAuth(baseUrl(serverId));
      const json = await readJson<{ data?: { gates: ReachabilityGate[] }; error?: { message?: string } }>(res);
      if (!res.ok || !json.data) throw new Error(json.error?.message || `HTTP ${res.status}`);
      setGates(json.data.gates.filter(gate => gate.widget_type === widgetType));
    } catch (err) {
      setGates([]);
      setError(err instanceof Error ? err.message : String(err));
    }
  }, [serverId, widgetType]);
  useEffect(() => { void load(); }, [load]);

  const gatePath = (gate: ReachabilityGate) => `${baseUrl(serverId)}/${encodeURIComponent(gate.resource.kind)}/${encodeURIComponent(gate.resource.name)}`;
  const save = async (gate: ReachabilityGate, body: Record<string, unknown>) => {
    const res = await fetchWithAuth(gatePath(gate), {
      method: 'PUT', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body),
    });
    const json = await readJson<{ error?: { message?: string } }>(res);
    if (!res.ok) throw new Error(json.error?.message || `HTTP ${res.status}`);
  };
  const run = async (id: string, work: () => Promise<void>) => {
    setBusy(id); setError(null);
    try { await work(); await load(); } catch (err) { setError(err instanceof Error ? err.message : String(err)); } finally { setBusy(null); }
  };
  const remove = async (gate: ReachabilityGate) => {
    const res = await fetchWithAuth(gatePath(gate), { method: 'DELETE' });
    const json = await readJson<{ error?: { message?: string } }>(res);
    if (!res.ok) throw new Error(json.error?.message || `HTTP ${res.status}`);
    await load();
  };
  const notMine = (gate: ReachabilityGate) => gate.can_manage && !!user && (gate.created_by.type !== 'user' || gate.created_by.id !== user.id);
  const others = (gates ?? []).filter(notMine);
  const noun = reachability?.noun || 'resource';

  return (
    <div className="space-y-3">
      {error && <ErrorState message={`Could not load the gates: ${error}`} onRetry={() => void load()} />}
      {!gates ? <LoadingSpinner /> : (
        <GatesTable
          gates={gates}
          noun={noun}
          viewerId={user?.id ?? null}
          busy={busy}
          empty={empty || `No dependency checks yet. Open a ${noun}’s menu and choose “Dependency check…”.`}
          onToggle={(gate, enabled) => void run(gate.id, () => save(gate, { enabled }))}
          onTakeOver={gate => void run(gate.id, () => save(gate, {}))}
          onTakeOverAll={() => void run('all', async () => { for (const gate of others) await save(gate, {}); })}
          onEdit={setEditing}
          onDelete={remove}
        />
      )}
      {reachability && editing && (
        <ReachabilityGateDialog
          open
          onOpenChange={open => { if (!open) setEditing(null); }}
          serverId={serverId}
          widgetType={widgetType}
          resource={editing.resource.name}
          reachability={reachability}
          canCreate={editing.can_manage}
          onChanged={() => void load()}
        />
      )}
    </div>
  );
}
