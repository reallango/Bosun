'use client';

import { useCallback, useEffect, useState } from 'react';
import { PageHeader } from '@/components/settings/PageHeader';
import { LoadingSpinner } from '@/components/shared/LoadingSpinner';
import { ErrorState } from '@/components/shared/ErrorState';
import { GatesTable } from '@/components/widgets/declarative/GatesBlock';
import { fetchWithAuth } from '@/lib/api/fetchWithAuth';
import { readJson } from '@/lib/api/readJson';
import { useAuth } from '@/hooks/useAuth';
import type { ReachabilityGate } from '@/lib/reachability/dto';

export default function ReachabilitySettingsPage() {
  const { user } = useAuth();
  const [gates, setGates] = useState<ReachabilityGate[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState<string | null>(null);

  const load = useCallback(async () => {
    setError(null);
    try {
      const res = await fetchWithAuth('/api/gates');
      const json = await readJson<{ data?: { gates: ReachabilityGate[] }; error?: { message?: string } }>(res);
      if (!res.ok || !json.data) throw new Error(json.error?.message || `HTTP ${res.status}`);
      setGates(json.data.gates);
    } catch (err) {
      setGates([]);
      setError(err instanceof Error ? err.message : String(err));
    }
  }, []);
  useEffect(() => { void load(); }, [load]);

  const gatePath = (gate: ReachabilityGate) => `/api/servers/${encodeURIComponent(gate.server_id)}/gates/${encodeURIComponent(gate.resource.kind)}/${encodeURIComponent(gate.resource.name)}`;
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
  const mine = (gate: ReachabilityGate) => !user || (gate.created_by.type === 'user' && gate.created_by.id === user.id);
  const others = (gates ?? []).filter(gate => gate.can_manage && !mine(gate));

  return (
    <>
      <PageHeader title="Dependencies" description="Every dependency check on every server this account can see. A package offers the check; core checks its URLs and calls the package's own start and stop actions." />
      <div className="space-y-4">
        {error && <ErrorState message={`Could not load the gates: ${error}`} onRetry={() => void load()} />}
        {!gates ? <LoadingSpinner /> : (
          <GatesTable
            gates={gates}
            noun="resource"
            showServer
            viewerId={user?.id ?? null}
            busy={busy}
            empty="No dependency checks yet. Open a widget's resource menu and choose “Dependency check…”."
            onToggle={(gate, enabled) => void run(gate.id, () => save(gate, { enabled }))}
            onTakeOver={gate => void run(gate.id, () => save(gate, {}))}
            onTakeOverAll={() => void run('all', async () => { for (const gate of others) await save(gate, {}); })}
            onDelete={remove}
          />
        )}
      </div>
    </>
  );
}
