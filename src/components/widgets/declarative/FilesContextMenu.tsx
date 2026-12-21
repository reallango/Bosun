'use client';

import { useEffect, useLayoutEffect, useRef, useState, type ReactNode } from 'react';
import { placeMenu } from '@/lib/widgets/runtime/files';
import { FilesPortal } from './FilesPortal';

export interface FilesMenuEntry { label: string; icon: ReactNode; run: () => void; disabled?: boolean; note?: string }

/** A fixed-position menu that measures itself and stays inside the viewport. */
export function FilesContextMenu({ x, y, entries, onClose }: {
  x: number; y: number; entries: FilesMenuEntry[]; onClose: () => void;
}) {
  const ref = useRef<HTMLDivElement | null>(null);
  const openedAt = useRef(Date.now());
  const [pos, setPos] = useState({ left: x, top: y });
  const signature = entries.map(entry => `${entry.label}\u0000${entry.note ?? ''}`).join('\u0001');

  useLayoutEffect(() => { setPos({ left: x, top: y }); }, [x, y, signature]);
  useLayoutEffect(() => {
    const el = ref.current;
    if (!el) return;
    const rect = el.getBoundingClientRect();
    const next = placeMenu(x, y, rect.width, rect.height, window.innerWidth, window.innerHeight);
    setPos(current => current.left === next.left && current.top === next.top ? current : next);
  }, [x, y, signature]);

  useEffect(() => {
    const inside = (event: Event) => ref.current?.contains(event.target as Node);
    const onPointer = (event: MouseEvent) => { if (!inside(event)) onClose(); };
    // Opening a menu on a dashboard card can scroll the card under the pointer. That scroll is not the user moving away.
    const onScroll = (event: Event) => { if (Date.now() - openedAt.current > 250 && !inside(event)) onClose(); };
    const onResize = () => onClose();
    const onKey = (event: KeyboardEvent) => {
      if (event.key !== 'Escape') return;
      event.preventDefault();
      onClose();
    };
    document.addEventListener('mousedown', onPointer, true);
    document.addEventListener('scroll', onScroll, true);
    window.addEventListener('resize', onResize);
    document.addEventListener('keydown', onKey);
    return () => {
      document.removeEventListener('mousedown', onPointer, true);
      document.removeEventListener('scroll', onScroll, true);
      window.removeEventListener('resize', onResize);
      document.removeEventListener('keydown', onKey);
    };
  }, [onClose]);

  const menu = (
    <div
      ref={ref}
      role="menu"
      className="fixed z-50 min-w-[10rem] overflow-y-auto rounded-md border border-border bg-card p-1 text-xs shadow-lg"
      style={{ left: pos.left, top: pos.top, maxHeight: 'calc(100dvh - 16px)' }}
      onClick={event => event.stopPropagation()}
    >
      {entries.map((entry, index) => (
        <button
          key={index}
          type="button"
          role="menuitem"
          disabled={entry.disabled}
          aria-disabled={entry.disabled || undefined}
          title={entry.note}
          className={`flex w-full items-center gap-2 rounded px-2 py-1 text-left ${entry.disabled ? 'cursor-not-allowed opacity-50' : 'hover:bg-muted'}`}
          onClick={() => { if (entry.disabled) return; entry.run(); onClose(); }}
        >
          {entry.icon}{entry.label}
          {entry.note && <span className="ml-auto pl-3 text-[10px] font-normal text-muted-foreground">{entry.note}</span>}
        </button>
      ))}
    </div>
  );
  return <FilesPortal>{menu}</FilesPortal>;
}
