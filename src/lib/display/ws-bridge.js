'use strict';

/**
 * The browser half of the remote display: `/ws/display?sessionId=...`.
 *
 * It is a plain byte bridge between the browser's WebSocket and an SSH direct-tcpip channel to 127.0.0.1:<port> on the
 * VM host. noVNC in the page speaks RFB through it; ws-server never parses RFB and never needs the VNC password.
 *
 * Authentication is the user's session cookie (`access_token`, the same HS256 JWT the app uses), checked on the
 * upgrade, plus the display session row: the session must belong to that user and still be within its short connect
 * window. There is no token in the URL and no new port; nginx already forwards /ws/ to this server.
 *
 * Plain CommonJS: ws-server.js runs it directly and cannot load the TypeScript modules.
 */

const WebSocket = require('ws');
const { connect: sshConnect, decryptSecret } = require('../collect/ssh');
const { getMasterKey } = require('../secrets');

const DISPLAY_WS_PATH = '/ws/display';
const DEFAULT_IDLE_MS = 10 * 60 * 1000;
const MIN_IDLE_MS = 30 * 1000;
const MAX_IDLE_MS = 60 * 60 * 1000;

/** One cookie value from a Cookie header (URL-decoded), or ''. */
function cookieValue(header, name) {
  if (!header) return '';
  for (const part of String(header).split(';')) {
    const i = part.indexOf('=');
    if (i < 0) continue;
    if (part.slice(0, i).trim() !== name) continue;
    try { return decodeURIComponent(part.slice(i + 1).trim()); } catch { return part.slice(i + 1).trim(); }
  }
  return '';
}

/** How long a connected display may be idle before it is closed (DISPLAY_IDLE_MS, clamped). */
function displayIdleMs(env) {
  const raw = Number(env && env.DISPLAY_IDLE_MS);
  if (!Number.isFinite(raw) || raw <= 0) return DEFAULT_IDLE_MS;
  return Math.min(MAX_IDLE_MS, Math.max(MIN_IDLE_MS, Math.round(raw)));
}

function refuse(ws, code, message) {
  try { ws.close(code, String(message).slice(0, 120)); } catch { /* already closed */ }
}

/**
 * @param {import('ws')} ws
 * @param {URL|{query:any, pathname:string}} parsedUrl
 * @param {{ verifyToken: Function, queryRqlite: Function, execute: Function, audit: Function, clientIP: string }} deps
 */
async function handleDisplay(ws, parsedUrl, deps) {
  const { verifyToken, queryRqlite, execute, audit, clientIP } = deps;
  const sessionId = String((parsedUrl.query && parsedUrl.query.sessionId) || '').trim();
  if (!sessionId) return refuse(ws, 4000, 'Missing sessionId');

  const token = cookieValue(deps.cookieHeader, 'access_token');
  const payload = token ? verifyToken(token, 'access') : null;
  if (!payload) {
    console.log('[WS] display: no valid session cookie, ip=' + clientIP);
    return refuse(ws, 4001, 'Sign in to open the console');
  }

  let session;
  try {
    const rows = await queryRqlite(
      'SELECT id, user_id, server_id, protocol, host, port, expires_at, closed_at, used_at FROM display_sessions WHERE id = ?', [sessionId]);
    if (!rows.length) return refuse(ws, 4003, 'Console session not found');
    const r = rows[0];
    session = { id: r[0], userId: r[1], serverId: r[2], protocol: r[3], host: r[4], port: Number(r[5]), expiresAt: r[6], closedAt: r[7], usedAt: r[8] };
  } catch (err) {
    console.error('[WS] display: session lookup failed:', err.message);
    return refuse(ws, 4000, 'Could not read the console session');
  }
  if (session.closedAt) return refuse(ws, 4003, 'This console session is closed');
  if (String(session.userId) !== String(payload.userId)) return refuse(ws, 4003, 'This console session belongs to someone else');
  const expires = Date.parse(String(session.expiresAt || '').replace(' ', 'T') + (String(session.expiresAt || '').endsWith('Z') ? '' : 'Z'));
  if (!Number.isFinite(expires) || expires <= Date.now()) return refuse(ws, 4003, 'This console session has expired; open the console again');
  if (session.usedAt) return refuse(ws, 4003, 'This console session was already used; open the console again');
  if (session.protocol !== 'vnc') return refuse(ws, 4000, 'This display type is not supported by the browser console');

  // Single-use: claim the session atomically before opening SSH. Two WebSockets that raced this far cannot both win;
  // the console page requests a fresh session when it reconnects (POST /api/display/<id>/reconnect).
  const nowIso = new Date().toISOString();
  let claimed = 0;
  try {
    claimed = await execute(
      'UPDATE display_sessions SET used_at = ? WHERE id = ? AND used_at IS NULL AND closed_at IS NULL AND expires_at > ?',
      [nowIso, sessionId, nowIso]);
  } catch (err) {
    console.error('[WS] display: could not claim the session:', err.message);
  }
  if (!claimed) return refuse(ws, 4003, 'This console session was already used; open the console again');

  let client = null;
  let stream = null;
  let idleTimer = null;
  let maxTimer = null;
  let opened = false;
  let finished = false;
  const startedAt = Date.now();

  const finish = (why) => {
    if (finished) return;
    finished = true;
    clearTimeout(idleTimer);
    clearTimeout(maxTimer);
    try { if (stream) stream.close(); } catch { /* ignore */ }
    try { if (client) client.end(); } catch { /* ignore */ }
    if (ws.readyState === WebSocket.OPEN || ws.readyState === WebSocket.CONNECTING) {
      try { ws.close(); } catch { /* ignore */ }
    }
    if (opened) {
      execute('UPDATE display_sessions SET closed_at = ? WHERE id = ? AND closed_at IS NULL', [new Date().toISOString(), sessionId]).catch(() => undefined);
      audit({ userId: payload.userId, serverId: session.serverId, action: 'display.close', status: 'success', details: `session ${sessionId}: ${why}`, ip: clientIP, durationMs: Date.now() - startedAt });
    }
  };

  ws.on('close', () => finish('client disconnected'));
  ws.on('error', () => finish('socket error'));

  try {
    const servers = await queryRqlite(
      'SELECT hostname, ssh_port, platform, host_key_fingerprint, ssh_user, ssh_key_id FROM servers WHERE id = ?', [session.serverId]);
    if (!servers.length) return finish('server not found');
    const [hostname, port, , fingerprint, sshUser, sshKeyId] = servers[0];
    if (!sshUser || !sshKeyId) return finish('no SSH account');
    const keys = await queryRqlite('SELECT private_key_enc, passphrase_enc FROM ssh_keys WHERE id = ?', [sshKeyId]);
    if (!keys.length) return finish('SSH key not found');
    const masterKey = getMasterKey();

    client = await sshConnect({
      host: hostname, port: Number(port) || 22, username: sshUser,
      privateKey: decryptSecret(String(keys[0][0]), masterKey),
      passphrase: keys[0][1] ? decryptSecret(String(keys[0][1]), masterKey) : undefined,
      expectedFingerprint: fingerprint || undefined,
      onNewFingerprint: (fp) => execute('UPDATE servers SET host_key_fingerprint = ? WHERE id = ? AND host_key_fingerprint IS NULL', [fp, session.serverId]).catch(() => undefined),
    });
    client.on('error', (err) => finish('ssh error: ' + err.message));
    client.on('close', () => finish('ssh closed'));

    stream = await new Promise((resolve, reject) => {
      client.forwardOut('127.0.0.1', 0, session.host, session.port, (err, ch) => (err ? reject(err) : resolve(ch)));
    });

    opened = true;
    audit({ userId: payload.userId, serverId: session.serverId, action: 'display.open', status: 'success', details: `session ${sessionId}: ${session.protocol} ${session.host}:${session.port}`, ip: clientIP });

    const idleMs = displayIdleMs(process.env);
    const touch = () => {
      clearTimeout(idleTimer);
      idleTimer = setTimeout(() => finish('idle timeout'), idleMs);
      idleTimer.unref?.();
    };
    touch();
    // A display left open forever holds an SSH channel; close it after a generous maximum.
    maxTimer = setTimeout(() => finish('maximum session time'), 8 * 60 * 60 * 1000);
    maxTimer.unref?.();

    stream.on('data', (data) => {
      touch();
      if (ws.readyState === WebSocket.OPEN) { try { ws.send(data); } catch { /* ignore */ } }
    });
    stream.on('close', () => finish('display closed'));
    ws.on('message', (data) => {
      touch();
      try { stream.write(data); } catch { finish('display write failed'); }
    });
  } catch (err) {
    console.error('[WS] display error:', err && err.message);
    finish('could not open the display: ' + String((err && err.message) || err).slice(0, 100));
  }
}

module.exports = { DISPLAY_WS_PATH, cookieValue, displayIdleMs, handleDisplay };
