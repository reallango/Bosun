'use client';

import { useEffect, useState } from 'react';
import { RANGE_OPTIONS } from '@/hooks/useMetrics';

export interface StatsWindow { from: number; to: number }

interface Props {
  range: string;
  custom: StatsWindow | null;
  onRange: (range: string) => void;
  onCustom: (window: StatsWindow) => void;
  onReset: () => void;
}

const pad = (n: number) => String(n).padStart(2, '0');

/** A `datetime-local` value in the browser's timezone. */
function inputValue(sec: number): string {
  const d = new Date(sec * 1000);
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}T${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

function epoch(value: string): number | null {
  const ms = new Date(value).getTime();
  return Number.isFinite(ms) ? Math.floor(ms / 1000) : null;
}

/** Preset ranges, a custom start/end window, and the way back from a drag zoom. */
export function StatsTimeControls({ range, custom, onRange, onCustom, onReset }: Props) {
  const now = Math.floor(Date.now() / 1000);
  const presetSeconds: Record<string, number> = { '15m': 900, '1h': 3600, '6h': 21600, '24h': 86400, '7d': 604800, '30d': 2592000, '90d': 7776000, '1y': 31536000 };
  const span = presetSeconds[range] ?? 86400;
  const [from, setFrom] = useState(() => inputValue(custom?.from ?? now - span));
  const [to, setTo] = useState(() => inputValue(custom?.to ?? now));

  useEffect(() => {
    setFrom(inputValue(custom?.from ?? Math.floor(Date.now() / 1000) - span));
    setTo(inputValue(custom?.to ?? Math.floor(Date.now() / 1000)));
  }, [custom?.from, custom?.to, span]);

  const apply = () => {
    const a = epoch(from);
    const b = epoch(to);
    if (a !== null && b !== null && b > a) onCustom({ from: a, to: b });
  };

  return (
    <div className="flex flex-wrap items-center gap-1.5" role="group" aria-label="Time range">
      {RANGE_OPTIONS.map(r => (
        <button key={r} onClick={() => onRange(r)}
          className={`rounded-md px-2.5 py-1 text-sm ${!custom && r === range ? 'bg-blue-600 text-white' : 'border border-gray-200 text-gray-600 hover:bg-gray-100 dark:border-gray-700 dark:text-gray-300 dark:hover:bg-gray-800'}`}>
          {r}
        </button>
      ))}
      <span className="mx-1 h-5 w-px bg-gray-200 dark:bg-gray-700" aria-hidden />
      <label className="flex items-center gap-1 text-xs text-gray-500">
        From
        <input type="datetime-local" value={from} onChange={e => setFrom(e.target.value)}
          className="rounded border border-gray-200 bg-transparent px-1.5 py-0.5 text-xs dark:border-gray-700 dark:bg-gray-900" />
      </label>
      <label className="flex items-center gap-1 text-xs text-gray-500">
        To
        <input type="datetime-local" value={to} onChange={e => setTo(e.target.value)}
          className="rounded border border-gray-200 bg-transparent px-1.5 py-0.5 text-xs dark:border-gray-700 dark:bg-gray-900" />
      </label>
      <button onClick={apply} className="rounded-md border border-gray-200 px-2 py-1 text-xs text-gray-600 hover:bg-gray-100 dark:border-gray-700 dark:text-gray-300 dark:hover:bg-gray-800">
        Apply
      </button>
      {custom && (
        <button onClick={onReset} className="rounded-md border border-gray-200 px-2 py-1 text-xs text-gray-600 hover:bg-gray-100 dark:border-gray-700 dark:text-gray-300 dark:hover:bg-gray-800">
          Reset zoom
        </button>
      )}
    </div>
  );
}
