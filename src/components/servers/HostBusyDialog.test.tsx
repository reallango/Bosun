import { describe, expect, it } from 'vitest';
import { hostBusyView } from './HostBusyDialog';
import { mayOverrideBusy, isBusyRefusal } from '@/lib/api/power';

const view = (over: Partial<Parameters<typeof hostBusyView>[0]> = {}) =>
  hostBusyView({ serverName: 'tower', reason: 'The parity check is 62% done.', canOverride: false, what: 'restarting tower', ...over });

describe('the busy dialog', () => {
  it('shows the reason the API gave, in plain words', () => {
    const v = view();
    expect(v.title).toBe('The server is busy');
    expect(v.reason).toBe('The parity check is 62% done.');
    expect(v.description).toBe('A widget on tower reports work in progress, so Bosun did nothing before restarting tower.');
    expect(v.footer).toMatch(/^Nothing was run on the server\./);
  });

  it('says a guard could not tell instead of calling the host busy', () => {
    const v = view({ unknown: true, reason: 'Parity check could not tell whether the host is busy: the check timed out' });
    expect(v.title).toBe('Bosun cannot tell whether the server is busy');
    expect(v.description).toMatch(/could not answer/);
    expect(v.reason).toMatch(/timed out$/);
  });

  it('hides "Do it anyway" from someone who may not override', () => {
    expect(view().showOverride).toBe(false);
    expect(view().footer).not.toMatch(/override/i);
  });

  it('offers "Do it anyway" to someone who may, as a separate step', () => {
    const v = view({ canOverride: true });
    expect(v.showOverride).toBe(true);
    expect(v.footer).toMatch(/you can override it below/);
  });

  it('never leaves the reason blank', () => {
    expect(view({ reason: null }).reason).toBe('No reason was given.');
  });

  it('words the override note so it reads for a restart, a shut down and a widget action', () => {
    for (const what of ['restarting tower', 'shutting tower down', 'running Install updates']) {
      const v = view({ canOverride: true, what });
      expect(v.description).toContain(what);
      expect(v.overrideNote).not.toMatch(/still needs its permission/);
      expect(v.overrideNote).toBe(
        'Work in progress on tower can be destroyed. The override is logged with your name. Only this check is skipped: '
        + 'Bosun still asks for the usual permission and confirmation before it does anything.',
      );
    }
  });
});

describe('who may override a busy refusal', () => {
  it('needs Full access and the action\'s own permission', () => {
    expect(mayOverrideBusy('admin', true)).toBe(true);
    expect(mayOverrideBusy('admin', false)).toBe(false);
    expect(mayOverrideBusy('operator', true)).toBe(false);
    expect(mayOverrideBusy('user', true)).toBe(false);
    expect(mayOverrideBusy(undefined, true)).toBe(false);
  });

  it('recognises the two refusals the dialog answers, and nothing else', () => {
    expect(isBusyRefusal({ code: 'HOST_BUSY' })).toBe(true);
    expect(isBusyRefusal({ code: 'HOST_BUSY_UNKNOWN' })).toBe(true);
    expect(isBusyRefusal({ code: 'ACTION_FAILED' })).toBe(false);
    expect(isBusyRefusal(null)).toBe(false);
  });
});
