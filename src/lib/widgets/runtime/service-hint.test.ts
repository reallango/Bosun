import { describe, expect, it } from 'vitest';
import { SERVICE_ACCOUNT_HINT, filesServiceAvailable, serviceAccountHint, withServiceAccountHint } from './service-hint';

describe('the service-account hint', () => {
  it('is shown for a rights refusal on the shell account when a service variant is available', () => {
    expect(serviceAccountHint('shell', true, 'permission denied while changing the permissions')).toBe(SERVICE_ACCOUNT_HINT);
    expect(serviceAccountHint(undefined, true, "Access to the path 'C:\\x' is denied.")).toBe(SERVICE_ACCOUNT_HINT);
    expect(serviceAccountHint('shell', true, 'cannot write the file: permission denied')).toBe(SERVICE_ACCOUNT_HINT);
    expect(withServiceAccountHint('permission denied', 'shell', true)).toBe(`permission denied ${SERVICE_ACCOUNT_HINT}`);
  });

  it('is not shown on the service account', () => {
    expect(serviceAccountHint('service', true, 'permission denied')).toBeNull();
    expect(withServiceAccountHint('permission denied', 'service', true)).toBe('permission denied');
  });

  it('is not shown when the service account is not available', () => {
    expect(serviceAccountHint('shell', false, 'permission denied')).toBeNull();
  });

  it('is not shown for policy refusals', () => {
    for (const message of [
      'refusing to change the allowed folder itself',
      'that path is outside the allowed folder',
      'refusing to follow a link or junction',
      'refusing to change permissions through a mount point',
      'the lock-out guard refuses losing SYSTEM or Administrators access',
      'permissions changed since you opened them; reload the permissions and try again',
      'cannot remove SYSTEM or Administrators access',
    ]) {
      expect(serviceAccountHint('shell', true, message), message).toBeNull();
    }
  });

  it('is not shown for other errors', () => {
    expect(serviceAccountHint('shell', true, 'the item does not exist')).toBeNull();
    expect(serviceAccountHint('shell', true, 'the action failed')).toBeNull();
  });
});

describe('filesServiceAvailable', () => {
  const blocks = [{ type: 'files', elevated: { write: 'write_service' } }];
  const actions = [{ id: 'write_service', permission: 'files.elevated' }];

  it('is true when a mapped service variant is allowed', () => {
    expect(filesServiceAvailable(blocks, actions, p => p === 'files.elevated', 'server')).toBe(true);
  });

  it('is false without the permission, the mapping or the service action', () => {
    expect(filesServiceAvailable(blocks, actions, () => false, 'server')).toBe(false);
    expect(filesServiceAvailable([{ type: 'files' }], actions, () => true, 'server')).toBe(false);
    expect(filesServiceAvailable(blocks, [], () => true, 'server')).toBe(false);
  });
});
