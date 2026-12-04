import { beforeEach, describe, expect, it, vi } from 'vitest';

const h = vi.hoisted(() => ({ execute: vi.fn() }));

vi.mock('@/lib/db/rqlite-client', () => ({
  rqlite: { execute: h.execute, query: vi.fn() },
  rowsToObjects: (r: { columns?: string[]; values?: unknown[][] }) =>
    (r.values ?? []).map(v => Object.fromEntries((r.columns ?? []).map((c, i) => [c, v[i]]))),
}));
vi.mock('@/lib/crypto/keys', () => ({ encrypt: (v: string) => v, decrypt: (v: string) => v }));
vi.mock('@/lib/secrets', () => ({ getMasterKey: () => 'key' }));
vi.mock('@/lib/mail', () => ({ sendMail: vi.fn(), simpleEmail: vi.fn() }));
vi.mock('./totp', () => ({ verifyTotp: vi.fn() }));
vi.mock('./codes', () => ({
  sha256Hex: vi.fn(), safeEqualHex: vi.fn(), numericCode: vi.fn(), isNumericCode: vi.fn(),
  matchBackupCode: vi.fn(), parseBackupHashes: vi.fn(),
}));

import { claimTotpStep } from './mfa';

beforeEach(() => {
  h.execute.mockReset();
});

describe('claimTotpStep', () => {
  it('claims the step once with a used mfa_challenges row', async () => {
    h.execute.mockResolvedValue({ rows_affected: 1 });
    await expect(claimTotpStep('u-admin', 123)).resolves.toBe(true);
    const [sql, params] = h.execute.mock.calls[0];
    expect(sql).toContain('INSERT INTO mfa_challenges');
    expect(sql).toContain('WHERE NOT EXISTS');
    expect(params).toContain('u-admin');
    expect(params.filter((p: unknown) => p === 'totp:123')).toHaveLength(2);
    expect(sql).toContain("'totp'");
  });

  it('reports a step already claimed', async () => {
    h.execute.mockResolvedValue({ rows_affected: 0 });
    await expect(claimTotpStep('u-admin', 123)).resolves.toBe(false);
  });
});
