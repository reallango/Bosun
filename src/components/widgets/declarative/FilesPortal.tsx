'use client';

import { createPortal } from 'react-dom';
import type { ReactNode } from 'react';

/** Render a fixed overlay at the document root, where a transformed dashboard card cannot offset or clip it. */
export function FilesPortal({ children }: { children: ReactNode }) {
  if (typeof document === 'undefined' || !document.body) return null;
  return createPortal(children, document.body);
}
