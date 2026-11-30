import type { NextRequest } from 'next/server';
import { GET as listServerGates } from '@/app/api/servers/[serverId]/gates/route';

export const dynamic = 'force-dynamic';

/** Compatibility alias for the gate list of one server (see /api/gates). */
export async function GET(request: NextRequest, props: { params: Promise<{ serverId: string }> }) {
  return listServerGates(request, props);
}
