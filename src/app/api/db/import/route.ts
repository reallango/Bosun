/**
 * Restore a database backup uploaded as multipart/form-data (`file`, `replace`).
 * Admin-only. `replace=true` clears each table first and is required for the
 * sqlite/sql formats, which replace the whole database.
 */
import { NextRequest, NextResponse } from 'next/server';
import { requireUserOrFullKey } from '@/lib/auth/middleware';
import { importDatabase } from '@/lib/db/backup';
import { logAudit } from '@/lib/audit/logger';
import { ok, fail } from '@/lib/api/response';

export async function POST(request: NextRequest) {
  // A signed-in admin only, never an API key: a backup holds password hashes and secrets, and a
  // restore can rewrite users and keys.
  const auth = await requireUserOrFullKey(request, 'admin');
  if (auth instanceof NextResponse) return auth;

  try {
    const formData = await request.formData().catch(() => null);
    const file = formData?.get('file');
    if (!(file instanceof File)) {
      return fail('Missing backup file', 400, 'NO_FILE');
    }
    const replace = formData?.get('replace') === 'true';

    const data = new Uint8Array(await file.arrayBuffer());
    const result = await importDatabase(data, { replace });

    // A restore can bring back keys whose creator was deleted before keys were revoked. Never let this turn a
    // successful restore into an error.
    try {
      const { revokeApiKeysWithoutCreator } = await import('@/lib/auth/api-key-orphans');
      const revoked = await revokeApiKeysWithoutCreator();
      if (revoked > 0) console.info(`[import] revoked ${revoked} API key(s) whose creator was deleted`);
    } catch (error) {
      console.error('API key revoke after import failed:', error);
    }

    await logAudit({
      userId: auth.userId,
      action: 'database.import',
      status: 'success',
      details: `${result.format} import (replace=${replace})`,
    });

    return ok(result);
  } catch (error) {
    console.error('Import error:', error);
    return fail(String(error), 400, 'IMPORT_FAILED');
  }
}
