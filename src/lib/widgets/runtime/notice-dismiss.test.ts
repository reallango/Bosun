import { describe, it, expect } from 'vitest';
import { noticeStorageKey, noticeTime, noticeVisible } from './notice-dismiss';

describe('dismissable notices', () => {
  it('keys a dismissal by user, server and key', () => {
    expect(noticeStorageKey('u1', 's1', 'rate')).toBe('bosun.notice.u1.s1.rate');
  });

  it('reads epoch seconds, milliseconds and ISO timestamps', () => {
    expect(noticeTime(1700000000)).toBe(1700000000000);
    expect(noticeTime(1700000000000)).toBe(1700000000000);
    expect(noticeTime('1700000000')).toBe(1700000000000);
    expect(noticeTime('2023-11-14T22:13:20Z')).toBe(1700000000000);
    expect(noticeTime('')).toBeNull();
    expect(noticeTime('nope')).toBeNull();
  });

  it('shows a notice until it is dismissed, and again after a newer reset', () => {
    expect(noticeVisible(null, null)).toBe(true);
    expect(noticeVisible(1700000000000, null)).toBe(false);
    expect(noticeVisible(1700000000000, '1700000001')).toBe(true);
    expect(noticeVisible(1700000000000, '1700000000')).toBe(false);
  });
});
