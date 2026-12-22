'use strict';

/**
 * The opt-in orphan sweep: rows whose owner principal no longer exists (a deleted user or API key). PURE and separate
 * from reconcile, so a dry run is the same computation as a removal. It never selects a privileged or risky object.
 */

const KIND_ORDER = { container: 0, network: 1, volume: 2 };

/** @typedef {{ id: string, kind: string, name: string, owner?: string | null, status?: string, privileged?: number | boolean, risky?: number | boolean, first_seen?: string | null }} OrphanRow */

/** A row can be swept only when it has an owner, is live, is not risky and has been seen for the grace period.
 *  @param {OrphanRow} row @param {number} now @param {number} graceHours */
function orphanCandidate(row, now, graceHours) {
  if (!row || !row.owner) return false;
  if (!['active', 'missing'].includes(String(row.status || ''))) return false;
  if (Number(row.privileged) === 1 || Number(row.risky) === 1) return false;
  const first = Date.parse(String(row.first_seen || ''));
  if (!Number.isFinite(first)) return false;
  return now - first >= Math.max(0, Number(graceHours) || 0) * 3600 * 1000;
}

/**
 * What the sweep would do. `exists` is a function (principal id -> boolean) or a Set of ids. `policy` is
 * `report` or `remove`; `off` returns nothing. `report` rows are the ones to mark; `remove` rows are ordered
 * containers first, then networks, then volumes, so a volume is never removed while a container still uses it.
 * @param {OrphanRow[]} rows
 * @param {{ now: number, graceHours?: number, exists?: ((owner: string) => boolean) | Set<string>, policy?: string }} opts
 */
function orphanPlan(rows, { now, graceHours = 24, exists, policy = 'off' } = {}) {
  if (policy !== 'report' && policy !== 'remove') return { report: [], remove: [] };
  const live = (owner) => (typeof exists === 'function' ? exists(owner) : exists instanceof Set ? exists.has(owner) : true);
  const found = (rows || []).filter((row) => orphanCandidate(row, now, graceHours) && !live(String(row.owner)));
  found.sort((a, b) => (KIND_ORDER[a.kind] ?? 9) - (KIND_ORDER[b.kind] ?? 9) || String(a.name).localeCompare(String(b.name)));
  return policy === 'report' ? { report: found, remove: [] } : { report: [], remove: found };
}

module.exports = { orphanCandidate, orphanPlan };
