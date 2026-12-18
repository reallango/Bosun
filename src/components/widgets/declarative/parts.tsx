'use client';

import { forwardRef } from 'react';
import { Copy, Download, ExternalLink, Info, Layers, Pause, Pencil, Play, Plus, Power, RefreshCw, RotateCw, ScrollText, Settings, Square, TerminalSquare, Trash2, Upload } from 'lucide-react';
import { evalCond, fillTemplate, type FieldSpec } from '@/lib/widgets/runtime/spec';
import { formatValue } from '@/lib/widgets/runtime/number-format';
import { fitsBox } from '@/lib/widgets/runtime/size';
import { shapeSparkline, sparklinePath, trendWindowSec, type TrendSpec } from '@/lib/widgets/runtime/trends';
import { useElementSize, useWidgetSize } from '@/components/dashboard/widget-size';
import { useTrendData } from './trends';
import { fieldListFit } from '@/lib/widgets/runtime/field-list-fit';
import { statTone } from '@/lib/widgets/runtime/stat';
import { iconButtonClass, SPARKLINE } from './styles';

/** Small pieces shared by the version 1 views and the layout blocks of the declarative widget. */

export const ICONS: Record<string, React.ComponentType<{ className?: string }>> = {
  play: Play, square: Square, 'rotate-cw': RotateCw, 'scroll-text': ScrollText, 'trash-2': Trash2, download: Download, upload: Upload,
  power: Power, 'refresh-cw': RefreshCw, 'terminal-square': TerminalSquare, pause: Pause, info: Info,
  pencil: Pencil, plus: Plus, copy: Copy, settings: Settings, 'external-link': ExternalLink, layers: Layers,
};

export const DOT: Record<string, string> = {
  green: 'bg-green-500', amber: 'bg-amber-500', red: 'bg-red-500', gray: 'bg-muted-foreground', blue: 'bg-primary',
};

export type Row = Record<string, unknown>;

export { formatValue };

/** Bar colour by how full it is. */
function barColor(pct: number): string {
  return pct >= 90 ? 'bg-red-500' : pct >= 75 ? 'bg-amber-500' : 'bg-green-500';
}

export type StatToneName = 'warning' | 'danger' | 'success';
const FIELD_TONE: Record<StatToneName, string> = { danger: 'text-destructive', warning: 'text-warning', success: 'text-success' };

const TONE_BAR: Record<StatToneName, string> = { danger: 'bg-destructive', warning: 'bg-warning', success: 'bg-success' };

export function Bar({ value, color, tone, className, heightPx }: { value: number; color?: string; tone?: StatToneName | null; className?: string; heightPx?: number }) {
  const pct = Math.max(0, Math.min(100, value));
  return (
    <div className={`${className ?? (heightPx === undefined ? 'h-1.5' : '')} w-full overflow-hidden rounded bg-muted`} style={heightPx === undefined ? undefined : { height: heightPx }} role="progressbar" aria-valuenow={Math.round(pct)} aria-valuemin={0} aria-valuemax={100}>
      <div className={`h-full ${color ?? (tone ? TONE_BAR[tone] : barColor(pct))}`} style={{ width: `${pct}%` }} />
    </div>
  );
}

/** A small line of a metric's recent history. It draws nothing when the host has no history for it. */
export function Sparkline({ trend, tone, className }: { trend: TrendSpec; tone?: StatToneName | null; className?: string }) {
  const data = useTrendData();
  const points = data ? shapeSparkline(data.series[trend.metric] ?? [], trendWindowSec(trend.window), data.to) : [];
  if (points.length < 2) return null;
  const stroke = tone === 'danger' ? 'stroke-destructive' : tone === 'warning' ? 'stroke-warning' : tone === 'success' ? 'stroke-success' : 'stroke-primary';
  return (
    <svg viewBox="0 0 100 30" preserveAspectRatio="none" className={className ?? SPARKLINE} aria-hidden="true">
      <path d={sparklinePath(points)} fill="none" strokeWidth={1.5} vectorEffect="non-scaling-stroke" className={stroke} />
    </svg>
  );
}

/**
 * Labelled values of one object: gauges for the ones with a `bar`, plain pairs for the rest. In a layout widget body
 * (`fit`), the list measures its own box and tightens its gaps, lines and bars before it lets the single outer body
 * scroll.
 */
export function Fields({ fields, data, fit = false }: { fields: FieldSpec[]; data: unknown; fit?: boolean }) {
  const { size, heightSize } = useWidgetSize();
  const { ref, height } = useElementSize<HTMLDivElement>();
  const shown = fields.filter(f => fitsBox(f, size, heightSize) && (!f.when || evalCond(f.when, data)));
  const rows = shown.map(f => {
    const text = formatValue(fillTemplate(f.value, data), f.format);
    const bar = f.bar ? Number(fillTemplate(f.bar, data)) : NaN;
    const tone = statTone(f.tone, data as Parameters<typeof statTone>[1]);
    return { f, text, bar, tone };
  });
  const layout = fit && height > 0 ? fieldListFit(rows.length, rows.filter(r => Number.isFinite(r.bar)).length, height) : null;
  return (
    <div
      ref={fit ? ref : undefined}
      className={fit ? 'flex min-h-0 flex-1 flex-col' : 'space-y-1.5'}
      style={layout ? { rowGap: layout.gapPx } : undefined}
    >
      {rows.map(({ f, text, bar, tone }) => (
        <div key={f.label}>
          <div className="flex items-baseline justify-between gap-2 text-xs" style={layout ? { lineHeight: `${layout.lineHeightPx}px` } : undefined}>
            <span className="text-muted-foreground">{f.label}</span>
            <span className={`truncate font-medium ${tone ? FIELD_TONE[tone] : f.emphasis === 'muted' ? 'text-muted-foreground' : 'text-foreground'}`}>{text || '—'}</span>
          </div>
          {Number.isFinite(bar) && <Bar value={bar} heightPx={layout?.barHeightPx} />}
          {f.trend && <Sparkline trend={f.trend} />}
        </div>
      ))}
    </div>
  );
}

type IconBtnProps = React.ButtonHTMLAttributes<HTMLButtonElement> & { label: string };

export const IconBtn = forwardRef<HTMLButtonElement, IconBtnProps>(function IconBtn({ label, children, className, ...rest }, ref) {
  return (
    <button ref={ref} type="button" aria-label={label} title={label} {...rest}
      className={`${iconButtonClass} [&_svg]:size-3.5 ${className || ''}`}>
      {children}
    </button>
  );
});
