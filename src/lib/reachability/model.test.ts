import { describe, it, expect } from 'vitest';
import { acceptsStatus, actionNotice, combineGateChecks, decideGate, emptyGateState, gateConfigOf, nextActionFailure, parseUrls, type GateCheckResult, type GateConfig, type GateState, type GateUrlCheck } from './model';

const config = (over: Partial<GateConfig> = {}): GateConfig => ({
  urls: ['http://bosun:3042/api/health'], mode: 'all', options: {}, interval_s: 30, timeout_s: 5,
  fail_after: 3, recover_after: 2, accept: '200-399', enabled: true, ...over,
});
const gateState = (over: Partial<GateState> = {}): GateState => ({ ...emptyGateState(), ...over });
const check = (over: Partial<GateCheckResult> = {}): GateCheckResult => ({
  ran: true, state: 'running', ok: true, status: 200, error: null, ms: 12, detail: '10.0.0.4 (net1)', ...over,
});
const at = new Date('2026-11-29T10:00:00.000Z');

describe('what a status range accepts', () => {
  it('reads single statuses, ranges and lists', () => {
    expect(acceptsStatus('200-399', 200)).toBe(true);
    expect(acceptsStatus('200-399', 399)).toBe(true);
    expect(acceptsStatus('200-399', 400)).toBe(false);
    expect(acceptsStatus('200,204,301-302', 204)).toBe(true);
    expect(acceptsStatus('200,204,301-302', 302)).toBe(true);
    expect(acceptsStatus('200,204,301-302', 205)).toBe(false);
    expect(acceptsStatus('nonsense', 200)).toBe(false);
    expect(acceptsStatus('200-399', 99)).toBe(false);
  });
});

describe('one check at a time', () => {
  it('counts a failure and keeps the resource until the threshold', () => {
    let s = gateState();
    for (let i = 1; i < 3; i++) {
      const d = decideGate(s, check({ ok: false, status: 502 }), config(), at);
      expect(d.action).toBe('none');
      expect(d.nextState.consecutive_fail).toBe(i);
      expect(d.nextState.held).toBe(false);
      s = d.nextState;
    }
    const d = decideGate(s, check({ ok: false, status: 502 }), config(), at);
    expect(d.action).toBe('stop');
    expect(d.nextState.held).toBe(true);
    expect(d.nextState.held_at).toBe(at.toISOString());
    expect(d.nextState.consecutive_fail).toBe(3);
    expect(d.nextState.consecutive_ok).toBe(0);
  });

  it('resets the success counter on a failure and the failure counter on a success', () => {
    const failed = decideGate(gateState({ consecutive_ok: 4 }), check({ ok: false, status: 500 }), config(), at);
    expect(failed.nextState.consecutive_ok).toBe(0);
    const succeeded = decideGate(gateState({ consecutive_fail: 2 }), check(), config(), at);
    expect(succeeded.nextState.consecutive_fail).toBe(0);
    expect(succeeded.nextState.consecutive_ok).toBe(1);
    expect(succeeded.nextState.last_ok_at).toBe(at.toISOString());
  });

  it('starts only a resource it stopped, after enough successes', () => {
    // The gate's resource is stopped, but the URL it watches still answers (another resource serves it).
    let current = gateState({ held: true, held_at: at.toISOString(), consecutive_fail: 3 });
    const first = decideGate(current, check({ state: 'stopped' }), config(), at);
    expect(first.action).toBe('none');
    expect(first.nextState.held).toBe(true);
    expect(first.nextState.consecutive_ok).toBe(1);
    current = first.nextState;
    const second = decideGate(current, check({ state: 'stopped' }), config(), at);
    expect(second.action).toBe('start');
    expect(second.nextState.held).toBe(false);
    expect(second.nextState.held_at).toBeNull();
  });

  it('never starts a resource it did not stop', () => {
    const d = decideGate(gateState({ consecutive_ok: 5 }), check(), config(), at);
    expect(d.action).toBe('none');
  });

  it('keeps checking and counting while the resource is stopped', () => {
    const d = decideGate(gateState({ held: true, consecutive_fail: 3 }), check({ state: 'stopped', ok: false, status: null, error: 'connection refused' }), config(), at);
    expect(d.action).toBe('none');
    expect(d.nextState.held).toBe(true);
    expect(d.nextState.consecutive_fail).toBe(4);
  });

  it('counts a status outside accept as a failure even when the script said ok', () => {
    const d = decideGate(gateState(), check({ status: 503, ok: true }), config(), at);
    expect(d.nextState.consecutive_fail).toBe(1);
  });

  it('treats a timeout as a failure', () => {
    const d = decideGate(gateState(), check({ ok: false, status: null, error: 'curl exit 28' }), config(), at);
    expect(d.nextState.consecutive_fail).toBe(1);
    expect(d.nextState.last_result).toMatchObject({ kind: 'fail', status: null, error: 'curl exit 28', ms: 12 });
  });
});

describe('results that change nothing', () => {
  it('leaves the counters and held alone when the check could not run', () => {
    const before = gateState({ consecutive_fail: 2, consecutive_ok: 1, held: true, held_at: at.toISOString() });
    const d = decideGate(before, check({ ran: false, state: 'stopped', ok: false, error: 'SSH failed', status: null, ms: null }), config(), at);
    expect(d.action).toBe('none');
    expect(d.nextState.consecutive_fail).toBe(2);
    expect(d.nextState.consecutive_ok).toBe(1);
    expect(d.nextState.held).toBe(true);
    expect(d.nextState.held_at).toBe(at.toISOString());
    expect(d.nextState.last_checked_at).toBe(at.toISOString());
    expect(d.nextState.last_result).toMatchObject({ kind: 'unknown', error: 'SSH failed' });
  });

  it('records a missing resource without counting it as a failure', () => {
    const d = decideGate(gateState({ consecutive_fail: 2 }), check({ state: 'missing', ok: false, status: null, error: 'not found' }), config(), at);
    expect(d.action).toBe('none');
    expect(d.nextState.consecutive_fail).toBe(2);
    expect(d.nextState.held).toBe(false);
    expect(d.nextState.last_result).toMatchObject({ kind: 'fail', state: 'missing' });
  });

  it('does nothing while the gate is disabled', () => {
    const d = decideGate(gateState(), check(), config({ enabled: false }), at);
    expect(d.action).toBe('none');
    expect(d.nextState.consecutive_ok).toBe(0);
  });
});

describe('a person takes over', () => {
  it('releases the gate when a held resource is running again', () => {
    const d = decideGate(gateState({ held: true, held_at: at.toISOString(), consecutive_fail: 9 }), check(), config(), at);
    expect(d.action).toBe('none');
    expect(d.nextState.held).toBe(false);
    expect(d.nextState.held_at).toBeNull();
    expect(d.nextState.consecutive_ok).toBe(1);
  });

  it('stops it again when the URL fails after the takeover', () => {
    const d = decideGate(gateState({ held: true, held_at: at.toISOString(), consecutive_fail: 2 }), check({ ok: false, status: 502 }), config(), at);
    expect(d.action).toBe('stop');
    expect(d.nextState.held).toBe(true);
  });

  it('leaves a manually stopped resource stopped', () => {
    const d = decideGate(gateState({ consecutive_fail: 9 }), check({ state: 'stopped', ok: false, status: null }), config(), at);
    expect(d.action).toBe('none');
    expect(d.nextState.held).toBe(false);
  });
});

describe('the notice text', () => {
  it('says what was stopped and why', () => {
    const n = actionNotice('cloudflared', 'dock-ubuntu', 'stop', config(), gateState({ consecutive_fail: 3 }));
    expect(n.title).toBe('cloudflared on dock-ubuntu stopped: http://bosun:3042/api/health did not answer 3 times');
    expect(n.message).toContain('stopped cloudflared on dock-ubuntu');
  });
});

describe('action failure notices', () => {
  it('rings on the third consecutive failure of the same action', () => {
    const time = '2026-11-29T10:00:00.000Z';
    let s = nextActionFailure({ action: '', count: 0, noticed_at: null }, 'stop', time);
    expect(s).toMatchObject({ action: 'stop', count: 1, notify: false });
    s = nextActionFailure(s, 'stop', time);
    expect(s).toMatchObject({ count: 2, notify: false });
    s = nextActionFailure(s, 'stop', time);
    expect(s).toMatchObject({ count: 3, notify: true, noticed_at: time });
  });

  it('does not ring again for the same gate on the same day', () => {
    const first = nextActionFailure({ action: 'stop', count: 2, noticed_at: null }, 'stop', '2026-11-29T10:00:00.000Z');
    expect(first.notify).toBe(true);
    const fourth = nextActionFailure(first, 'stop', '2026-11-29T12:00:00.000Z');
    expect(fourth).toMatchObject({ count: 4, notify: false, noticed_at: first.noticed_at });
    const nextDay = nextActionFailure(fourth, 'stop', '2026-11-30T00:01:00.000Z');
    expect(nextDay).toMatchObject({ count: 5, notify: true, noticed_at: '2026-11-30T00:01:00.000Z' });
  });

  it('starts a new run when the gate changes from stop to start', () => {
    const s = nextActionFailure({ action: 'stop', count: 5, noticed_at: '2026-11-29T10:00:00.000Z' }, 'start', '2026-11-29T11:00:00.000Z');
    expect(s).toMatchObject({ action: 'start', count: 1, notify: false });
  });
});


describe('several URLs in one gate', () => {
  const urlCheck = (url: string, over: Partial<GateUrlCheck> = {}): GateUrlCheck => ({
    url, ran: true, state: 'running', ok: true, status: 200, error: null, ms: 10, detail: null, ...over,
  });

  it('needs every URL in "all" mode and one URL in "any" mode', () => {
    const checks = [urlCheck('http://a/'), urlCheck('http://b/', { ok: false, status: 502 })];
    expect(combineGateChecks(checks, 'all')).toMatchObject({ ok: false, status: 502, detail: '1/2 answered' });
    expect(combineGateChecks(checks, 'any')).toMatchObject({ ok: true, status: 200, detail: '1/2 answered' });
  });

  it('applies the accept ranges to each URL, not only to the representative one', () => {
    const checks = [urlCheck('http://a/', { status: 204 }), urlCheck('http://b/', { status: 503, ok: true })];
    const all = combineGateChecks(checks, 'all', '200-299');
    expect(all.ok).toBe(false);
    expect(all.urls?.[1].ok).toBe(false);
    expect(combineGateChecks(checks, 'any', '200-299').ok).toBe(true);
  });

  it('counts one failed evaluation, not one failed URL', () => {
    const result = combineGateChecks([urlCheck('http://a/', { ok: false, status: 502 }), urlCheck('http://b/', { ok: false, status: 502 })], 'all');
    const d = decideGate(gateState({ consecutive_fail: 2 }), result, config({ urls: ['http://a/', 'http://b/'] }), at);
    expect(d.action).toBe('stop');
    expect(d.nextState.consecutive_fail).toBe(3);
    expect(d.reason).toContain('http://a/ and 1 more');
  });

  it('changes nothing when any URL check could not run', () => {
    const result = combineGateChecks([urlCheck('http://a/'), urlCheck('http://b/', { ran: false, ok: false, status: null, error: 'SSH failed' })], 'any');
    expect(result.ran).toBe(false);
    const before = gateState({ consecutive_fail: 2, consecutive_ok: 1 });
    const d = decideGate(before, result, config({ urls: ['http://a/', 'http://b/'] }), at);
    expect(d.action).toBe('none');
    expect(d.nextState.consecutive_fail).toBe(2);
    expect(d.nextState.consecutive_ok).toBe(1);
    expect(d.nextState.last_result?.urls).toHaveLength(2);
  });

  it('reads a stored list and falls back to the old single URL', () => {
    expect(parseUrls('["http://a/","http://b/"]', 'http://old/')).toEqual(['http://a/', 'http://b/']);
    expect(parseUrls('not json', 'http://old/')).toEqual(['http://old/']);
    expect(gateConfigOf({ url: 'http://old/', urls: null, mode: 'any', options: null, interval_s: 30, timeout_s: 5, fail_after: 3, recover_after: 2, accept: '200-399', enabled: 1 } as never))
      .toMatchObject({ urls: ['http://old/'], mode: 'any' });
  });

  it('names the number of URLs in the notice', () => {
    const n = actionNotice('proxy', 'host', 'stop', config({ urls: ['http://a/', 'http://b/'] }), gateState({ consecutive_fail: 3 }));
    expect(n.title).toContain('2 dependency URLs did not answer 3 times');
  });
});
