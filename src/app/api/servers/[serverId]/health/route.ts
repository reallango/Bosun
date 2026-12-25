import { internalError } from '@/lib/api/response';
import { NextRequest, NextResponse } from 'next/server';
import { requireLevel } from '@/lib/auth/middleware';
import { rqlite } from '@/lib/db/rqlite-client';
import { getConfig } from '@/lib/db/migrations';
import { COLLECTION_MODE_KEY, parseCollectionMode } from '@/lib/os/collection-mode';

/** The poller's live status for this host, for the shadow-mode counters the server page shows. */
async function pollerStatus(serverId: string) {
  const port = process.env.POLLER_HEALTH_PORT || '3003';
  let health: { hosts?: Array<{ id: string }> } | null = null;
  try {
    const res = await fetch(`http://127.0.0.1:${port}/health`, { signal: AbortSignal.timeout(2000) });
    if (res.ok) health = await res.json();
  } catch {
    health = null;
  }
  const mode = parseCollectionMode(await getConfig(COLLECTION_MODE_KEY)).mode;
  const host = (health?.hosts || []).find(h => h.id === serverId) || null;
  return { mode, host };
}

export async function GET(request: NextRequest, props: { params: Promise<{ serverId: string }> }) {
  const params = await props.params;
  try {
    const payload = await requireLevel(request, 'viewer');
    if (payload instanceof NextResponse) return payload;
    const r = await rqlite.query('SELECT is_online, last_seen FROM servers WHERE id=?', [params.serverId]);
    if (!r.values?.length) return NextResponse.json({ error: { message: 'Not found' } }, { status: 404 });
    return NextResponse.json({ data: { is_online: !!r.values[0][0], last_seen: r.values[0][1], poller: await pollerStatus(params.serverId) } });
  } catch (error) {
    console.error('Health error:', error);
    return internalError(error);
  }
}