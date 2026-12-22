'use strict';

/**
 * Reconcile one ownership scan (the objects Docker reports) with the rows Bosun keeps for reporting, history and cleanup.
 *
 * PURE: no database, no host, no clock of its own. The caller passes the rows it read and the objects it scanned, so the
 * rules below can be tested without a host and the same input always gives the same output.
 *
 * The table this feeds NEVER authorizes anything. The label on the Docker object is the only source of truth for allow
 * or deny (see widgets/docker/scripts/lib/own.sh). A row here is a record, and a re-attach suggestion is only a hint an
 * admin confirms; deleting, editing or inventing a row changes nothing that a host script will allow.
 *
 * Object input (JSON from the package's ownership scan):
 *   { kind, name, docker_id, label_id?, owner?, instance?, image?, stack?, privileged?, risky? }
 *   label_id/owner/instance come only from the bosun.own.* labels on the object.
 *
 * Row shape (the columns of `owned_objects`):
 *   id, server_id, kind, name, owner, owner_name, instance, status, image, stack, privileged, risky, docker_id,
 *   first_seen, last_seen, missing_scans, note, suggestion, orphan
 */

const MISSING_SCANS_TO_DELETE = 3;
const DEFAULT_SCAN_INTERVAL_MS = 5 * 60 * 1000;
const DEFAULT_RETENTION_DAYS = 90;

const truthy = (v) => v === true || v === 1 || v === '1' || v === 'true';
const asInt = (v, d = 0) => {
  const n = Number(v);
  return Number.isFinite(n) ? n : d;
};
const iso = (ms) => new Date(ms).toISOString();

function normalizeRow(raw) {
  return {
    id: String(raw.id),
    server_id: String(raw.server_id || ''),
    kind: String(raw.kind || ''),
    name: raw.name == null ? '' : String(raw.name),
    owner: raw.owner == null || raw.owner === '' ? null : String(raw.owner),
    owner_name: raw.owner_name == null ? null : String(raw.owner_name),
    instance: raw.instance == null || raw.instance === '' ? null : String(raw.instance),
    status: String(raw.status || 'active'),
    image: raw.image == null ? null : String(raw.image),
    stack: raw.stack == null ? null : String(raw.stack),
    privileged: truthy(raw.privileged) ? 1 : 0,
    risky: truthy(raw.risky) ? 1 : 0,
    docker_id: raw.docker_id == null || raw.docker_id === '' ? null : String(raw.docker_id),
    first_seen: raw.first_seen || null,
    last_seen: raw.last_seen || null,
    missing_scans: asInt(raw.missing_scans, 0),
    note: raw.note == null ? null : String(raw.note),
    suggestion: raw.suggestion == null ? null : (typeof raw.suggestion === 'string' ? raw.suggestion : JSON.stringify(raw.suggestion)),
    orphan: 0,
  };
}

function newRow(serverId, object, status, now, extra = {}) {
  return normalizeRow({
    id: extra.id || object.label_id,
    server_id: serverId,
    kind: object.kind,
    name: object.name,
    owner: object.owner || null,
    owner_name: null,
    instance: object.instance || null,
    status,
    image: object.image || null,
    stack: object.stack || null,
    privileged: object.privileged ? 1 : 0,
    risky: object.risky ? 1 : 0,
    docker_id: object.docker_id,
    first_seen: iso(now),
    last_seen: iso(now),
    missing_scans: 0,
    note: extra.note || null,
    suggestion: null,
    orphan: 0,
  });
}

/** Same name, image and stack: a container the missing row could have been replaced by. */
function sameFingerprint(row, object) {
  return row.name === String(object.name || '')
    && (row.image || '') === (object.image || '')
    && (row.stack || '') === (object.stack || '');
}

const unownedId = (serverId, object) => `unowned:${serverId}:${object.kind}:${object.docker_id}`;
const tamperedId = (serverId, object) => `tampered:${serverId}:${object.kind}:${object.docker_id}`;
const conflictId = (serverId, object) => `conflict:${serverId}:${object.kind}:${object.docker_id}`;

/**
 * The reconcile. Returns `{ rows, removed }`: every row to persist (upsert by id) and the ids whose history is old enough
 * to prune. Rows that are only carried forward are included unchanged, so the caller can write them all back.
 */
function reconcile(opts) {
  const {
    rows = [], objects = [], now = Date.now(), serverId,
    scanIntervalMs = DEFAULT_SCAN_INTERVAL_MS, retentionDays = DEFAULT_RETENTION_DAYS,
  } = opts || {};
  if (!serverId) throw new Error('reconcile needs a serverId');

  const next = new Map();
  for (const r of rows) next.set(String(r.id), normalizeRow(r));

  const seen = new Set();
  const byLabel = new Map();
  for (const o of objects) {
    if (!o || !o.kind || o.docker_id == null) continue;
    if (o.label_id) {
      const list = byLabel.get(o.label_id) || [];
      list.push(o);
      byLabel.set(o.label_id, list);
    }
  }

  // 1. Labelled objects: matched by id (never by name), so a rename, a recreate and Unraid's own recreate keep the row.
  for (const [labelId, group] of byLabel) {
    const row = next.get(labelId);
    let original = group[0];
    if (row && row.docker_id) {
      const match = group.find((o) => o.docker_id === row.docker_id);
      if (match) original = match;
    }
    // A second live object with the same id: a separate `conflict` row; the original row is left as it is.
    for (const other of group) {
      if (other === original) continue;
      const id = conflictId(serverId, other);
      next.set(id, newRow(serverId, other, 'conflict', now, {
        id, note: `the same ${other.kind} label id ${labelId} is on more than one live object`,
      }));
      seen.add(id);
    }
    if (!row) {
      next.set(labelId, newRow(serverId, original, 'active', now));
      seen.add(labelId);
      continue;
    }
    // The owner label no longer matches the row: a separate `tampered` row; the original row is not updated by this.
    if (original.owner && row.owner && original.owner !== row.owner) {
      const id = tamperedId(serverId, original);
      next.set(id, newRow(serverId, original, 'tampered', now, {
        id, note: `the owner label changed from ${row.owner} to ${original.owner}`,
      }));
      seen.add(id);
      continue;   // the original row is not seen this scan; it follows the missing-scan rule below
    }
    row.name = original.name;
    row.docker_id = original.docker_id;
    row.image = original.image || null;
    row.stack = original.stack || null;
    row.privileged = original.privileged ? 1 : 0;
    row.risky = original.risky ? 1 : 0;
    row.instance = original.instance || row.instance || null;
    row.status = 'active';
    row.missing_scans = 0;
    row.last_seen = iso(now);
    row.note = null;
    seen.add(row.id);
  }

  // 1b. Tampered objects: a bosun.own.* label that is invalid, incomplete, has a control character or an unexpected key.
  // One `tampered` row per Docker id; it never authorizes anything (a host script refuses the object).
  for (const o of objects) {
    if (!o || !o.kind || o.docker_id == null || !o.tampered) continue;
    const id = tamperedId(serverId, o);
    const row = next.get(id);
    if (row) {
      row.name = String(o.name || '');
      row.docker_id = o.docker_id;
      row.image = o.image || null;
      row.stack = o.stack || null;
      row.missing_scans = 0;
      row.last_seen = iso(now);
      row.status = 'tampered';
      row.note = 'a bosun.own.* label is invalid, incomplete or has an unexpected key';
    } else {
      next.set(id, newRow(serverId, o, 'tampered', now, {
        id, note: 'a bosun.own.* label is invalid, incomplete or has an unexpected key',
      }));
    }
    seen.add(id);
  }

  // 2. Unlabelled objects: one `unowned` row per Docker id; it becomes `gone` when it disappears.
  for (const o of objects) {
    if (!o || !o.kind || o.docker_id == null || o.label_id || o.tampered) continue;
    const id = unownedId(serverId, o);
    const row = next.get(id);
    if (row) {
      row.name = String(o.name || '');
      row.docker_id = o.docker_id;
      row.image = o.image || null;
      row.stack = o.stack || null;
      row.privileged = o.privileged ? 1 : 0;
      row.risky = o.risky ? 1 : 0;
      row.missing_scans = 0;
      row.last_seen = iso(now);
      row.note = o.image_labels ? 'the image carries bosun.own.* labels' : null;
    } else {
      next.set(id, newRow(serverId, o, 'unowned', now, {
        id, ...(o.image_labels ? { note: 'the image carries bosun.own.* labels' } : {}),
      }));
    }
    seen.add(id);
  }
  // A live unowned object keeps the `unowned` status, also when its row was updated above.
  for (const id of seen) {
    const row = next.get(id);
    if (row && id.startsWith('unowned:')) row.status = 'unowned';
  }

  // 3. Rows not seen: unowned ones are `gone`; the rest count missing scans and become `deleted` after three.
  for (const [id, row] of next) {
    if (seen.has(id)) continue;
    if (row.status === 'unowned') { row.status = 'gone'; row.suggestion = null; row.note = null; continue; }
    if (row.status === 'deleted' || row.status === 'gone') continue;
    row.missing_scans = asInt(row.missing_scans) + 1;
    row.status = row.missing_scans >= MISSING_SCANS_TO_DELETE ? 'deleted' : 'missing';
    row.suggestion = null;
  }

  // 4. Re-attach suggestion: containers only, never authoritative. A missing owned row, not privileged/risky, with
  // exactly one live unowned container of the same name + image + stack (itself not privileged/risky), first seen within
  // one scan of the row going missing, and unique from both sides. Otherwise a note says why not.
  const candidates = [...next.values()].filter((r) => r.status === 'unowned' && r.kind === 'container' && !r.privileged && !r.risky);
  const missingContainers = [...next.values()].filter((r) => r.status === 'missing' && r.kind === 'container' && r.owner && !r.privileged && !r.risky);
  const withinOneScan = (c, m) => Date.parse(c.first_seen || 0) >= Date.parse(m.last_seen || 0) - scanIntervalMs;
  const candidatesFor = (m) => candidates.filter((c) => sameFingerprint(m, c) && withinOneScan(c, m));
  const rowsForCandidate = (c) => missingContainers.filter((m) => sameFingerprint(m, c) && withinOneScan(c, m));

  for (const m of missingContainers) {
    const found = candidatesFor(m);
    if (found.length === 0) { m.suggestion = null; continue; }
    if (found.length > 1) { m.suggestion = null; m.note = 'several candidates match'; continue; }
    const candidate = found[0];
    if (rowsForCandidate(candidate).length > 1) { m.suggestion = null; m.note = 'several rows match'; continue; }
    m.suggestion = JSON.stringify({
      candidate: candidate.id, name: candidate.name, image: candidate.image, stack: candidate.stack,
      docker_id: candidate.docker_id, at: iso(now),
      restore_id: m.id, restore_owner: m.owner, restore_instance: m.instance,
      restore_name: m.name, restore_image: m.image, restore_stack: m.stack,
    });
    m.note = null;
  }

  // 5. Prune deleted/gone history older than the retention.
  const removed = [];
  const cutoff = now - Math.max(0, asInt(retentionDays, DEFAULT_RETENTION_DAYS)) * 24 * 60 * 60 * 1000;
  for (const [id, row] of next) {
    if (row.status !== 'deleted' && row.status !== 'gone') continue;
    const last = Date.parse(row.last_seen || row.first_seen || 0);
    if (Number.isFinite(last) && last < cutoff) { removed.push(id); next.delete(id); }
  }

  return { rows: [...next.values()], removed };
}

module.exports = { reconcile, normalizeRow, MISSING_SCANS_TO_DELETE, DEFAULT_SCAN_INTERVAL_MS, DEFAULT_RETENTION_DAYS };
