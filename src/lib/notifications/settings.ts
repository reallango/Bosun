/**
 * Reading and shaping the ntfy settings for the API. The encrypted token/password never leave this module: a
 * snapshot reports only whether one is saved, and the dispatcher decrypts it only to build one request.
 */
import { rqlite, rowsToObjects } from '@/lib/db/rqlite-client';
import { parseNtfySettings, DEFAULT_EVENTS } from './ntfy';

export interface NtfyAdmin {
  id: string;
  username: string;
  totp_enabled: boolean;
}

export interface NtfySnapshot {
  enabled: boolean;
  server_url: string;
  topic: string;
  auth_type: 'token' | 'user';
  username: string;
  has_token: boolean;
  has_password: boolean;
  public_url: string;
  decide_as_user_id: string;
  require_totp: boolean;
  events: Record<string, boolean | string>;
  /** True when "ask for my two-factor code" is on but the approving admin has no TOTP: a warning, never a block. */
  decide_as_totp_missing: boolean;
  admins: NtfyAdmin[];
}

/** Every `notifications.ntfy.*` row as `key -> value` (used by the dispatcher and the routes). */
export async function readNtfyValues(): Promise<Record<string, string>> {
  const rows = rowsToObjects(await rqlite.query("SELECT key, value FROM app_config WHERE key LIKE 'notifications.ntfy.%'"));
  return Object.fromEntries(rows.map(r => [String(r.key), r.value === null || r.value === undefined ? '' : String(r.value)]));
}

export async function listAdmins(): Promise<NtfyAdmin[]> {
  return rowsToObjects(await rqlite.query(
    "SELECT id, username, totp_enabled FROM users WHERE role = 'admin' AND disabled = 0 ORDER BY username",
  )).map(r => ({ id: String(r.id), username: String(r.username), totp_enabled: Number(r.totp_enabled) === 1 }));
}

export async function ntfySnapshot(): Promise<NtfySnapshot> {
  const values = await readNtfyValues();
  const s = parseNtfySettings(values);
  const admins = await listAdmins();
  const decideAs = admins.find(a => a.id === s.decideAsUserId) ?? null;
  return {
    enabled: s.enabled,
    server_url: s.serverUrl,
    topic: s.topic,
    auth_type: s.authType as 'token' | 'user',
    username: s.username,
    has_token: !!s.tokenEnc,
    has_password: !!s.passwordEnc,
    public_url: s.publicUrl,
    decide_as_user_id: s.decideAsUserId,
    require_totp: s.requireTotp,
    events: { ...DEFAULT_EVENTS, ...s.events } as Record<string, boolean | string>,
    decide_as_totp_missing: s.requireTotp && !!decideAs && !decideAs.totp_enabled,
    admins,
  };
}
