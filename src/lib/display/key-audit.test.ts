import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  flushDisplayKeyAudit, isSinglePrintableKey, KEY_AUDIT_FLUSH_MS, keyAuditText, recordDisplayKeyDown,
  resetDisplayKeyAuditForTests, setDisplayKeyAuditWriterForTests, type DisplayKeyAuditMeta,
} from './key-audit';

const meta: DisplayKeyAuditMeta = { userId: 'user-1', serverId: 'srv-1', vmId: 'vm-1', ipAddress: '203.0.113.9' };

afterEach(() => { vi.useRealTimers(); resetDisplayKeyAuditForTests(); });

describe('raw keyboard audit aggregation', () => {
  it('writes one aggregate row per session, never a key code', async () => {
    const audits: Record<string, unknown>[] = [];
    setDisplayKeyAuditWriterForTests(async entry => { audits.push(entry as unknown as Record<string, unknown>); });

    for (let i = 0; i < 7; i++) recordDisplayKeyDown('sess-12345678', meta);
    await flushDisplayKeyAudit('sess-12345678');

    expect(audits).toHaveLength(1);
    expect(audits[0]).toMatchObject({ action: 'display.input', userId: 'user-1', serverId: 'srv-1' });
    expect(String(audits[0].details)).toBe('vm-1: keyboard: 7 keys');
    expect(String(audits[0].details)).not.toMatch(/\b(vk|65|81)\b/i);
  });

  it('writes nothing for a session without key-downs and flushes only once', async () => {
    const audits: unknown[] = [];
    setDisplayKeyAuditWriterForTests(async entry => { audits.push(entry); });

    await flushDisplayKeyAudit('empty-session');
    recordDisplayKeyDown('sess-12345678', meta);
    await flushDisplayKeyAudit('sess-12345678');
    await flushDisplayKeyAudit('sess-12345678');

    expect(audits).toHaveLength(1);
    expect(String((audits[0] as { details?: string }).details)).toContain('keyboard: 1 key');
  });

  it('flushes on its own timer while the session stays open', async () => {
    vi.useFakeTimers();
    const audits: unknown[] = [];
    setDisplayKeyAuditWriterForTests(async entry => { audits.push(entry); });
    recordDisplayKeyDown('sess-12345678', meta);
    await vi.advanceTimersByTimeAsync(KEY_AUDIT_FLUSH_MS);
    expect(audits).toHaveLength(1);
  });

  it('describes a single printable display_key as a length, not the character', () => {
    expect(isSinglePrintableKey('q')).toBe(true);
    expect(isSinglePrintableKey(' ')).toBe(true);
    expect(isSinglePrintableKey('enter')).toBe(false);
    expect(keyAuditText('q')).toBe('key 1 character');
    expect(keyAuditText('q')).not.toContain('q');
    expect(keyAuditText('ctrl+alt+delete')).toBe('keys ctrl+alt+delete');
  });
});
