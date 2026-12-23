import { describe, expect, it } from 'vitest';
import { parseDeleteSourceRequest, parseTransferRequest, TransferApiError } from './api';

const failure = (body: unknown, code?: string): string => {
  try {
    parseDeleteSourceRequest(body);
  } catch (err) {
    expect(err).toBeInstanceOf(TransferApiError);
    if (code) expect((err as TransferApiError).code).toBe(code);
    return (err as Error).message;
  }
  throw new Error('the request was accepted; it had to be refused');
};

describe('parseDeleteSourceRequest', () => {
  it('defaults the account to the widget account, so today\'s request is unchanged', () => {
    expect(parseDeleteSourceRequest({ confirm: true, scope: 'verified' })).toEqual({ confirm: true, scope: 'verified', account: 'widget' });
    expect(parseDeleteSourceRequest({ confirm: true, scope: 'verified', account: 'widget' }).account).toBe('widget');
  });

  it('accepts the admin account for the verified scope only', () => {
    expect(parseDeleteSourceRequest({ confirm: true, scope: 'verified', account: 'service' }))
      .toEqual({ confirm: true, scope: 'verified', account: 'service' });
  });

  it('refuses the removed all scope for every account', () => {
    const message = failure({ confirm: true, scope: 'all', acknowledge: 'unverified', account: 'service' }, 'SCOPE_ALL_REFUSED');
    expect(message).toContain('never deleted');
    // The widget account is refused too: unverified source items are never deleted.
    expect(failure({ confirm: true, scope: 'all', acknowledge: 'unverified' }, 'SCOPE_ALL_REFUSED')).toContain('never deleted');
  });

  it('validates the account enum and still needs confirm', () => {
    expect(failure({ confirm: true, scope: 'verified', account: 'root' })).toContain('account must be');
    expect(failure({ confirm: true, scope: 'verified', account: 1 })).toContain('account must be');
    expect(failure({ scope: 'verified', account: 'service' })).toContain('Confirmation required');
  });
});

describe('parseTransferRequest', () => {
  it('never carries an account: the copy phase always uses the widget account', () => {
    const parsed = parseTransferRequest({
      from: { serverId: 's1', path: '/data' }, to: { serverId: 's2', dir: '/dest' },
      mode: 'move', conflict: 'skip', account: 'service',
    });
    expect(parsed).not.toHaveProperty('account');
    expect(parsed).toMatchObject({ mode: 'move', conflict: 'skip' });
  });
});
