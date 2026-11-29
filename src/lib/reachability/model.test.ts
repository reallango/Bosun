import { describe, it, expect } from 'vitest';
import { acceptsStatus, actionNotice, decideGate, emptyGateState, nextActionFailure, type GateCheckResult, type GateConfig, type GateState } from './model';

const config = (over: Partial<GateConfig> = {}): GateConfig => ({
  url: 'http://bosun:3042/api/health', network: '', interval_s: 30, timeout_s: 5,
  fail_after: 3, recover_after: 2, accept: '200-399', enabled: true, ...over,
});
const state = (over: Partial<GateState> = {}): GateState => ({ ...emptyGateState(), ...over });
const check = (over: Partial<GateCheckResult> = {}): GateCheckResult => ({
  ran: true, container_state: 'running', ok: true, status: 200, error: null, ms: 12, resolved_via: '172.18.0.4', ...over,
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
  it('counts a failure and keeps the container until the threshold', () => {
    let s = state();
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
    const failed = decideGate(state({ consecutive_ok: 4 }), check({ ok: false, status: 500 }), config(), at);
    expect(failed.nextState.consecutive_ok).toBe(0);
    const succeeded = decideGate(state({ consecutive_fail: 2 }), check(), config(), at);
    expect(succeeded.nextState.consecutive_fail).toBe(0);
    expect(succeeded.nextState.consecutive_ok).toBe(1);
    expect(succeeded.nextState.last_ok_at).toBe(at.toISOString());
  });

  it('starts only a container it stopped, after enough successes', () => {
    // The gate's container is stopped, but the URL it watches still answers (another container serves it).
    let current = state({ held: true, held_at: at.toISOString(), consecutive_fail: 3 });
    const first = decideGate(current, check({ container_state: 'exited' }), config(), at);
    expect(first.action).toBe('none');
    expect(first.nextState.held).toBe(true);
    expect(first.nextState.consecutive_ok).toBe(1);
    current = first.nextState;
    const second = decideGate(current, check({ container_state: 'exited' }), config(), at);
    expect(second.action).toBe('start');
    expect(second.nextState.held).toBe(false);
    expect(second.nextState.held_at).toBeNull();
  });

  it('never starts a container it did not stop', () => {
    const d = decideGate(state({ consecutive_ok: 5 }), check(), config(), at);
    expect(d.action).toBe('none');
  });

  it('keeps checking and counting while the container is stopped', () => {
    const d = decideGate(state({ held: true, consecutive_fail: 3 }), check({ container_state: 'exited', ok: false, status: null, error: 'connection refused' }), config(), at);
    expect(d.action).toBe('none');
    expect(d.nextState.held).toBe(true);
    expect(d.nextState.consecutive_fail).toBe(4);
  });

  it('counts a status outside accept as a failure even when the script said ok', () => {
    const d = decideGate(state(), check({ status: 503, ok: true }), config(), at);
    expect(d.nextState.consecutive_fail).toBe(1);
  });

  it('treats a timeout as a failure', () => {
    const d = decideGate(state(), check({ ok: false, status: null, error: 'curl exit 28' }), config(), at);
    expect(d.nextState.consecutive_fail).toBe(1);
    expect(d.nextState.last_result).toMatchObject({ kind: 'fail', status: null, error: 'curl exit 28', ms: 12 });
  });
});

describe('results that change nothing', () => {
  it('leaves the counters and held alone when the check could not run', () => {
    const before = state({ consecutive_fail: 2, consecutive_ok: 1, held: true, held_at: at.toISOString() });
    const d = decideGate(before, check({ ran: false, container_state: '', ok: false, error: 'SSH failed', status: null, ms: null }), config(), at);
    expect(d.action).toBe('none');
    expect(d.nextState.consecutive_fail).toBe(2);
    expect(d.nextState.consecutive_ok).toBe(1);
    expect(d.nextState.held).toBe(true);
    expect(d.nextState.held_at).toBe(at.toISOString());
    expect(d.nextState.last_checked_at).toBe(at.toISOString());
    expect(d.nextState.last_result).toMatchObject({ kind: 'unknown', error: 'SSH failed' });
  });

  it('records a missing container without counting it as a failure', () => {
    const d = decideGate(state({ consecutive_fail: 2 }), check({ container_state: 'missing', ok: false, status: null, error: 'no such container' }), config(), at);
    expect(d.action).toBe('none');
    expect(d.nextState.consecutive_fail).toBe(2);
    expect(d.nextState.held).toBe(false);
    expect(d.nextState.last_result).toMatchObject({ kind: 'fail', container_state: 'missing' });
  });

  it('does nothing while the gate is disabled', () => {
    const d = decideGate(state(), check(), config({ enabled: false }), at);
    expect(d.action).toBe('none');
    expect(d.nextState.consecutive_ok).toBe(0);
  });
});

describe('a person takes over', () => {
  it('releases the gate when a held container is running again', () => {
    const d = decideGate(state({ held: true, held_at: at.toISOString(), consecutive_fail: 9 }), check(), config(), at);
    expect(d.action).toBe('none');
    expect(d.nextState.held).toBe(false);
    expect(d.nextState.held_at).toBeNull();
    expect(d.nextState.consecutive_ok).toBe(1);
  });

  it('stops it again when the URL fails after the takeover', () => {
    const d = decideGate(state({ held: true, held_at: at.toISOString(), consecutive_fail: 2 }), check({ ok: false, status: 502 }), config(), at);
    expect(d.action).toBe('stop');
    expect(d.nextState.held).toBe(true);
  });

  it('leaves a manually stopped container stopped', () => {
    const d = decideGate(state({ consecutive_fail: 9 }), check({ container_state: 'exited', ok: false, status: null }), config(), at);
    expect(d.action).toBe('none');
    expect(d.nextState.held).toBe(false);
  });
});

describe('the notice text', () => {
  it('says what was stopped and why', () => {
    const n = actionNotice('cloudflared', 'dock-ubuntu', 'stop', config(), state({ consecutive_fail: 3 }));
    expect(n.title).toBe('cloudflared on dock-ubuntu stopped: http://bosun:3042/api/health did not answer 3 times');
    expect(n.message).toContain('stopped cloudflared on dock-ubuntu');
  });
});

describe('action failure notices', () => {
  it('rings on the third consecutive failure of the same action', () => {
    const at = '2026-11-29T10:00:00.000Z';
    let s = nextActionFailure({ action: '', count: 0, noticed_at: null }, 'stop', at);
    expect(s).toMatchObject({ action: 'stop', count: 1, notify: false });
    s = nextActionFailure(s, 'stop', at);
    expect(s).toMatchObject({ count: 2, notify: false });
    s = nextActionFailure(s, 'stop', at);
    expect(s).toMatchObject({ count: 3, notify: true, noticed_at: at });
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
