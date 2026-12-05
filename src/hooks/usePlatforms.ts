'use client';

import { useEffect, useState } from 'react';
import { fetchWithAuth } from '@/lib/api/fetchWithAuth';

/** One installed OS package, as `GET /api/os-packages` returns it. */
export interface PlatformOption {
  id: string;
  name: string;
  label: string;
  icon: string;
  family: string;
  version: string;
  adminUser: string;
  adminHint: string;
  adminKeyNote: string;
  provisionNote: string;
  transportNote: string;
}

/** The installed OS packages, for a platform picker. Empty while loading. */
export function usePlatforms(): PlatformOption[] {
  const [platforms, setPlatforms] = useState<PlatformOption[]>([]);

  useEffect(() => {
    let cancelled = false;
    fetchWithAuth('/api/os-packages')
      .then(r => r.json())
      .then(j => { if (!cancelled && Array.isArray(j.data)) setPlatforms(j.data); })
      .catch(() => undefined);
    return () => { cancelled = true; };
  }, []);

  return platforms;
}

/** A readable label for an id, even before the list loads or when no package with that id is installed. */
export function platformLabel(platforms: PlatformOption[], id: string): string {
  return platforms.find(p => p.id === id)?.label ?? (id ? id.charAt(0).toUpperCase() + id.slice(1) : '');
}
