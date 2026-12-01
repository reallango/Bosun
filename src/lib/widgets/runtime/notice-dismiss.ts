/**
 * A dismissable notice remembers its dismissal in the browser, per user and per server. A `dismissReset` timestamp
 * (for example the last time Docker Hub answered 429) brings it back when it is newer than the dismissal.
 */
export function noticeStorageKey(userId: string, serverId: string, key: string): string {
  return `bosun.notice.${userId}.${serverId}.${key}`;
}

/** A timestamp from a context value: epoch seconds, epoch milliseconds or an ISO string. */
export function noticeTime(value: unknown): number | null {
  if (value === null || value === undefined || value === '') return null;
  if (typeof value === 'number' && Number.isFinite(value)) return value < 1e12 ? value * 1000 : value;
  const text = String(value).trim();
  if (/^\d+$/.test(text)) {
    const n = Number(text);
    return n < 1e12 ? n * 1000 : n;
  }
  const parsed = Date.parse(text);
  return Number.isFinite(parsed) ? parsed : null;
}

/** Show the notice unless it was dismissed after the last reset time. */
export function noticeVisible(dismissedAt: number | null, resetAt: unknown): boolean {
  if (dismissedAt === null || !Number.isFinite(dismissedAt)) return true;
  const reset = noticeTime(resetAt);
  return reset !== null && reset > dismissedAt;
}
