import { describe, it, expect } from 'vitest';
import { acceptsStatus, checkResultOf, gateConfigOf, parseLastResult, type GateRow } from './model';
import { validateAccept, validateGateUrl } from './service';

const row: GateRow = {
  id: 'g1', server_id: 's1', widget_type: 'docker_containers', resource_kind: 'container', resource_name: 'cloudflared',
  url: 'http://bosun:3042/api/health', network: '', interval_s: 30, timeout_s: 5, fail_after: 3, recover_after: 2,
  accept: '200-399', enabled: 1, consecutive_fail: 2, consecutive_ok: 0, last_checked_at: null, last_ok_at: null,
  last_result: '{"kind":"fail","status":502}', held: 1, held_at: '2026-11-29T10:00:00.000Z', paused_reason: null,
  action_fail_action: '', action_fail_count: 0, action_fail_notice_at: null,
  created_by_type: 'user', created_by_id: '7', created_by_name: 'ana', created_at: '2026-11-29T09:00:00.000Z',
  updated_at: '2026-11-29T10:00:00.000Z',
};

describe('gate config and state from a row', () => {
  it('reads the stored settings and flags', () => {
    expect(gateConfigOf(row)).toMatchObject({ url: row.url, network: '', interval_s: 30, timeout_s: 5, fail_after: 3, recover_after: 2, accept: '200-399', enabled: true });
    expect(parseLastResult(row.last_result)).toMatchObject({ kind: 'fail', status: 502 });
    expect(parseLastResult('not json')).toBeNull();
  });
});

describe('the check result the dataset prints', () => {
  it('needs a container_state and a boolean ok', () => {
    expect(checkResultOf({ container_state: 'running', ok: true, status: 200, ms: 12 })).toMatchObject({ ran: true, ok: true, status: 200, ms: 12 });
    expect(checkResultOf({ ok: true })).toBeNull();
    expect(checkResultOf({ container_state: 'running', ok: 'yes' })).toBeNull();
    expect(checkResultOf(null)).toBeNull();
  });
});

describe('gate validation', () => {
  it('accepts only http and https URLs without credentials', () => {
    expect(validateGateUrl('http://bosun:3042/api/health')).toBe('http://bosun:3042/api/health');
    expect(validateGateUrl('https://example.com/')).toBe('https://example.com/');
    expect(() => validateGateUrl('ftp://example.com/')).toThrow(/http:\/\/ or https:\/\//);
    expect(() => validateGateUrl('/relative')).toThrow(/absolute/);
    expect(() => validateGateUrl('http://user:pass@example.com/')).toThrow(/user name or password/);
    expect(() => validateGateUrl('')).toThrow(/url/);
  });

  it('normalizes status ranges and refuses nonsense', () => {
    expect(validateAccept(' 200-399 ')).toBe('200-399');
    expect(validateAccept('200, 204,301-302')).toBe('200,204,301-302');
    expect(() => validateAccept('300-200')).toThrow(/low to high/);
    expect(() => validateAccept('099-200')).toThrow(/100 to 599/);
    expect(() => validateAccept('abc')).toThrow(/three digits/);
    expect(validateAccept('200-399,')).toBe('200-399');
    expect(acceptsStatus('200-399', 399)).toBe(true);
  });
});

describe('the on-demand check row', () => {
  it('does not depend on the response body', () => {
    expect(checkResultOf({ container_state: 'exited', ok: false, status: null, error: 'connection refused', ms: 5, resolved_via: '172.18.0.2' }))
      .toMatchObject({ container_state: 'exited', ok: false, error: 'connection refused', resolved_via: '172.18.0.2' });
  });
});
