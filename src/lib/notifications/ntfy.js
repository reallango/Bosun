'use strict';

/**
 * Phone push notifications through a self-hosted ntfy server.
 *
 * This module is plain CommonJS because the poller (poller.js) is the process that runs the delivery loop, and the
 * Next.js app shares the same parsing, payload and token helpers. Nothing here logs a credential: the auth header is
 * built only for the request, and an ntfy failure is reported by status only, never by URL, header or response body.
 *
 * Settings live in app_config under `notifications.ntfy.*` (see the Settings -> Notifications page). The cursor is
 * persisted there too, so a leader change neither drops nor duplicates a notification; `notification_deliveries`
 * additionally claims each row so it is pushed at most once.
 */

// eslint-disable-next-line @typescript-eslint/no-require-imports -- CommonJS is shared with poller.js.
const crypto = require('crypto');

const CURSOR_KEY = 'notifications.ntfy.cursor';
const FRESH_WINDOW_MS = 10 * 60 * 1000;
const RETRY_DELAYS_MS = [500, 1000, 2000];
const TITLE_MAX = 120;
const MESSAGE_MAX = 600;
const LINK_TTL_MS = 60 * 60 * 1000;
const TOPIC_RE = /^[A-Za-z0-9_-]{1,64}$/;

const DEFAULT_EVENTS = Object.freeze({
  access_requests: true,
  access_decisions: false,
  alerts: false,
  server_status: false,
  bosun_updates: false,
  widget_updates: false,
  task_failures: false,
  min_severity: 'warning',
});

const KIND_EVENT = Object.freeze({
  access_request: 'access_requests',
  access_decision: 'access_decisions',
  alert: 'alerts',
  server_offline: 'server_status',
  server_online: 'server_status',
  bosun_update: 'bosun_updates',
  widget_update: 'widget_updates',
  widget_upgraded: 'widget_updates',
  task_failed: 'task_failures',
});

const SEVERITY_RANK = { info: 1, warning: 2, critical: 3 };

/** Trim to `max` characters, adding an ellipsis only when something was cut. */
function truncate(text, max) {
  const s = String(text === null || text === undefined ? '' : text);
  return s.length <= max ? s : `${s.slice(0, Math.max(0, max - 1))}…`;
}

function parseData(raw) {
  if (raw === null || raw === undefined || raw === '') return {};
  try {
    const v = typeof raw === 'string' ? JSON.parse(raw) : raw;
    return v && typeof v === 'object' ? v : {};
  } catch {
    return {};
  }
}

/** The event settings as stored (a JSON object), with the defaults filled in. Only Access requests is on by default. */
function parseEvents(raw) {
  let stored = {};
  try {
    stored = raw ? JSON.parse(raw) : {};
  } catch {
    stored = {};
  }
  const out = { ...DEFAULT_EVENTS };
  for (const key of Object.keys(DEFAULT_EVENTS)) {
    if (key === 'min_severity') continue;
    if (typeof stored[key] === 'boolean') out[key] = stored[key];
  }
  if (stored.min_severity === 'warning' || stored.min_severity === 'critical') out.min_severity = stored.min_severity;
  return out;
}

/** app_config rows (`key -> value`) as the settings object the dispatcher and the routes use. */
function parseNtfySettings(values) {
  const v = values || {};
  return {
    enabled: v['notifications.ntfy.enabled'] === 'true',
    serverUrl: String(v['notifications.ntfy.server_url'] || '').replace(/\/+$/, ''),
    topic: String(v['notifications.ntfy.topic'] || 'Bosun'),
    authType: v['notifications.ntfy.auth_type'] === 'user' ? 'user' : 'token',
    tokenEnc: v['notifications.ntfy.token_enc'] || '',
    username: v['notifications.ntfy.username'] || '',
    passwordEnc: v['notifications.ntfy.password_enc'] || '',
    publicUrl: String(v['notifications.ntfy.public_url'] || '').replace(/\/+$/, ''),
    decideAsUserId: v['notifications.ntfy.decide_as_user_id'] || '',
    requireTotp: v['notifications.ntfy.require_totp'] === 'true',
    events: parseEvents(v['notifications.ntfy.events']),
    cursor: v[CURSOR_KEY] || null,
  };
}

/** Whether an alert at `severity` passes the configured minimum (warning = warning and critical). */
function severityAtLeast(severity, minimum) {
  return (SEVERITY_RANK[severity] || 0) >= (SEVERITY_RANK[minimum] || SEVERITY_RANK.warning);
}

/** The event checkbox that governs a notification kind, or null when the kind is never pushed. */
function eventKeyForKind(kind) {
  return KIND_EVENT[kind] || null;
}

/** Whether this notification should go to the phone under the saved settings. */
function shouldDeliver(settings, notification) {
  const key = eventKeyForKind(notification.kind);
  if (!key || !settings.events[key]) return false;
  if (notification.kind === 'alert' && !severityAtLeast(notification.severity, settings.events.min_severity)) return false;
  return true;
}

/** ntfy priority: access requests are urgent when the permission is high risk (service account, terminal). */
function priorityFor(notification) {
  if (notification.kind === 'access_request') {
    return parseData(notification.data).risk === 'high' ? 5 : 4;
  }
  if (notification.kind === 'alert') {
    if (notification.severity === 'critical') return 5;
    if (notification.severity === 'warning') return 4;
    return 3;
  }
  if (notification.kind === 'server_offline') return 4;
  if (notification.kind === 'access_decision') return notification.severity === 'critical' ? 4 : 3;
  return 3;
}

function tagsFor(notification) {
  switch (notification.kind) {
    case 'access_request': return ['key'];
    case 'access_decision': return ['white_check_mark'];
    case 'alert': return ['warning'];
    case 'server_offline': return ['rotating_light'];
    case 'server_online': return ['white_check_mark'];
    case 'task_failed': return ['x'];
    default: return ['information_source'];
  }
}

/** An in-app path as an absolute link on the public address, or null when either is unusable. */
function clickUrl(settings, notification) {
  const link = typeof notification.link === 'string' && notification.link.startsWith('/') && !notification.link.startsWith('//')
    ? notification.link
    : null;
  if (!link || !settings.publicUrl) return null;
  return `${settings.publicUrl}${link}`;
}

function generateToken() {
  return crypto.randomBytes(32).toString('base64url');
}

function hashToken(raw) {
  return crypto.createHash('sha256').update(String(raw)).digest('hex');
}

function decideUrl(publicUrl, rawToken) {
  return `${String(publicUrl).replace(/\/+$/, '')}/decide/${rawToken}`;
}

/** The ntfy publish body. `links` is `{ approveUrl, denyUrl }` for an access request. */
function buildPayload(notification, settings, links) {
  const body = {
    topic: settings.topic,
    title: truncate(notification.title, TITLE_MAX),
    message: truncate(notification.message, MESSAGE_MAX),
    priority: priorityFor(notification),
    tags: tagsFor(notification),
  };
  const click = clickUrl(settings, notification);
  if (click) body.click = click;
  if (notification.kind === 'access_request' && links && links.approveUrl && links.denyUrl) {
    body.actions = [
      { action: 'view', label: 'Approve', url: links.approveUrl, clear: true },
      { action: 'view', label: 'Deny', url: links.denyUrl, clear: true },
    ];
  }
  return body;
}

/**
 * The auth header for a publish. A missing or unreadable credential yields null (the send then fails with a plain
 * message), never a throw that could put the encrypted value in a stack trace.
 */
function authHeaders(settings, decrypt) {
  try {
    if (settings.authType === 'user') {
      if (!settings.username || !settings.passwordEnc || !decrypt) return null;
      const password = decrypt(settings.passwordEnc);
      return { Authorization: `Basic ${Buffer.from(`${settings.username}:${password}`).toString('base64')}` };
    }
    if (!settings.tokenEnc || !decrypt) return null;
    return { Authorization: `Bearer ${decrypt(settings.tokenEnc)}` };
  } catch {
    return null;
  }
}

/** POST one publish to ntfy. Returns { ok, status, error }; never includes the URL or credential in `error`. */
async function sendNtfy(settings, payload, opts) {
  const o = opts || {};
  const fetchImpl = o.fetchImpl || fetch;
  if (!settings.serverUrl) return { ok: false, status: 0, error: 'No ntfy server URL is configured' };
  if (!TOPIC_RE.test(settings.topic)) return { ok: false, status: 0, error: 'The ntfy topic is not valid' };
  const auth = authHeaders(settings, o.decrypt);
  if (!auth) return { ok: false, status: 0, error: 'No usable ntfy credential is saved' };
  const headers = { 'Content-Type': 'application/json', ...auth };
  try {
    const res = await fetchImpl(`${settings.serverUrl}/`, {
      method: 'POST',
      headers,
      body: JSON.stringify(payload),
      signal: typeof AbortSignal !== 'undefined' && AbortSignal.timeout ? AbortSignal.timeout(10_000) : undefined,
    });
    if (!res.ok) {
      // Never include the response body: the request carried the phone-link tokens, and a proxy may echo it back.
      return { ok: false, status: res.status, error: `ntfy answered ${res.status}` };
    }
    return { ok: true, status: res.status };
  } catch (err) {
    return { ok: false, status: 0, error: err instanceof Error ? err.message : String(err) };
  }
}

function parseTime(value) {
  const sqlite = /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}(?:\.\d+)?$/.test(String(value));
  const ms = Date.parse(sqlite ? `${String(value).replace(' ', 'T')}Z` : String(value));
  return Number.isNaN(ms) ? 0 : ms;
}

/** The cursor is `{ at, seq }` (SQLite rowid) so a burst of rows sharing one second still advances past the batch
 * in insertion order. Older raw timestamp cursors are still read. */
function parseCursor(raw) {
  if (!raw) return null;
  try {
    const c = JSON.parse(String(raw));
    if (c && typeof c.at === 'string') {
      const seq = Number(c.seq);
      return { at: c.at, seq: Number.isFinite(seq) ? seq : 0 };
    }
  } catch {
    // Not JSON: a timestamp written by an earlier build.
  }
  return { at: String(raw), seq: 0 };
}

async function sleep(ms) {
  return new Promise(resolve => setTimeout(resolve, ms));
}

/**
 * One delivery pass. Call it from the poller only while this node is the raft leader.
 *
 * deps: { values, nowMs, query, execute, decrypt, fetchImpl?, warn?, isLeader? }
 *   values  app_config rows under `notifications.ntfy.*`
 *   query   async (sql, params) => rows
 *   execute async (sql, params) => { rows_affected }
 *
 * Rows older than the fresh window are skipped when the cursor is missing or stale, so turning the channel on does
 * not flood the phone with the backlog.
 */
async function dispatchOnce(deps) {
  const d = deps || {};
  const { values, nowMs = Date.now(), query, execute, decrypt } = d;
  const warn = d.warn || (() => {});
  const retryDelaysMs = d.retryDelaysMs || RETRY_DELAYS_MS;
  const isLeader = d.isLeader !== false;
  if (!isLeader) return { skipped: 'not-leader', sent: 0, failed: 0, skippedCount: 0 };
  const settings = parseNtfySettings(values);
  if (!settings.enabled) return { skipped: 'disabled', sent: 0, failed: 0, skippedCount: 0 };
  if (!settings.serverUrl || !TOPIC_RE.test(settings.topic)) return { skipped: 'misconfigured', sent: 0, failed: 0, skippedCount: 0 };

  const cursor = parseCursor(settings.cursor);
  const freshFloorMs = nowMs - FRESH_WINDOW_MS;
  // A cursor older than the fresh window is ignored, so turning the channel on does not push the backlog.
  const cursorMs = cursor ? parseTime(cursor.at) : 0;
  const useCursor = !!cursor && cursorMs >= freshFloorMs && cursorMs <= nowMs;
  const afterAt = useCursor ? cursor.at : new Date(freshFloorMs).toISOString();
  const afterSeq = useCursor ? cursor.seq : 0;
  const rows = await query(
    `SELECT rowid AS seq, id, kind, severity, title, message, link, data, created_at FROM notifications
     WHERE datetime(created_at) > datetime(?) OR (datetime(created_at) = datetime(?) AND rowid > ?)
     ORDER BY datetime(created_at), rowid LIMIT 200`,
    [afterAt, afterAt, afterSeq],
  );
  if (!rows.length) return { skipped: null, sent: 0, failed: 0, skippedCount: 0 };

  const ids = rows.map(r => String(r.id));
  const delivered = new Set();
  for (let i = 0; i < ids.length; i += 200) {
    const chunk = ids.slice(i, i + 200);
    const got = await query(
      `SELECT notification_id FROM notification_deliveries WHERE notification_id IN (${chunk.map(() => '?').join(', ')})`,
      chunk,
    );
    for (const r of got) delivered.add(String(r.notification_id));
  }

  let sent = 0;
  let failed = 0;
  let skippedCount = 0;
  let maxCursor = useCursor ? cursor : { at: afterAt, seq: 0 };

  for (const row of rows) {
    const notification = {
      id: String(row.id),
      kind: String(row.kind || 'alert'),
      severity: String(row.severity || 'info'),
      title: String(row.title || ''),
      message: String(row.message || ''),
      link: row.link ? String(row.link) : null,
      data: row.data,
    };
    maxCursor = { at: String(row.created_at), seq: Number(row.seq) };

    if (delivered.has(notification.id) || !shouldDeliver(settings, notification)) {
      skippedCount++;
      continue;
    }

    let links = null;
    if (notification.kind === 'access_request') {
      const requestId = parseData(notification.data).requestId;
      if (!requestId || !settings.decideAsUserId || !settings.publicUrl) {
        skippedCount++;
        continue;
      }
      const stillPending = await query('SELECT status FROM access_requests WHERE id = ?', [String(requestId)]);
      if (!stillPending.length || String(stillPending[0].status) !== 'pending') {
        skippedCount++;
        continue;
      }
    }

    // Claim the row first: a second leader that read the same cursor cannot push it again, and only the leader that
    // claimed it mints the phone links.
    const claim = await execute(
      `INSERT OR IGNORE INTO notification_deliveries (notification_id, channel, status, attempts) VALUES (?, 'ntfy', 'sending', 0)`,
      [notification.id],
    );
    if (Number(claim.rows_affected) !== 1) {
      skippedCount++;
      continue;
    }

    if (notification.kind === 'access_request') {
      try {
        const requestId = parseData(notification.data).requestId;
        const approve = generateToken();
        const deny = generateToken();
        const createdAt = new Date(nowMs).toISOString();
        const expiresAt = new Date(nowMs + LINK_TTL_MS).toISOString();
        for (const [action, raw] of [['approve', approve], ['deny', deny]]) {
          await execute(
            `INSERT INTO phone_links (token_hash, request_id, action, decide_as_user_id, created_at, expires_at, sent_at)
             VALUES (?, ?, ?, ?, ?, ?, ?)`,
            [hashToken(raw), String(requestId), action, settings.decideAsUserId, createdAt, expiresAt, createdAt],
          );
        }
        links = {
          approveUrl: decideUrl(settings.publicUrl, approve),
          denyUrl: decideUrl(settings.publicUrl, deny),
        };
      } catch (err) {
        warn(`phone notification ${notification.id}: could not create links: ${err instanceof Error ? err.message : String(err)}`);
      }
    }

    const payload = buildPayload(notification, settings, links);
    let result = { ok: false, status: 0, error: 'not sent' };
    let attempts = 0;
    for (let attempt = 0; attempt <= retryDelaysMs.length; attempt++) {
      attempts++;
      result = await sendNtfy(settings, payload, { fetchImpl: d.fetchImpl, decrypt });
      if (result.ok) break;
      if (attempt < retryDelaysMs.length) await sleep(retryDelaysMs[attempt]);
    }
    const status = result.ok ? 'sent' : 'failed';
    await execute(
      `UPDATE notification_deliveries SET status = ?, attempts = ?, error = ?, updated_at = CURRENT_TIMESTAMP WHERE notification_id = ?`,
      [status, attempts, result.ok ? null : String(result.error || 'failed').slice(0, 500), notification.id],
    );
    if (result.ok) sent++;
    else {
      failed++;
      warn(`ntfy push failed for ${notification.kind} ${notification.id}: ${result.error}`);
    }
  }

  const next = JSON.stringify(maxCursor);
  if (next !== settings.cursor) {
    await execute(
      `INSERT INTO app_config (key, value, updated_at) VALUES (?, ?, CURRENT_TIMESTAMP)
       ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = CURRENT_TIMESTAMP`,
      [CURSOR_KEY, next],
    );
  }

  return { skipped: null, sent, failed, skippedCount };
}

module.exports = {
  CURSOR_KEY,
  FRESH_WINDOW_MS,
  LINK_TTL_MS,
  MESSAGE_MAX,
  TITLE_MAX,
  TOPIC_RE,
  DEFAULT_EVENTS,
  KIND_EVENT,
  parseNtfySettings,
  parseEvents,
  eventKeyForKind,
  shouldDeliver,
  severityAtLeast,
  priorityFor,
  tagsFor,
  clickUrl,
  buildPayload,
  authHeaders,
  sendNtfy,
  generateToken,
  hashToken,
  decideUrl,
  truncate,
  parseTime,
  dispatchOnce,
};
