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

  it('reads the human message from a JSON result instead of showing the JSON', () => {
    expect(actionResultMessage({ success: true, protocol: { done: null, error: null }, stdout: '{"ok":true,"count":3,"message":"Deleted 3 items"}\n' }))
      .toBe('Deleted 3 items');
    expect(actionResultMessage({ success: false, protocol: { done: null, error: null }, stdout: '{"ok":false,"error":"The file changed since you opened it"}\n' }))
      .toBe('The file changed since you opened it');
  });

  it('keeps the DONE/ERROR protocol ahead of a JSON message', () => {
    expect(actionResultMessage({ success: true, protocol: { done: 'DONE text', error: null }, stdout: '{"message":"json text"}' })).toBe('DONE text');
    expect(actionResultMessage({ success: false, protocol: { done: null, error: 'ERROR text' }, stdout: '{"error":"json text"}' })).toBe('ERROR text');
  });

  it('shows the DONE message a files job prints after its JSON result', () => {
    expect(actionResultMessage({
      success: true,
      protocol: { done: 'Copied 1 item', error: null },
      stdout: '{"ok":true,"count":1,"message":"Copied 1 item"}\nDONE Copied 1 item\n',
    })).toBe('Copied 1 item');
  });
});
