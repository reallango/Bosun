'use client';

import { MoreVertical } from 'lucide-react';
import { FilesContextMenu } from './FilesContextMenu';

export function FilesToolbarMenu({ x, y, onClose, onFolderSize }: {
  x: number; y: number; onClose: () => void; onFolderSize: () => void;
}) {
  return (
    <FilesContextMenu
      x={x} y={y} onClose={onClose}
      entries={[{ label: 'Folder size', icon: <MoreVertical className="size-3.5" aria-hidden />, run: onFolderSize }]}
    />
  );
}
