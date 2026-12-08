'use client';

import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { Responsive, type Layout, type Layouts } from 'react-grid-layout';
import 'react-grid-layout/css/styles.css';
import 'react-resizable/css/styles.css';
import { LayoutGrid } from 'lucide-react';
import { Widget } from '@/types/widget';
import { GridBreakpoint, LayoutItem } from '@/types/dashboard';
import {
  breakpointForWidth,
  stickyBreakpoint,
  stickyBreakpoints,
  GRID_COLS,
  GRID_MARGIN,
  GRID_ROW_HEIGHT,
  STACKED_BREAKPOINTS,
  buildResponsiveLayouts,
  type LayoutSource,
} from '@/lib/widget-sizes';
import { WidgetFrame } from './WidgetFrame';
import { getWidgetDefinition } from '@/components/widgets/registry';
import { EmptyState } from '@/components/shared/EmptyState';
import { useWidgetDefinitions } from '@/hooks/useWidgetDefinitions';
import { useWidgetNames } from '@/hooks/useWidgetNames';
import { ensureArray } from '@/lib/api/ensureArray';
import { allows, draggedDimension, nearestAllowed, toGridSize, type MinSize } from '@/lib/widgets/min-sizes';

// The container is measured with a ResizeObserver (not WidthProvider, which only
// listens to window resizes and misses sidebar collapse); never a fixed width.

interface DashboardGridProps {
  dashboardId: string;
  widgets: Widget[];
  /** Show each widget's server badge (false on a dashboard that is already for one server). */
  showServer?: boolean;
  /** Called only after the user drags/resizes, with the layout of the breakpoint that was edited. */
  onLayoutChange?: (breakpoint: GridBreakpoint, items: LayoutItem[]) => void;
  /** Edit mode: enables drag & resize. */
  editable?: boolean;
  onWidgetRemoved?: () => void;
  onRefresh?: () => void;
  emptyAction?: React.ReactNode;
  /** Rendered above the grid (edit mode): gets the size being shown and a reader of its current arrangement. */
  editBar?: (breakpoint: GridBreakpoint, currentLayout: () => LayoutItem[]) => React.ReactNode;
}



function useContainerWidth(enabled: boolean) {
  const ref = useRef<HTMLDivElement>(null);
  const [width, setWidth] = useState(0);
  useEffect(() => {
    const el = ref.current;
    if (!enabled || !el) return;
    const measure = (w: number) => setWidth(prev => (prev === w ? prev : w));
    measure(Math.floor(el.getBoundingClientRect().width));
    if (typeof ResizeObserver === 'undefined') {
      const onResize = () => measure(Math.floor(el.getBoundingClientRect().width));
      window.addEventListener('resize', onResize);
      return () => window.removeEventListener('resize', onResize);
    }
    const ro = new ResizeObserver(entries => {
      const entry = entries[0];
      if (entry) measure(Math.floor(entry.contentRect.width));
    });
    ro.observe(el);
    return () => ro.disconnect();
  }, [enabled]);
  return { ref, width };
}

function useCoarsePointer() {
  const [coarse, setCoarse] = useState(false);
  useEffect(() => {
    if (typeof window === 'undefined' || !window.matchMedia) return;
    const mq = window.matchMedia('(pointer: coarse)');
    const update = () => setCoarse(mq.matches);
    update();
    mq.addEventListener?.('change', update);
    return () => mq.removeEventListener?.('change', update);
  }, []);
  return coarse;
}

export function DashboardGrid({
  dashboardId,
  widgets,
  showServer = true,
  onLayoutChange,
  editable = false,
  onWidgetRemoved,
  onRefresh,
  emptyAction,
  editBar,
}: DashboardGridProps) {
  const safeWidgets = useMemo(() => ensureArray<Widget>(widgets), [widgets]);
  const names = useWidgetNames();
  const definitions = useWidgetDefinitions();

  // Size hints live in the widget definition, not in the saved widget row.
  const sizedWidgets = useMemo<LayoutSource[]>(() => safeWidgets.map(w => {
    const def = definitions[w.widget_type];
    return {
      ...w,
      grid_max_w: def?.maxSize ? toGridSize(def.maxSize).w : null,
      grid_max_h: def?.maxSize ? toGridSize(def.maxSize).h : null,
      phone_height: def?.phoneHeight ? def.phoneHeight * 2 : null,
    };
  }), [safeWidgets, definitions]);

  const { ref: containerRef, width } = useContainerWidth(safeWidgets.length > 0);
  // Sticky: a width that moves a few pixels around a breakpoint (a scrollbar coming and going) keeps the size shown.
  const shownRef = useRef<GridBreakpoint | null>(null);
  const breakpoint = width > 0 ? stickyBreakpoint(width, shownRef.current) : breakpointForWidth(width);
  if (width > 0) shownRef.current = breakpoint;

  // Layouts for every breakpoint: saved per-breakpoint rects, otherwise derived from lg. Floors are pixels, so the size shown
  // is built for the measured width: a widget that is too small for it here (a layout from a larger screen, or one scaled
  // down to fewer columns) is made larger, and the grid moves what it now overlaps. Stepped by 16 px, so a window being
  // dragged does not rebuild the layout on every pixel.
  const stepWidth = width > 0 ? Math.floor(width / 16) * 16 : 0;
  const derived = useMemo(
    () => buildResponsiveLayouts(sizedWidgets, stepWidth || undefined, stepWidth ? breakpoint : undefined),
    [sizedWidgets, stepWidth, breakpoint],
  );
  const [layouts, setLayouts] = useState<Layouts>(derived);
  const layoutsRef = useRef(layouts);
  layoutsRef.current = layouts;
  useEffect(() => {
    setLayouts(derived);
  }, [derived]);
  const adjustedCount = (derived[breakpoint] ?? []).filter(item => item.adjusted).length;
  // The grid picks its own size from `breakpoints`: the thresholds around the size chosen here, so both always agree.
  const gridBreakpoints = stickyBreakpoints(width > 0 ? breakpoint : null);
  const breakpointRef = useRef(breakpoint);
  breakpointRef.current = breakpoint;
  const coarse = useCoarsePointer();

  // Every item's allowed shapes at the size being shown; RGL only knows the loosest floor, so a resize may land
  // between options and is corrected here before it is persisted.
  const minSizesByWidget = useMemo(() => {
    const map = new Map<string, MinSize[]>();
    for (const item of derived[breakpoint] ?? []) if (item.minSizes?.length) map.set(item.i, item.minSizes);
    return map;
  }, [derived, breakpoint]);

  const stacked = STACKED_BREAKPOINTS.includes(breakpoint);
  // No drag/resize on phones with touch: it fights with page scrolling.
  const interactive = editable && !(coarse && stacked);

  // Keeps RGL controlled (so it does not snap back) but never persists:
  // this also fires on mount and on breakpoint switches.
  const handleLayoutChange = useCallback((_current: Layout[], all: Layouts) => {
    setLayouts(all);
  }, []);

  // Keep the shape the person is dragging where an option allows it; otherwise grow to the nearest allowed one.
  const handleResize = useCallback((_layout: Layout[], oldItem: Layout, newItem: Layout, placeholder: Layout) => {
    const options = minSizesByWidget.get(newItem.i);
    if (!options || allows(options, newItem.w, newItem.h)) return;
    const near = nearestAllowed(options, newItem.w, newItem.h, draggedDimension(oldItem, newItem));
    newItem.w = near.w;
    newItem.h = near.h;
    if (placeholder) {
      placeholder.w = near.w;
      placeholder.h = near.h;
    }
  }, [minSizesByWidget]);

  // Persist only real user edits, matched to widgets by item id (`i`).
  const persist = useCallback(
    (layout: Layout[]) => {
      if (!onLayoutChange) return;
      // A click on the handle without movement also ends a "drag": skip no-op saves.
      const before = layoutsRef.current[breakpointRef.current] ?? [];
      const key = (l: { i: string; x: number; y: number; w: number; h: number }) => `${l.i}:${l.x},${l.y},${l.w},${l.h}`;
      const prev = new Set(before.map(key));
      if (before.length === layout.length && layout.every(l => prev.has(key(l)))) return;
      const ids = new Set(safeWidgets.map(w => w.id));
      const items: LayoutItem[] = layout
        .filter(l => ids.has(l.i))
        .map(l => ({ widgetId: l.i, x: l.x, y: l.y, w: l.w, h: l.h }));
      onLayoutChange(breakpointRef.current, items);
    },
    [onLayoutChange, safeWidgets]
  );

  // The arrangement on screen right now (after the grid compacted it), for the editor's layout actions.
  const currentLayout = useCallback((): LayoutItem[] => {
    const ids = new Set(safeWidgets.map(w => w.id));
    return (layoutsRef.current[breakpointRef.current] ?? [])
      .filter(l => ids.has(l.i))
      .map(l => ({ widgetId: l.i, x: l.x, y: l.y, w: l.w, h: l.h }));
  }, [safeWidgets]);

  if (safeWidgets.length === 0) {
    return (
      <EmptyState
        icon={<LayoutGrid className="size-10" aria-hidden />}
        title="No widgets yet"
        description="Add widgets to customize this dashboard"
        action={emptyAction}
      />
    );
  }

  return (
    <div ref={containerRef} className="-mx-1 min-w-0" data-dashboard-id={dashboardId} data-breakpoint={breakpoint}>
      {editable && width > 0 && editBar?.(breakpoint, currentLayout)}
      {editable && adjustedCount > 0 && (
        <p className="mb-2 text-xs text-muted-foreground" data-testid="adjusted-note">
          {adjustedCount === 1 ? '1 widget is' : `${adjustedCount} widgets are`} larger on this screen size so {adjustedCount === 1 ? 'it stays' : 'they stay'} readable. Drag the corner to change a size, or reset this size to start again from the base layout.
        </p>
      )}
      {width > 0 && (
      <Responsive
        width={width}
        className="layout"
        layouts={layouts}
        breakpoints={gridBreakpoints}
        cols={GRID_COLS}
        rowHeight={GRID_ROW_HEIGHT[breakpoint]}
        margin={GRID_MARGIN}
        containerPadding={[4, 4]}
        compactType="vertical"
        onLayoutChange={handleLayoutChange}
        onDragStop={layout => persist(layout)}
        onResize={handleResize}
        onResizeStop={layout => persist(layout)}
        draggableHandle=".drag-handle"
        draggableCancel=".no-drag"
        isDraggable={interactive}
        isResizable={interactive}
        resizeHandles={['se']}
      >
        {safeWidgets.map(widget => (
          <div key={widget.id} className="min-h-0 min-w-0">
            <WidgetFrame
              widgetId={widget.id}
              widgetType={widget.widget_type}
              title={widget.title_override || getWidgetDefinition(widget.widget_type)?.displayName || names[widget.widget_type] || widget.widget_type}
              serverId={widget.server_id}
              serverName={widget.server_name}
              config={widget.config}
              showServer={showServer}
              editable={interactive}
              onRemoved={onWidgetRemoved}
              onRefresh={onRefresh}
            />
          </div>
        ))}
      </Responsive>
      )}
    </div>
  );
}
