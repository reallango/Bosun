/**
 * Shared pieces of the widget package routes: the access check, the configured repository and branch,
 * and the listing shape the management page shows.
 */
import { NextRequest, NextResponse } from 'next/server';
import type { TokenPayload } from '@/lib/auth/jwt';
import { requireUserOrFullKey, clientIp } from '@/lib/auth/middleware';
import { getConfig } from '@/lib/db/migrations';
import { isSafeRef } from '@/lib/widgets/package-source';
import { selectedRepository, type PackageRepository } from '@/lib/widgets/repositories';
import { systemPackages } from '@/lib/widgets/system-packages';
import { listInstalledPackages } from '@/lib/widgets/package-store';
import { requiredApiLevel } from '@/lib/widgets/api-level';

/**
 * Managing widget packages changes what code-defined widgets, actions and permissions the
 * host exposes, so it is Full access (admin), signed-in users only: API keys are refused.
 */
export async function requirePackageAdmin(request: NextRequest): Promise<TokenPayload | NextResponse> {
  return requireUserOrFullKey(request, 'admin');
}

export const requestIp = (request: NextRequest) => clientIp(request) ?? undefined;

export async function configuredSource(): Promise<{ repository: PackageRepository; ref: string }> {
  const repository = await selectedRepository();
  const v = await getConfig('widgets.source_ref');
  return { repository, ref: isSafeRef(v) ? v : repository.stableRef };
}

export async function configuredRef(): Promise<string> {
  return (await configuredSource()).ref;
}

export interface PackageListItem {
  id: string;
  name: string;
  version: string;
  description: string;
  author: string;
  system: boolean;
  source: 'system' | 'github' | 'upload' | 'bundled';
  sourceRef: string | null;
  /** The GitHub repository a github package came from. */
  sourceRepo: string | null;
  widgetTypes: string[];
  permissions: string[];
  /** The widget API level this package needs (system widgets need 1). */
  requiresApi: number;
  installedAt: string | null;
  /** Secrets the package declares (never their values). */
  secrets: { id: string; label: string; description: string }[];
}

/** System widgets first (built in, non-upgradable), then installed packages. */
export async function listAllInstalled(): Promise<PackageListItem[]> {
  const system: PackageListItem[] = systemPackages().map(p => ({
    id: p.id, name: p.name, version: p.version, description: p.description, author: 'Bosun', system: true, source: 'system',
    sourceRef: null, sourceRepo: null, widgetTypes: p.widgetTypes, permissions: p.permissions, requiresApi: 1, installedAt: null, secrets: [],
  }));
  const installed: PackageListItem[] = (await listInstalledPackages()).map(p => ({
    id: p.id, name: p.name, version: p.version, description: p.description, author: p.author, system: false, source: p.source,
    sourceRef: p.sourceRef, sourceRepo: p.sourceRepo ?? null, widgetTypes: p.widgetTypes, permissions: p.permissions,
    requiresApi: requiredApiLevel(p.manifest.requires), installedAt: p.installedAt, secrets: p.manifest.secrets.filter(s => !s.legacy),
  }));
  return [...system, ...installed];
}
