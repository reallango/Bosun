/**
 * API keys whose creator was deleted before user deletion revoked keys. Only POST /api/api-keys creates keys and it
 * always records the creator, rqlite does not enforce foreign keys, and only user deletion ever cleared the column,
 * so `created_by IS NULL` means the creator was deleted. Such keys are refused at sign-in and revoked here at startup
 * and after a restore.
 *
 * Keys with a non-null `created_by` are never touched here, even when that user row is missing: a JSON restore
 * rewrites tables one at a time, so the users table can be briefly empty. Those keys are already refused at sign-in.
 */
import { logAudit, AuditActions } from '@/lib/audit/logger';
import { rqlite, rowsToObjects } from '@/lib/db/rqlite-client';
import { notify } from '@/lib/notifications/store';
import { invalidateApiKeyCache } from './api-key-auth';
import { apiKeyState } from './api-keys';

export const ORPHAN_API_KEYS_SQL =
  'SELECT id, name, key_prefix, revoked_at, expires_at FROM api_keys WHERE created_by IS NULL AND revoked_at IS NULL';
export const REVOKE_ORPHAN_API_KEY_SQL =
  'UPDATE api_keys SET revoked_at = ? WHERE id = ? AND created_by IS NULL AND revoked_at IS NULL';

interface OrphanApiKey {
  id: string;
  name: string;
  key_prefix: string;
  revoked_at: string | null;
  expires_at: string | null;
}

/** Revoke active API keys with no creator; return how many this sweep revoked. */
export async function revokeApiKeysWithoutCreator(): Promise<number> {
  const rows = rowsToObjects(await rqlite.query(ORPHAN_API_KEYS_SQL)) as unknown as OrphanApiKey[];
  const now = new Date().toISOString();
  let revoked = 0;

  for (const row of rows) {
    if (apiKeyState(row) !== 'active') continue;
    let changed = 0;
    try {
      const result = await rqlite.execute(REVOKE_ORPHAN_API_KEY_SQL, [now, row.id]);
      changed = Number(result.rows_affected ?? 0);
    } catch (err) {
      console.warn(`[api-keys] could not revoke "${row.name}" without a creator:`, err);
      continue;
    }
    // Another node may have revoked it between our select and update.
    if (changed !== 1) continue;
    revoked += 1;
    // A failed audit write must not stop the remaining keys from being revoked.
    try {
      await logAudit({
        action: AuditActions.API_KEY_REVOKE, category: 'api_key', status: 'success',
        details: `${row.name} (prefix ${row.key_prefix}); creator deleted`,
      });
    } catch (err) {
      console.warn(`[api-keys] could not audit revoking "${row.name}":`, err);
    }
  }

  if (revoked > 0) {
    invalidateApiKeyCache();
    try {
      await notify({
        kind: 'api_key_orphan',
        severity: 'warning',
        audience: 'admin',
        title: `${revoked} API key${revoked === 1 ? '' : 's'} revoked`,
        message: revoked === 1
          ? '1 API key was revoked because the account that created it was deleted. Anything still using it stops working; create a new key if you still need one.'
          : `${revoked} API keys were revoked because the account that created them was deleted. Anything still using them stops working; create a new key if you still need one.`,
        link: '/settings/api-access',
      });
    } catch (err) {
      console.warn('[api-keys] could not notify about revoking keys without a creator:', err);
    }
  }

  return revoked;
}
