'use client';

import { createContext, useContext, useEffect, useRef, useState } from 'react';
import { heightClassFor, sizeClassFor, type WidgetSize } from '@/lib/widgets/runtime/size';

/** How much room the widget inside a frame has (its content box), shared with every widget the same way. */
export interface WidgetSizeInfo {
  width: number;
  height: number;
  size: WidgetSize;
  /** The class of the height (see size.ts), for `hideBelowHeight`. */
  heightSize: WidgetSize;
}

/** Outside a frame (dialogs, full pages) a widget has the room of the largest class. */
export const WIDGET_SIZE_DEFAULT: WidgetSizeInfo = { width: 0, height: 0, size: 'lg', heightSize: 'lg' };

export const WidgetSizeContext = createContext<WidgetSizeInfo>(WIDGET_SIZE_DEFAULT);

/** The size class (and pixels) of the widget this component is rendered in. */
export function useWidgetSize(): WidgetSizeInfo {
  return useContext(WidgetSizeContext);
}

/** Exact content-box pixels of one element; use when a block must fit its own box rather than the widget body. */
export function useElementSize<T extends HTMLElement>() {
  const ref = useRef<T>(null);
  const [size, setSize] = useState({ width: 0, height: 0 });
  useEffect(() => {
    const el = ref.current;
    if (!el) return;
    const measure = (width: number, height: number) => {
      const next = { width: Math.round(width), height: Math.round(height) };
      setSize(prev => (prev.width === next.width && prev.height === next.height ? prev : next));
    };
    const read = () => {
      const box = el.getBoundingClientRect();
      measure(box.width, box.height);
    };
    read();
    if (typeof ResizeObserver === 'undefined') {
      window.addEventListener('resize', read);
      return () => window.removeEventListener('resize', read);
    }
    const ro = new ResizeObserver(entries => {
      const box = entries[0]?.contentRect;
      if (box) measure(box.width, box.height);
    });
    ro.observe(el);
    return () => ro.disconnect();
  }, []);
  return { ref, ...size };
}

/** Measures an element with a ResizeObserver; the state only changes when the size class or the (rounded) pixels change. */
export function useMeasuredSize<T extends HTMLElement>() {
  const ref = useRef<T>(null);
  const [info, setInfo] = useState<WidgetSizeInfo>(WIDGET_SIZE_DEFAULT);
  useEffect(() => {
    const el = ref.current;
    if (!el || typeof ResizeObserver === 'undefined') return;
    const ro = new ResizeObserver(entries => {
      const box = entries[0]?.contentRect;
      if (!box) return;
      // Pixels in steps of 8 so a drag-resize does not re-render the widget on every pixel; the class uses the exact width.
      const size = sizeClassFor(box.width);
      const heightSize = heightClassFor(box.height);
      const width = Math.round(box.width / 8) * 8;
      const height = Math.round(box.height / 8) * 8;
      setInfo(prev => (prev.width === width && prev.height === height && prev.size === size && prev.heightSize === heightSize ? prev : { width, height, size, heightSize }));
    });
    ro.observe(el);
    return () => ro.disconnect();
  }, []);
  return { ref, info };
}
