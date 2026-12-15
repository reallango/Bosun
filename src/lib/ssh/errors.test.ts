import { describe, expect, it } from 'vitest';
import { sshFailureMessage } from './errors';

const target = { host: '10.0.0.5', port: 22 };

const sshError = (message: string, extra: Record<string, unknown> = {}) => Object.assign(new Error(message), extra);

describe('sshFailureMessage', () => {
  it('explains a handshake timeout with the address to check', () => {
    const err = sshError('Timed out while waiting for handshake', { level: 'client-timeout' });
    expect(sshFailureMessage(err, target)).toBe('Timed out waiting for 10.0.0.5:22 to answer SSH (is the host up and reachable on that port?)');
  });

  it('explains an unreachable host', () => {
    const err = sshError('connect EHOSTUNREACH 10.0.0.5:22', { code: 'EHOSTUNREACH' });
    expect(sshFailureMessage(err, target)).toBe('Host unreachable (10.0.0.5:22)');
  });

  it('explains a refused connection', () => {
    const err = sshError('connect ECONNREFUSED 10.0.0.5:22', { code: 'ECONNREFUSED' });
    expect(sshFailureMessage(err, target)).toBe('Connection refused by 10.0.0.5:22');
  });

  it('explains a rejected login', () => {
    const err = sshError('All configured authentication methods failed', { level: 'client-authentication' });
    expect(sshFailureMessage(err, target)).toBe('SSH login was rejected (key not accepted)');
  });

  it('explains a changed host key without repeating the fingerprints', () => {
    const err = sshError('Host key for 10.0.0.5 changed (expected SHA256:aaa, got SHA256:bbb). Clear the stored fingerprint in server settings if this is expected.', { code: 'HOST_KEY_MISMATCH' });
    const message = sshFailureMessage(err, target);
    expect(message).toMatch(/^The host key for 10\.0\.0\.5 changed/);
    expect(message).not.toMatch(/SHA256:/);
  });

  it('explains a socket error that lost its own code when the channel could not open', () => {
    const err = sshError('connect ECONNREFUSED 10.0.0.5:22', { code: 'SSH_CHANNEL_OPEN_FAILED' });
    expect(sshFailureMessage(err, target)).toBe('Connection refused by 10.0.0.5:22');
  });

  it('falls back to a plain SSH failure for an unrecognised SSH error', () => {
    expect(sshFailureMessage(sshError('weird transport failure', { code: 'SSH_CHANNEL_OPEN_FAILED' }), target))
      .toBe('The SSH connection to 10.0.0.5:22 failed');
  });

  it('says the host never answered the command', () => {
    const err = sshError('the host accepted the command but never started it', { code: 'SSH_EXEC_NO_REPLY' });
    expect(sshFailureMessage(err, target)).toMatch(/did not answer the command/);
  });

  it('defaults the port to 22', () => {
    const err = sshError('connect ECONNREFUSED', { code: 'ECONNREFUSED' });
    expect(sshFailureMessage(err, { host: 'nas.lan' })).toBe('Connection refused by nas.lan:22');
  });

  it('returns null for errors that did not come from SSH', () => {
    expect(sshFailureMessage(new Error('database is down'), target)).toBeNull();
    expect(sshFailureMessage(Object.assign(new Error('no leader'), { code: 'NO_QUORUM' }), target)).toBeNull();
    expect(sshFailureMessage('not even an error', target)).toBeNull();
  });
});
