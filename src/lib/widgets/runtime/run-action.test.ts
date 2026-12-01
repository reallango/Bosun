import { describe, expect, it } from 'vitest';
import { actionResultMessage } from './run-action';

describe('actionResultMessage', () => {
  it('reports the DONE line of a script that succeeded', () => {
    expect(actionResultMessage({ success: true, protocol: { done: 'Start requested.', error: null } })).toBe('Start requested.');
  });

  it('reports the script\'s own ERROR line when it failed, with no DONE text in front of it', () => {
    expect(actionResultMessage({ success: false, protocol: { done: null, error: 'Configuration file does not exist' } }))
      .toBe('Configuration file does not exist');
    // A script that printed DONE and then failed must not read as a success.
    expect(actionResultMessage({ success: false, protocol: { done: 'Start requested.', error: 'The VM is locked' } }))
      .toBe('The VM is locked');
  });

  it('says nothing for a failure without an ERROR line, so the caller shows the output and the exit code', () => {
    expect(actionResultMessage({ success: false, protocol: { done: null, error: null } })).toBeNull();
    expect(actionResultMessage({ success: false, protocol: { done: 'Start requested.', error: null } })).toBeNull();
  });

  it('uses the explanation of a refusal when one was made', () => {
    expect(actionResultMessage({ success: false, protocol: { done: null, error: 'permission denied' } }, 'This needs sudo'))
      .toBe('This needs sudo');
  });
});
