import type { NextRequest } from 'next/server';
import { POST as checkGate } from '@/app/api/servers/[serverId]/gates/[kind]/[name]/check/route';

/** Compatibility alias for checking one container gate now. */
type Params = { params: Promise<{ serverId: string; container: string }> };

export async function POST(request: NextRequest, props: Params) {
  const { serverId, container } = await props.params;
  return checkGate(request, { params: Promise.resolve({ serverId, kind: 'container', name: container }) });
}
