import type { NextRequest } from 'next/server';
import { GET as listGates } from '@/app/api/gates/route';

export const dynamic = 'force-dynamic';

/** Compatibility alias for the generic gate list (the API is /api/gates; container gates were the first kind). */
export async function GET(request: NextRequest) {
  return listGates(request);
}
