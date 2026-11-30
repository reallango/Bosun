'use client';

import { useEffect } from 'react';
import { installBrowserErrorCollector } from '@/lib/diagnostics/browser-errors';

/** Installs the bug report's browser error collector once, for every page. Renders nothing. */
export function BrowserErrorCollector() {
  useEffect(() => { installBrowserErrorCollector(); }, []);
  return null;
}
