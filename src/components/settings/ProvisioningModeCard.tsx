'use client';

import { useCallback, useEffect, useState } from 'react';
import { Server } from 'lucide-react';
import { Card, CardContent, CardHeader, CardTitle } from '@/components/ui/card';
import { Label } from '@/components/ui/label';
import { useToast } from '@/components/ui/toast';
import { fetchWithAuth } from '@/lib/api/fetchWithAuth';
import { readJson } from '@/lib/api/readJson';

type Mode = 'legacy' | 'package';

const HELP: Record<Mode, string> = {
  legacy: 'Use the provisioning code built into Bosun. This is the default and the tested path.',
  package: 'Run the provisioning steps shipped in the OS package. Only use this after testing it on a throwaway host.',
};

/**
 * How new servers are provisioned. Admin-only because the choice decides which scripts run as root or
 * administrator on a host. The value is read on every request, so a change needs no restart.
 */
export default function ProvisioningModeCard() {
  const { toast } = useToast();
  const [mode, setMode] = useState<Mode | null>(null);
  const [saving, setSaving] = useState(false);

  const load = useCallback(async () => {
    try {
      const res = await fetchWithAuth('/api/os-packages/provisioning-mode');
      const json = await readJson<{ data?: { mode?: Mode } }>(res);
      setMode(json.data?.mode ?? 'legacy');
    } catch (err) {
      toast('Failed to load the provisioning mode', { variant: 'error', description: err instanceof Error ? err.message : undefined });
    }
  }, [toast]);

  useEffect(() => { load(); }, [load]);

  const change = async (next: Mode) => {
    setSaving(true);
    try {
      const res = await fetchWithAuth('/api/os-packages/provisioning-mode', {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ mode: next }),
      });
      const json = await readJson<{ data?: { mode?: Mode }; error?: { message?: string } }>(res);
      if (json.error) throw new Error(json.error.message);
      setMode(json.data?.mode ?? next);
      toast('Provisioning mode saved', { variant: 'success' });
    } catch (err) {
      toast('Could not save the provisioning mode', { variant: 'error', description: err instanceof Error ? err.message : undefined });
    } finally {
      setSaving(false);
    }
  };

  return (
    <Card>
      <CardHeader>
        <CardTitle className="flex items-center gap-2"><Server className="size-4" aria-hidden /> Provisioning</CardTitle>
      </CardHeader>
      <CardContent className="space-y-3 text-sm">
        {mode === null ? (
          <p className="text-muted-foreground">Loading…</p>
        ) : (
          <>
            <div className="space-y-1.5">
              <Label htmlFor="provisioning-mode">How new servers are set up</Label>
              <select
                id="provisioning-mode"
                className="form-select"
                value={mode}
                disabled={saving}
                onChange={e => change(e.target.value as Mode)}
              >
                <option value="legacy">Built-in provisioning (legacy)</option>
                <option value="package">Provisioning steps from the OS package</option>
              </select>
              <p className="text-xs text-muted-foreground">{HELP[mode]}</p>
            </div>
            <p className="rounded-md bg-amber-500/10 px-3 py-2 text-xs text-amber-800 dark:text-amber-300" role="note">
              Switching changes how new servers are set up. Test on a throwaway host first.
            </p>
          </>
        )}
      </CardContent>
    </Card>
  );
}
