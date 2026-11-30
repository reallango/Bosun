'use strict';

/**
 * Who may attach to an existing web-terminal session, which browser connection is "the same terminal", and how long a
 * session without a browser is kept. Pure, so ws-server.js and the tests share one answer (the server's checks are the
 * ones that matter; a session belongs to the signed-in user who opened it, never to the session id).
 */

const DEFAULT_DETACHED_TTL_MS = 15 * 60 * 1000;
const MIN_DETACHED_TTL_MS = 60 * 1000;
const MAX_DETACHED_TTL_MS = 60 * 60 * 1000;

/** The key a live session is stored under: one user's id plus the client's session id, so two people may use the
 * same deterministic shell id without meeting. */
function sessionKeyFor(userId, sessionId) {
  return `${userId}:${sessionId}`;
}

/** A session may only be reattached by the user who opened it. */
function sessionOwnedBy(session, userId) {
  return !!session && !!userId && session.ownerUserId === userId;
}

/** A browser may only reattach to the same server, the same terminal command (if any) and the same SSH account. */
function sameSessionTarget(session, target) {
  if (!session) return false;
  const { serverId, cmdLabel, username } = target || {};
  return session.serverId === serverId
    && (session.cmdLabel || '') === (cmdLabel || '')
    && session.username === username;
}

/** How long a detached session is kept: WS_DETACHED_TTL_MS, clamped to a minute..an hour, else 15 minutes. */
function detachedTtlMs(env) {
  const raw = Number(env && env.WS_DETACHED_TTL_MS);
  if (!Number.isFinite(raw) || raw <= 0) return DEFAULT_DETACHED_TTL_MS;
  return Math.min(MAX_DETACHED_TTL_MS, Math.max(MIN_DETACHED_TTL_MS, Math.round(raw)));
}

module.exports = { DEFAULT_DETACHED_TTL_MS, MIN_DETACHED_TTL_MS, MAX_DETACHED_TTL_MS, sessionKeyFor, sessionOwnedBy, sameSessionTarget, detachedTtlMs };
