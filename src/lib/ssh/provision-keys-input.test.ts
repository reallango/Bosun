/** Cleanup after provisioning: `service_account` is optional and must default, not fail validation. */
import { describe, expect, it } from 'vitest';
import { parseProvisionKeysInput } from './provision-keys-input';
import { DEFAULT_SERVICE_ACCOUNT } from './service-account';

const base = {
  hostname: 'ai-nuc.lan',
  admin_username: 'root',
  admin_password: 'secret',
  keep_key_id: 'key-1',
  fingerprints: [`SHA256:${'a'.repeat(43)}`],
};

describe('parseProvisionKeysInput', () => {
  it('defaults an omitted service_account instead of rejecting the body', () => {
    const parsed = parseProvisionKeysInput(base);
    expect(parsed.ok).toBe(true);
    if (parsed.ok) {
      expect(parsed.value.serviceAccount).toBe(DEFAULT_SERVICE_ACCOUNT);
      expect(parsed.value).toMatchObject({ hostname: 'ai-nuc.lan', port: 22, platform: 'linux', keepKeyId: 'key-1' });
    }
  });

  it('treats a blank service_account as omitted', () => {
    const parsed = parseProvisionKeysInput({ ...base, service_account: '   ' });
    expect(parsed.ok).toBe(true);
    if (parsed.ok) expect(parsed.value.serviceAccount).toBe(DEFAULT_SERVICE_ACCOUNT);
  });

  it('keeps a valid named service account', () => {
    const parsed = parseProvisionKeysInput({ ...base, service_account: 'bosun-priv' });
    expect(parsed.ok).toBe(true);
    if (parsed.ok) expect(parsed.value.serviceAccount).toBe('bosun-priv');
  });

  it('still rejects an invalid service account', () => {
    const parsed = parseProvisionKeysInput({ ...base, service_account: 'bad name!' });
    expect(parsed).toEqual({ ok: false, message: 'service_account is not valid' });
  });

  it('requires the fields cleanup cannot work without', () => {
    expect(parseProvisionKeysInput({ ...base, hostname: '' })).toMatchObject({ ok: false });
    expect(parseProvisionKeysInput({ ...base, keep_key_id: '' })).toEqual({ ok: false, message: expect.stringContaining('keep_key_id required: the id of the Bosun SSH key to keep') });
    expect(parseProvisionKeysInput({ ...base, fingerprints: undefined })).toMatchObject({ ok: false });
  });
});
