'use client';

import { useEffect, useState } from 'react';
import { Input } from '@/components/ui/input';
import { useToast } from '@/components/ui/toast';
import { fetchWithAuth } from '@/lib/api/fetchWithAuth';
import { readJson } from '@/lib/api/readJson';
import { platformLabel, usePlatforms } from '@/hooks/usePlatforms';
import { LEGACY_PLATFORM_IDS, SUPPORT_COLUMNS, supportsCovers, legacyFamilyOf } from '@/lib/widgets/runtime/legacy-keys';

/** The row of a widget type as `/api/custom-widgets` returns it. */
export interface WidgetTypeRow {
  type: string;
  display_name: string;
  default_size: string;
  min_size: string;
  refresh_interval: number;
  enabled: number;
}

const sizeOf = (raw: string, fallback: { w: number; h: number }): { w: number; h: number } => {
  try {
    const v = JSON.parse(raw);
    return Number(v?.w) > 0 && Number(v?.h) > 0 ? { w: Number(v.w), h: Number(v.h) } : fallback;
  } catch { return fallback; }
};

/**
 * Settings of one installed widget type (opened with the cog on Settings → Widgets): whether it is offered, the platforms it
 * supports, its default and minimum size and its refresh interval. Changes apply to the Add Widget picker at once.
 */
export default function WidgetTypeSettings({ row, onChanged }: { row: WidgetTypeRow; onChanged: () => void | Promise<void> }) {
  const { toast } = useToast();
  const platforms = usePlatforms();
  const [busy, setBusy] = useState(false);
  const [supports, setSupports] = useState<string[] | null>(null);
  const def = sizeOf(row.default_size, { w: 8, h: 6 });
  const min = sizeOf(row.min_size, { w: 4, h: 4 });

  useEffect(() => {
    let cancelled = false;
    fetchWithAuth(`/api/widget-definitions/${encodeURIComponent(row.type)}`)
      .then(r => r.json())
      .then(j => { if (!cancelled && Array.isArray(j?.data?.widget?.supports)) setSupports(j.data.widget.supports); })
      .catch(() => undefined);
    return () => { cancelled = true; };
  }, [row.type]);

  const shown = platforms.length
    ? platforms.map(p => ({ id: p.id, label: p.label }))
    : LEGACY_PLATFORM_IDS.map(id => ({ id, label: platformLabel(platforms, id) }));
  const isBuiltin = (id: string) => LEGACY_PLATFORM_IDS.includes(id);
  const isChecked = (id: string) => !!supports && supportsCovers(supports, id, platforms.find(p => p.id === id)?.family ?? legacyFamilyOf(id));
  const supportColumn = (id: string) => SUPPORT_COLUMNS[LEGACY_PLATFORM_IDS.indexOf(id)];

  const patch = async (body: Record<string, unknown>) => {
    setBusy(true);
    try {
      const res = await fetchWithAuth(`/api/widget-definitions/${encodeURIComponent(row.type)}`, {
        method: 'PATCH', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body),
      });
      const json = await readJson<{ error?: { message?: string } }>(res);
      if (!res.ok || json.error) throw new Error(json.error?.message || `HTTP ${res.status}`);
      await onChanged();
    } catch (err) {
      toast('Update failed', { variant: 'error', description: err instanceof Error ? err.message : undefined });
      await onChanged();   // put the fields back to what is stored
    } finally {
      setBusy(false);
    }
  };

  const number = (label: string, value: number, min_: number, max: number, onCommit: (n: number) => void, key: string) => (
    <Input key={`${key}-${value}`} type="number" min={min_} max={max} defaultValue={value} className="h-8 w-16 shrink-0" aria-label={label} disabled={busy}
      onBlur={e => { const n = Math.round(Number(e.target.value)); if (n !== value && n >= min_ && n <= max) onCommit(n); }} />
  );

  return (
    <fieldset className="mt-2 grid grid-cols-1 gap-3 rounded-lg bg-muted/50 p-3 text-sm" disabled={busy}>
      <legend className="sr-only">Settings of {row.display_name}</legend>
      <div className="flex flex-wrap items-center gap-x-4 gap-y-1 ">
        <label className="flex items-center gap-2"><input type="checkbox" checked={row.enabled === 1} onChange={e => patch({ enabled: e.target.checked })} /> Offered when adding widgets</label>
        {shown.map(p => (
          <label key={p.id} className="flex items-center gap-2" title={isBuiltin(p.id) ? undefined : 'Set by the widget package'}>
            <input type="checkbox" checked={isChecked(p.id)} disabled={!isBuiltin(p.id)}
              onChange={e => patch({ [supportColumn(p.id)]: e.target.checked })} />
            {p.label}
          </label>
        ))}
      </div>
      <div className="flex items-center gap-2">
        <span className="w-28 shrink-0 text-muted-foreground">Default size</span>
        {number('Default width', def.w, 1, 48, w => patch({ default_size: { ...def, w } }), 'dw')}
        <span aria-hidden>×</span>
        {number('Default height', def.h, 1, 48, h => patch({ default_size: { ...def, h } }), 'dh')}
      </div>
      <div className="flex items-center gap-2">
        <span className="w-28 shrink-0 text-muted-foreground">Smallest size</span>
        {number('Minimum width', min.w, 1, 48, w => patch({ min_size: { ...min, w } }), 'mw')}
        <span aria-hidden>×</span>
        {number('Minimum height', min.h, 1, 48, h => patch({ min_size: { ...min, h } }), 'mh')}
      </div>
      <div className="flex items-center gap-2">
        <span className="w-28 shrink-0 text-muted-foreground">Refresh</span>
        {number('Refresh interval (seconds)', row.refresh_interval, 5, 3600, n => patch({ refresh_interval: n }), 'ri')}
        <span className="text-muted-foreground">seconds</span>
      </div>
      <p className="text-xs text-muted-foreground ">
        Sizes are grid columns × rows. The default size is what a new widget starts with and can never be smaller than the smallest size.
      </p>
    </fieldset>
  );
}
