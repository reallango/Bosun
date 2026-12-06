'use client';

import { useCallback, useEffect, useState } from 'react';
import { Card, CardContent, CardHeader, CardTitle } from '@/components/ui/card';
import { Button } from '@/components/ui/button';
import { Label } from '@/components/ui/label';
import { fetchWithAuth } from '@/lib/api/fetchWithAuth';
import { readJson } from '@/lib/api/readJson';

interface ModeInfo {
  mode: 'legacy' | 'shadow' | 'package';
  modes: string[];
  description: string;
  unknown?: boolean;
  stored?: string | null;
}

const LABELS: Record<string, string> = {
  legacy: 'Legacy (default)',
  shadow: 'Shadow (compare both)',
  package: 'Package (new path)',
};

/** The collection cutover flag. Small on purpose: it is a testing switch, not a day-to-day setting. */
export default function CollectionModeCard() {
  const [info, setInfo] = useState<ModeInfo | null>(null);
  const [mode, setMode] = useState('legacy');
  const [saving, setSaving] = useState(false);
  const [message, setMessage] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);

  const load = useCallback(async () => {
    setError(null);
    try {
      const res = await fetchWithAuth('/api/os-packages/collection-mode');
      const json = await readJson<{ data?: ModeInfo; error?: { message?: string } }>(res);
      if (!res.ok || !json.data) throw new Error(json.error?.message || `HTTP ${res.status}`);
      setInfo(json.data);
      setMode(json.data.mode);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to load the collection mode');
    }
  }, []);

  useEffect(() => { void load(); }, [load]);

  const save = async () => {
    setSaving(true);
    setMessage(null);
    setError(null);
    try {
      const res = await fetchWithAuth('/api/os-packages/collection-mode', {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ mode }),
      });
      const json = await readJson<{ data?: ModeInfo; error?: { message?: string } }>(res);
      if (!res.ok || !json.data) throw new Error(json.error?.message || `HTTP ${res.status}`);
      setInfo(json.data);
      setMode(json.data.mode);
      setMessage('Saved');
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to save the collection mode');
    } finally {
      setSaving(false);
    }
  };

  return (
    <Card>
      <CardHeader>
        <CardTitle>Metric collection</CardTitle>
      </CardHeader>
      <CardContent className="space-y-3 text-sm">
        <div>
          <Label htmlFor="collection-mode">Collection path</Label>
          <select
            id="collection-mode"
            value={mode}
            onChange={e => setMode(e.target.value)}
            className="form-select mt-1.5"
            disabled={!info || saving}
          >
            {(info?.modes || ['legacy', 'shadow', 'package']).map(m => (
              <option key={m} value={m}>{LABELS[m] || m}</option>
            ))}
          </select>
          <p className="mt-1 text-xs text-muted-foreground">{info?.description}</p>
          {info?.unknown && (
            <p className="mt-1 text-xs text-warning">
              The stored value <span className="font-mono">{info.stored}</span> is not a known mode; the poller uses legacy.
            </p>
          )}
        </div>
        {error && <p className="text-xs text-destructive">{error}</p>}
        <div className="flex flex-wrap items-center gap-3">
          <Button size="sm" onClick={save} disabled={saving || !info}>{saving ? 'Saving…' : 'Save'}</Button>
          {message && <span className="text-xs text-success" role="status">{message}</span>}
        </div>
      </CardContent>
    </Card>
  );
}
