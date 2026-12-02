/**
 * Audit aggregation for raw keyboard capture. A frame-by-frame key log can be turned back into the text a person typed
 * (passwords included), so raw key-downs are counted per session and written as one length-only row: at most once a
 * minute, or when the session closes. The key codes are never passed to the audit writer.
 */
import { logAudit, type AuditLogEntry } from '@/lib/audit/logger';

export const KEY_AUDIT_FLUSH_MS = 60_000;

export interface DisplayKeyAuditMeta {
  userId: string;
  serverId: string;
  vmId: string;
  ipAddress?: string;
}

interface KeyBuffer {
  meta: DisplayKeyAuditMeta;
  count: number;
  timer: NodeJS.Timeout | null;
}

type AuditWriter = (entry: AuditLogEntry) => Promise<void>;

const buffers = new Map<string, KeyBuffer>();
let writer: AuditWriter = logAudit;

export function setDisplayKeyAuditWriterForTests(next: AuditWriter | null): void {
  writer = next ?? logAudit;
}

export function resetDisplayKeyAuditForTests(): void {
  buffers.forEach(buffer => { if (buffer.timer) clearTimeout(buffer.timer); });
  buffers.clear();
  writer = logAudit;
}

/** One printable character is fine to identify as a key, but not to write down. */
export function isSinglePrintableKey(keys: string): boolean {
  const chars = Array.from(keys);
  return chars.length === 1 && chars[0] >= ' ' && chars[0] !== '\x7f';
}

/** Audit text for a named key combination; a single printable character is logged as its length only. */
export function keyAuditText(keys: string): string {
  return isSinglePrintableKey(keys) ? 'key 1 character' : `keys ${keys}`;
}

/** Count one successful key-down. The timer writes a single aggregate row while the session stays open. */
export function recordDisplayKeyDown(sessionId: string, meta: DisplayKeyAuditMeta): void {
  let buffer = buffers.get(sessionId);
  if (!buffer) {
    buffer = { meta, count: 0, timer: null };
    buffers.set(sessionId, buffer);
  }
  buffer.meta = meta;
  buffer.count += 1;
  if (!buffer.timer) {
    buffer.timer = setTimeout(() => {
      buffer!.timer = null;
      void flushDisplayKeyAudit(sessionId);
    }, KEY_AUDIT_FLUSH_MS);
    buffer.timer.unref?.();
  }
}

/** Write the aggregate row for a session now. Called on close/expiry and by the per-minute timer. */
export async function flushDisplayKeyAudit(sessionId: string): Promise<void> {
  const buffer = buffers.get(sessionId);
  if (!buffer) return;
  buffers.delete(sessionId);
  if (buffer.timer) clearTimeout(buffer.timer);
  if (buffer.count <= 0) return;
  const keys = buffer.count === 1 ? 'key' : 'keys';
  try {
    await writer({
      userId: buffer.meta.userId,
      serverId: buffer.meta.serverId,
      action: 'display.input',
      status: 'success',
      details: `${buffer.meta.vmId}: keyboard: ${buffer.count} ${keys}`.slice(0, 500),
      ipAddress: buffer.meta.ipAddress,
    });
  } catch {
    // Auditing must never fail the input path; logAudit already swallows its own write errors.
  }
}
