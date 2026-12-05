import { NextResponse } from 'next/server';
import { ensureDatabase } from '@/lib/db/initialize';
import { rqlite } from '@/lib/db/rqlite-client';
import { bosunVersion } from '@/lib/update/version';
import { WIDGET_API_LEVEL } from '@/lib/widgets/api-level';
import { OS_API_LEVEL } from '@/lib/os/api-level';

/**
 * Liveness/readiness probe used by the container healthcheck. A node cut off
 * from the cluster majority is still "up" (it serves read-only data), so it
 * answers 200 with status "degraded" rather than failing the healthcheck.
 */
// Never cache: this reports live cluster state.
export const dynamic = 'force-dynamic';

export async function GET() {
  try {
    await ensureDatabase();
    const leader = await rqlite.isReady();
    return NextResponse.json({ status: leader ? 'ok' : 'degraded', leader, timestamp: new Date().toISOString(), version: bosunVersion(), widget_api_level: WIDGET_API_LEVEL, os_api_level: OS_API_LEVEL });
  } catch (error) {
    return NextResponse.json({ status: 'error', error: (error as Error).message }, { status: 503 });
  }
}
