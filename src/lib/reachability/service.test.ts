import { describe, it, expect } from 'vitest';
import { acceptsStatus, checkResultOf, gateConfigOf, parseLastResult, parseOptions, type GateRow } from './model';
import { validateAccept, validateGateMode, validateGateOptions, validateGateUrl, validateGateUrls } from './service';
import type { ReachabilityOptionSpec } from '@/lib/widgets/runtime/spec-reachability';

const row: GateRow = {
  id: 'g1', server_id: 's1', widget_type: 'edge_widget', resource_kind: 'service', resource_name: 'edge',
  url: 'http://edge:3042/api/health', options: '{"network":"proxy"}', interval_s: 30, timeout_s: 5, fail_after: 3, recover_after: 2,
  accept: '200-399', enabled: 1, consecutive_fail: 2, consecutive_ok: 0, last_checked_at: null, last_ok_at: null,
  last_result: '{"kind":"fail","status":502}', held: 1, held_at: '2026-11-29T10:00:00.000Z', paused_reason: null,
  action_fail_action: '', action_fail_count: 0, action_fail_notice_at: null,
  created_by_type: 'user', created_by_id: '7', created_by_name: 'ana', created_at: '2026-11-29T09:00:00.000Z',
  updated_at: '2026-11-29T10:00:00.000Z',
};

const stateField = { field: 'service_state', running: ['up'], missing: ['gone'] };
const optionSpec: ReachabilityOptionSpec = { type: 'string', pattern: '^[a-z][a-z0-9-]{0,15}$', maxLength: 16, label: 'Zone' };

describe('gate config and state from a row', () => {
  it('reads the stored settings and flags', () => {
    expect(gateConfigOf(row)).toMatchObject({ urls: [row.url], mode: 'all', options: { network: 'proxy' }, interval_s: 30, timeout_s: 5, fail_after: 3, recover_after: 2, accept: '200-399', enabled: true });
    expect(parseLastResult(row.last_result)).toMatchObject({ kind: 'fail', status: 502 });
    expect(parseLastResult('not json')).toBeNull();
    expect(parseOptions('{"network":"proxy","ignored":2}')).toEqual({ network: 'proxy' });
    expect(parseOptions('not json')).toEqual({});
  });
});

describe('the check result the dataset prints', () => {
  it('maps the package state field to running, stopped or missing', () => {
    expect(checkResultOf({ service_state: 'up', ok: true, status: 200, ms: 12, detail: '10.0.0.4 (net1)' }, stateField))
      .toMatchObject({ ran: true, state: 'running', ok: true, status: 200, ms: 12, detail: '10.0.0.4 (net1)' });
    expect(checkResultOf({ service_state: 'down', ok: false }, stateField)).toMatchObject({ state: 'stopped', ok: false });
    expect(checkResultOf({ service_state: 'gone', ok: false }, stateField)).toMatchObject({ state: 'missing' });
  });

  it('needs the state field and a boolean ok', () => {
    expect(checkResultOf({ ok: true }, stateField)).toBeNull();
    expect(checkResultOf({ service_state: 'up', ok: 'yes' }, stateField)).toBeNull();
    expect(checkResultOf(null, stateField)).toBeNull();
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

  it('accepts a list of URLs, rejects duplicates and validates the mode', () => {
    expect(validateGateUrls(['http://a:3042/health', 'https://b/'])).toEqual(['http://a:3042/health', 'https://b/']);
    expect(() => validateGateUrls([])).toThrow(/1-10/);
    expect(() => validateGateUrls(['http://a/', 'http://a/'])).toThrow(/duplicate/);
    expect(() => validateGateUrls(['http://a/', 'ftp://b/'])).toThrow(/urls\[1\]/);
    expect(validateGateMode(undefined)).toBe('all');
    expect(validateGateMode('any')).toBe('any');
    expect(() => validateGateMode('some')).toThrow(/mode/);
  });

  it('validates widget options by their own parameter rules', () => {
    const specs = { zone: optionSpec, enabled: { type: 'boolean' as const } };
    expect(validateGateOptions(specs, { zone: 'eu-west', enabled: false })).toEqual({ zone: 'eu-west', enabled: 'false' });
    expect(validateGateOptions(specs, { zone: '' })).toEqual({});
    expect(validateGateOptions(specs, {}, { zone: 'eu-west' })).toEqual({ zone: 'eu-west' });
    expect(() => validateGateOptions(specs, { zone: 'EU WEST' })).toThrow(/options.zone/);
    expect(() => validateGateOptions(specs, { other: 'x' })).toThrow(/does not declare|not one this widget/);
  });
});
