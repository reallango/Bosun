'use client';

/**
 * The expander of a row that has a list of its own (widget API level 27): a chevron button, and the list it opens, in a
 * box with a fixed height that scrolls. Used by the bars, rings and table of a widget (the datasets of a ZFS pool).
 */
import { ChevronDown, ChevronRight } from 'lucide-react';
import type { MeterRowView } from '@/lib/widgets/runtime/meters';
import { Bar, type StatToneName } from './parts';

const TONE_TEXT: Record<StatToneName, string> = { danger: 'text-destructive', warning: 'text-warning', success: 'text-success' };

/** The chevron that opens or closes a row's list. `name` says whose list it is, for the screen reader. */
export function ExpandToggle({ open, onToggle, name, count, className }: { open: boolean; onToggle: () => void; name: string; count: number; className?: string }) {
  const label = `${open ? 'Hide' : 'Show'} ${count} ${count === 1 ? 'entry' : 'entries'} of ${name}`;
  return (
    <button type="button" onClick={e => { e.stopPropagation(); onToggle(); }} aria-expanded={open} aria-label={label} title={label}
      className={`inline-flex size-5 shrink-0 items-center justify-center rounded text-muted-foreground hover:bg-muted hover:text-foreground ${className ?? ''}`}>
      {open ? <ChevronDown className="size-3.5" aria-hidden /> : <ChevronRight className="size-3.5" aria-hidden />}
    </button>
  );
}

/** One scrollable list of lines: label (and its sub text), a thin bar and the value. */
export function ExpandLines({ lines, label }: { lines: MeterRowView[]; label: string }) {
  return (
    <ul aria-label={label} className="max-h-24 min-h-0 space-y-0.5 overflow-y-auto overscroll-contain rounded-md border border-border bg-muted/30 px-2 py-1">
      {lines.map((v, i) => (
        <li key={i} className="flex items-center gap-2 text-[11px] leading-4" title={v.sub ? `${v.label} (${v.sub}): ${v.valueText}` : `${v.label}: ${v.valueText}`}>
          <span className="min-w-[3rem] flex-1 truncate text-foreground">{v.label}</span>
          {v.sub && <span className="hidden max-w-[40%] shrink truncate text-muted-foreground @[18rem]/frame:inline">{v.sub}</span>}
          <span className="hidden w-10 shrink-0 @[12rem]/frame:block"><Bar value={v.pct} tone={v.tone} className="h-1" /></span>
          <span className={`w-9 shrink-0 text-right tabular-nums ${v.tone ? TONE_TEXT[v.tone] : 'text-foreground'}`}>{v.valueText}</span>
        </li>
      ))}
    </ul>
  );
}
