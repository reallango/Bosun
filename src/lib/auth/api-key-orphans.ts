/**
 * API keys whose creator was deleted before user deletion revoked keys. Only POST /api/api-keys creates keys and it
 * always records the creator, so `created_by IS NULL` means the creator was deleted. Such keys keep their own level,
 * so startup raises one deduplicated in-app notice (the count only) for admins to review.
 */
import { rqlite, rowsToObjects } from '@/lib/db/rqlite-client';
import { notify } from '@/lib/notifications/store';
import { apiKeyState } from './api-keys';

const NOTICE_DEDUPE_KEY = 'api-key-orphans:startup';

/** Raise the admin notice when active keys without a creator exist; return how many there are. */
export async function warnAboutApiKeysWithoutCreator(): Promise<number> {
  const rows = rowsToObjects(await rqlite.query(
    'SELECT id, revoked_at, expires_at FROM api_keys WHERE created_by IS NULL',
  ));
  const count = rows.filter(row => apiKeyState(row) === 'active').length;
  if (count === 0) return 0;
  const plural = count === 1 ? '' : 's';
  await notify({
    kind: 'api_key_orphan',
    severity: 'warning',
    audience: 'admin',
    title: `${count} API key${plural} ${count === 1 ? 'has' : 'have'} no creator`,
    message: `The account that created ${count === 1 ? 'it was' : 'them was'} deleted, so ${count === 1
      ? 'it keeps its own access level, with nobody\'s level limiting it'
      : 'they keep their own access levels, with nobody\'s level limiting them'}. Review the keys in Settings → API Access and revoke any you do not recognise.`,
    link: '/settings/api-access',
    dedupeKey: NOTICE_DEDUPE_KEY,
  });
  return count;
}
