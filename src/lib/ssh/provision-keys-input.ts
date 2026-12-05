/** Validation for cleanup after provisioning: everything but `service_account` is required, and that one has a default. */
import { DEFAULT_SERVICE_ACCOUNT, SERVICE_ACCOUNT_RE } from './service-account';
import { findAdapter } from '@/lib/os/registry';
import { platformOrDefault, unknownPlatformMessage, type PlatformId } from '@/lib/os/platforms';

export interface ProvisionKeysInput {
  hostname: string;
  port: number;
  adminUser: string;
  adminPassword: string;
  platform: PlatformId;
  serviceAccount: string;
  keepKeyId: string;
  fingerprints: string[];
}

export type ProvisionKeysParse =
  | { ok: true; value: ProvisionKeysInput }
  | { ok: false; message: string };

export function parseProvisionKeysInput(body: Record<string, unknown>): ProvisionKeysParse {
  const hostname = typeof body.hostname === 'string' ? body.hostname.trim() : '';
  const port = Number(body.port) || 22;
  const adminUser = typeof body.admin_username === 'string' ? body.admin_username : '';
  const adminPassword = typeof body.admin_password === 'string' ? body.admin_password : '';
  const platform = platformOrDefault(body.platform);
  const named = typeof body.service_account === 'string' ? body.service_account.trim() : '';
  const account = named || DEFAULT_SERVICE_ACCOUNT;
  const keepKeyId = typeof body.keep_key_id === 'string' ? body.keep_key_id : '';
  const fingerprints = Array.isArray(body.fingerprints) ? body.fingerprints : null;

  if (!findAdapter(platform)) return { ok: false, message: unknownPlatformMessage(platform) };
  if (!hostname || !adminUser || !adminPassword) return { ok: false, message: 'hostname, admin_username and admin_password required' };
  if (!SERVICE_ACCOUNT_RE.test(account)) return { ok: false, message: 'service_account is not valid' };
  if (!keepKeyId) {
    return { ok: false, message: 'keep_key_id required: the id of the Bosun SSH key to keep on the host (the key the last server_provision installed; ssh_keys_list shows the ids). Every other Bosun key whose fingerprint is listed is removed.' };
  }
  if (!fingerprints || fingerprints.length > 50 || fingerprints.some(f => typeof f !== 'string' || !/^SHA256:[A-Za-z0-9+/]{43}$/.test(f))) {
    return { ok: false, message: 'fingerprints must be a list of up to 50 SHA256 fingerprints' };
  }
  return {
    ok: true,
    value: { hostname, port, adminUser, adminPassword, platform, serviceAccount: account, keepKeyId, fingerprints: fingerprints as string[] },
  };
}
