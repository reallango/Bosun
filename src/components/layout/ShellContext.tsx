'use client';

import { createContext, useCallback, useContext, useEffect, useMemo, useState, ReactNode } from 'react';

const STORAGE_KEY = 'bosun-sidebar-collapsed';
/** Below this window width the rail starts collapsed (unless the person chose), so dashboards keep the room for a larger screen size. */
export const AUTO_COLLAPSE_BELOW_PX = 1300;

interface ShellContextValue {
  /** Desktop rail collapsed (icons only). */
  collapsed: boolean;
  toggleCollapsed: () => void;
  /** Mobile off-canvas drawer open. */
  mobileOpen: boolean;
  setMobileOpen: (open: boolean) => void;
}

const ShellContext = createContext<ShellContextValue>({
  collapsed: false,
  toggleCollapsed: () => {},
  mobileOpen: false,
  setMobileOpen: () => {},
});

export function ShellProvider({ children }: { children: ReactNode }) {
  // null: nobody chose, so the rail follows the window width.
  const [chosen, setChosen] = useState<boolean | null>(null);
  const [narrow, setNarrow] = useState(false);
  const [mobileOpen, setMobileOpen] = useState(false);
  const collapsed = chosen ?? narrow;

  // Restore the rail state after mount (localStorage may be unavailable).
  useEffect(() => {
    try {
      const stored = window.localStorage.getItem(STORAGE_KEY);
      if (stored === '1') setChosen(true);
      else if (stored === '0') setChosen(false);
    } catch {
      /* storage blocked: keep default */
    }
  }, []);

  useEffect(() => {
    if (typeof window === 'undefined' || typeof window.matchMedia !== 'function') return;
    const query = window.matchMedia(`(max-width: ${AUTO_COLLAPSE_BELOW_PX - 1}px)`);
    const update = () => setNarrow(query.matches);
    update();
    query.addEventListener('change', update);
    return () => query.removeEventListener('change', update);
  }, []);

  const toggleCollapsed = useCallback(() => {
    const next = !collapsed;
    setChosen(next);
    try {
      window.localStorage.setItem(STORAGE_KEY, next ? '1' : '0');
    } catch {
      /* ignore */
    }
  }, [collapsed]);

  const value = useMemo(
    () => ({ collapsed, toggleCollapsed, mobileOpen, setMobileOpen }),
    [collapsed, toggleCollapsed, mobileOpen]
  );

  return <ShellContext.Provider value={value}>{children}</ShellContext.Provider>;
}

export function useShell() {
  return useContext(ShellContext);
}
