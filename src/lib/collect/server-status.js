'use strict';

/**
 * Server offline / back online notices. The poller marks a host offline after two consecutive failed polls; this
 * module decides when that outage has lasted long enough to tell someone, and what to say when it recovers. A notice
 * is raised at most once per outage (the dedupe key carries the moment the host went offline).
 */

const OFFLINE_GRACE_MS = 2 * 60 * 1000;

function offlineNotice(opts) {
  const { serverId, serverName, offlineSince, notified, now } = opts || {};
  if (notified || !offlineSince) return null;
  if (now - offlineSince < OFFLINE_GRACE_MS) return null;
  const name = serverName || 'A server';
  return {
    kind: 'server_offline',
    severity: 'critical',
    audience: 'admin',
    title: `${name} is offline`.slice(0, 200),
    message: `${name} has been unreachable for at least ${Math.round(OFFLINE_GRACE_MS / 60_000)} minutes.`.slice(0, 2000),
    link: `/servers/${serverId}`,
    dedupeKey: `server-offline:${serverId}:${offlineSince}`,
    serverId,
    data: { serverId },
  };
}

function onlineNotice(opts) {
  const { serverId, serverName, offlineSince, notified, now } = opts || {};
  if (!notified) return null;
  const name = serverName || 'A server';
  return {
    kind: 'server_online',
    severity: 'success',
    audience: 'admin',
    title: `${name} is back online`.slice(0, 200),
    message: `${name} is reachable again.`.slice(0, 2000),
    link: `/servers/${serverId}`,
    dedupeKey: `server-online:${serverId}:${offlineSince ?? now}`,
    serverId,
    data: { serverId },
  };
}

module.exports = { OFFLINE_GRACE_MS, offlineNotice, onlineNotice };
