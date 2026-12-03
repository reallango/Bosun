import { beforeEach, describe, expect, it, vi } from 'vitest';
import { INVALID_MESSAGE } from './decide-html';

const m = vi.hoisted(() => {
  class RequestError extends Error {
    constructor(message: string, public status = 400, public code = 'BAD_REQUEST') {
      super(message);
    }
  }
  return {
    RequestError,
    decideRequest: vi.fn(),
    getRequest: vi.fn(),
    findUserById: vi.fn(),
    verifyTotp: vi.fn(),
    claimTotpStep: vi.fn(),
    logAudit: vi.fn(),
    rqliteQuery: vi.fn(),
    getPhoneLink: vi.fn(),
    markPhoneLinksUsed: vi.fn(),
    recordPhoneLinkAttempt: vi.fn(),
    revokePhoneLink: vi.fn(),
  };
});
const {
  decideRequest, getRequest, findUserById, verifyTotp, claimTotpStep, logAudit, rqliteQuery,
  getPhoneLink, markPhoneLinksUsed, recordPhoneLinkAttempt, revokePhoneLink,
} = m;

vi.mock('@/lib/access/requests', () => ({
  decideRequest: m.decideRequest, getRequest: m.getRequest, RequestError: m.RequestError,
}));
vi.mock('@/lib/auth/session', () => ({ findUserById: m.findUserById }));
vi.mock('@/lib/auth/mfa', () => ({ decryptTotpSecret: (v: string) => v, claimTotpStep: m.claimTotpStep }));
vi.mock('@/lib/auth/totp', () => ({ verifyTotp: m.verifyTotp }));
vi.mock('@/lib/audit/logger', () => ({ logAudit: m.logAudit }));
vi.mock('@/lib/db/rqlite-client', () => ({ rqlite: { query: m.rqliteQuery } }));
vi.mock('./phone-links', () => ({
  getPhoneLink: m.getPhoneLink, markPhoneLinksUsed: m.markPhoneLinksUsed,
  recordPhoneLinkAttempt: m.recordPhoneLinkAttempt, revokePhoneLink: m.revokePhoneLink,
  hashPhoneToken: (raw: string) => `hash-${raw}`,
}));

import { decideLimiter, decideRateLimited, handleDecideGet, handleDecidePost, UNKNOWN_IP_KEY } from './decide';

const TOKEN = 'A'.repeat(43);
const NOW = Date.now();
const FUTURE = new Date(NOW + 30 * 60 * 1000).toISOString();
const PAST = new Date(NOW - 1000).toISOString();

function settings(over: Record<string, string> = {}): Record<string, string> {
  return {
    'notifications.ntfy.enabled': 'true',
    'notifications.ntfy.server_url': 'https://ntfy.example.com',
    'notifications.ntfy.topic': 'Bosun',
    'notifications.ntfy.auth_type': 'token',
    'notifications.ntfy.token_enc': 'enc',
    'notifications.ntfy.public_url': 'https://bosun.example.com',
    'notifications.ntfy.decide_as_user_id': 'u-admin',
    'notifications.ntfy.require_totp': 'false',
    'notifications.ntfy.events': JSON.stringify({ access_requests: true }),
    ...over,
  };
}

function link(over: Record<string, unknown> = {}) {
  return {
    token_hash: `hash-${TOKEN}`,
    request_id: 'req-1',
    action: 'approve',
    decide_as_user_id: 'u-admin',
    created_at: new Date(NOW).toISOString(),
    expires_at: FUTURE,
    used_at: null,
    revoked: 0,
    attempts: 0,
    sent_at: new Date(NOW).toISOString(),
    ...over,
  };
}

function dto(over: Record<string, unknown> = {}) {
  return {
    id: 'req-1',
    status: 'pending',
    requester: { name: 'alice', type: 'user' },
    summary: 'run a command on web-1',
    permission_label: 'Shell access',
    risk: 'high',
    server_name: 'web-1',
    reason: 'fix the disk',
    command: { command: 'uptime', as: 'service', container: null },
    expires_at: FUTURE,
    ...over,
  };
}

function admin(over: Record<string, unknown> = {}) {
  return {
    id: 'u-admin', username: 'owner', role: 'admin', disabled: 0,
    totp_enabled: 0, totp_secret: null,
    ...over,
  };
}

const meta = { ip: '203.0.113.9', userAgent: 'ntfy-app' };
const SECRET = `ghp_${'a'.repeat(30)}`;

beforeEach(() => {
  vi.resetAllMocks();
  rqliteQuery.mockResolvedValue({ values: Object.entries(settings()) });
  getPhoneLink.mockResolvedValue(link());
  getRequest.mockResolvedValue(dto());
  findUserById.mockResolvedValue(admin());
  decideRequest.mockResolvedValue({ status: 'approved' });
  markPhoneLinksUsed.mockResolvedValue(undefined);
  recordPhoneLinkAttempt.mockResolvedValue(1);
  revokePhoneLink.mockResolvedValue(undefined);
  claimTotpStep.mockResolvedValue(true);
  logAudit.mockResolvedValue(undefined);
});

describe('/decide GET', () => {
  it('shows the request and a confirm button without deciding anything', async () => {
    const out = await handleDecideGet(TOKEN, meta);
    expect(out.status).toBe(200);
    expect(out.html).toContain('Approve this request?');
    expect(out.html).toContain('alice');
    expect(out.html).toContain('run a command on web-1');
    expect(out.html).not.toContain('SECRET');
    expect(decideRequest).not.toHaveBeenCalled();
    expect(markPhoneLinksUsed).not.toHaveBeenCalled();
  });

  it('redacts the summary, reason and command so the raw secret appears nowhere', async () => {
    const text = `echo x; GITHUB_TOKEN=${SECRET} true`;
    getRequest.mockResolvedValue(dto({
      summary: text,
      reason: `needs ${SECRET}`,
      command: { command: text, as: 'service', container: null },
    }));
    const out = await handleDecideGet(TOKEN, meta);
    expect(out.status).toBe(200);
    expect(out.html).not.toContain(SECRET);
    expect(out.html).toContain('GITHUB_TOKEN=********');
    expect(out.html).toContain('needs ********');
  });

  it('shows the link expiry, not the request expiry', async () => {
    const linkExpiry = new Date(Date.now() + 57 * 60 * 1000 + 5000).toISOString();
    getPhoneLink.mockResolvedValue(link({ expires_at: linkExpiry }));
    getRequest.mockResolvedValue(dto({ expires_at: new Date(Date.now() + 24 * 60 * 60 * 1000).toISOString() }));
    const out = await handleDecideGet(TOKEN, meta);
    expect(out.html).toContain('This link</dt><dd>expires in 57 minutes');
    expect(out.html).not.toContain('1440');
  });

  it('caps a very long command and points at Bosun for the full text', async () => {
    getRequest.mockResolvedValue(dto({
      command: { command: `echo ${'x'.repeat(2500)}`, as: 'user', container: null },
    }));
    const out = await handleDecideGet(TOKEN, meta);
    expect(out.html).toContain('… (open Bosun for the full command)');
    expect(out.html).not.toContain('x'.repeat(2001));
  });

  it('answers one identical generic page for every unusable token', async () => {
    const cases: Array<() => void> = [
      () => getPhoneLink.mockResolvedValue(null),
      () => getPhoneLink.mockResolvedValue(link({ revoked: 1 })),
      () => getPhoneLink.mockResolvedValue(link({ used_at: new Date().toISOString() })),
      () => getPhoneLink.mockResolvedValue(link({ expires_at: PAST })),
      () => rqliteQuery.mockResolvedValue({ values: Object.entries(settings({ 'notifications.ntfy.enabled': 'false' })) }),
      () => getRequest.mockResolvedValue(dto({ status: 'approved' })),
    ];
    let first: { status: number; html: string } | null = null;
    for (const setup of cases) {
      vi.clearAllMocks();
      rqliteQuery.mockResolvedValue({ values: Object.entries(settings()) });
      getPhoneLink.mockResolvedValue(link());
      getRequest.mockResolvedValue(dto());
      setup();
      const out = await handleDecideGet(TOKEN, meta);
      expect(out.status).toBe(404);
      expect(out.html).toContain(INVALID_MESSAGE);
      if (first) {
        expect(out.status).toBe(first.status);
        expect(out.html).toBe(first.html);
      }
      first = out;
    }
  });

  it('audits the view with a hash prefix, never the token', async () => {
    await handleDecideGet(TOKEN, meta);
    expect(logAudit).toHaveBeenCalledWith(expect.objectContaining({
      action: 'notifications.decide_view', status: 'success', ipAddress: meta.ip,
    }));
    const details = JSON.stringify(logAudit.mock.calls[0][0].details);
    expect(details).toContain('hash-AAAAAAA');
    expect(details).not.toContain(TOKEN);
  });
});

describe('/decide POST', () => {
  it('approves through decideRequest as a session user, then marks both links used', async () => {
    const out = await handleDecidePost(TOKEN, meta, { confirm: '1' });
    expect(out.status).toBe(200);
    expect(out.html).toContain('The request was approved.');
    expect(decideRequest).toHaveBeenCalledWith(
      { userId: 'u-admin', username: 'owner', role: 'admin', authType: 'session' },
      'req-1', 'approve', 'Decided from phone link', meta.ip,
    );
    expect(decideRequest.mock.calls[0][0].authType).not.toBe('api_key');
    expect(markPhoneLinksUsed).toHaveBeenCalledWith('req-1');
  });

  it('denies through decideRequest', async () => {
    getPhoneLink.mockResolvedValue(link({ action: 'deny' }));
    decideRequest.mockResolvedValue({ status: 'denied' });
    const out = await handleDecidePost(TOKEN, meta, { confirm: '1' });
    expect(out.status).toBe(200);
    expect(out.html).toContain('denied');
    expect(decideRequest).toHaveBeenCalledWith(expect.anything(), 'req-1', 'deny', expect.any(String), meta.ip);
  });

  it('refuses when the deciding account is disabled or no longer an admin', async () => {
    for (const user of [admin({ disabled: 1 }), admin({ role: 'operator' }), null]) {
      findUserById.mockResolvedValue(user);
      const out = await handleDecidePost(TOKEN, meta, { confirm: '1' });
      expect(out.status).toBe(403);
      expect(decideRequest).not.toHaveBeenCalled();
    }
  });

  it('refuses a confirmation whose Origin differs from the public address', async () => {
    const out = await handleDecidePost(TOKEN, { ...meta, origin: 'https://evil.example' }, { confirm: '1' });
    expect(out.status).toBe(403);
    expect(decideRequest).not.toHaveBeenCalled();
  });

  it('turns a request decided elsewhere into the generic invalid page', async () => {
    decideRequest.mockRejectedValue(new m.RequestError('This request was decided a moment ago', 409, 'NOT_PENDING'));
    const out = await handleDecidePost(TOKEN, meta, { confirm: '1' });
    expect(out.status).toBe(404);
    expect(out.html).toContain(INVALID_MESSAGE);
  });
});

describe('/decide TOTP', () => {
  beforeEach(() => {
    rqliteQuery.mockResolvedValue({ values: Object.entries(settings({ 'notifications.ntfy.require_totp': 'true' })) });
    findUserById.mockResolvedValue(admin({ totp_enabled: 1, totp_secret: 'enc-secret' }));
  });

  it('requires a code for Approve when the setting is on and the user has TOTP', async () => {
    const out = await handleDecidePost(TOKEN, meta, { confirm: '1' });
    expect(out.status).toBe(401);
    expect(out.html).toContain('That code is not correct');
    expect(recordPhoneLinkAttempt).toHaveBeenCalledWith(`hash-${TOKEN}`);
    expect(decideRequest).not.toHaveBeenCalled();
  });

  it('accepts the right code', async () => {
    verifyTotp.mockReturnValue(1);
    const out = await handleDecidePost(TOKEN, meta, { confirm: '1', code: '123456' });
    expect(out.status).toBe(200);
    expect(verifyTotp).toHaveBeenCalledWith('enc-secret', '123456');
    expect(claimTotpStep).toHaveBeenCalledWith('u-admin', 1);
    expect(decideRequest).toHaveBeenCalled();
  });

  it('rejects a code whose 30-second step was already claimed', async () => {
    verifyTotp.mockReturnValue(1);
    claimTotpStep.mockResolvedValue(false);
    const out = await handleDecidePost(TOKEN, meta, { confirm: '1', code: '123456' });
    expect(out.status).toBe(401);
    expect(out.html).toContain('That code is not correct');
    expect(claimTotpStep).toHaveBeenCalledWith('u-admin', 1);
    expect(decideRequest).not.toHaveBeenCalled();
  });

  it('redacts the summary, reason and command again when it re-renders after a wrong code', async () => {
    const text = `echo x; GITHUB_TOKEN=${SECRET} true`;
    getRequest.mockResolvedValue(dto({
      summary: text,
      reason: `needs ${SECRET}`,
      command: { command: text, as: 'user', container: null },
    }));
    const out = await handleDecidePost(TOKEN, meta, { confirm: '1', code: '000000' });
    expect(out.status).toBe(401);
    expect(out.html).not.toContain(SECRET);
    expect(out.html).toContain('GITHUB_TOKEN=********');
    expect(out.html).toContain('needs ********');
  });

  it('never asks for a code to Deny', async () => {
    getPhoneLink.mockResolvedValue(link({ action: 'deny' }));
    decideRequest.mockResolvedValue({ status: 'denied' });
    const out = await handleDecidePost(TOKEN, meta, { confirm: '1' });
    expect(out.status).toBe(200);
    expect(verifyTotp).not.toHaveBeenCalled();
    expect(decideRequest).toHaveBeenCalled();
  });

  it('revokes the token after five wrong codes', async () => {
    recordPhoneLinkAttempt.mockResolvedValue(5);
    const out = await handleDecidePost(TOKEN, meta, { confirm: '1', code: '000000' });
    expect(out.status).toBe(403);
    expect(revokePhoneLink).toHaveBeenCalledWith(`hash-${TOKEN}`);
    expect(decideRequest).not.toHaveBeenCalled();
  });

  it('does not ask when the setting is on but the user has no TOTP', async () => {
    findUserById.mockResolvedValue(admin({ totp_enabled: 0 }));
    const out = await handleDecidePost(TOKEN, meta, { confirm: '1' });
    expect(out.status).toBe(200);
    expect(verifyTotp).not.toHaveBeenCalled();
    expect(decideRequest).toHaveBeenCalled();
  });
});

describe('/decide rate limit', () => {
  it('limits requests with no client address in one shared bucket', () => {
    decideLimiter.reset(UNKNOWN_IP_KEY);
    try {
      for (let i = 0; i < 20; i++) expect(decideRateLimited(null)).toBe(false);
      expect(decideRateLimited(null)).toBe(true);
      expect(decideRateLimited('')).toBe(true);
      expect(decideRateLimited('   ')).toBe(true);
    } finally {
      decideLimiter.reset(UNKNOWN_IP_KEY);
    }
  });
});
