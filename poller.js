#!/usr/bin/env node
'use strict';

/**
 * Bosun host poller.
 *
 * The only process that collects monitoring data. Designed to be gentle on
 * monitored hosts:
 *  - one persistent SSH connection per host (keepalives, reused across polls);
 *  - one exec per poll running a batched, read-only script at nice 19 /
 *    ionice idle (PowerShell at BelowNormal on Windows);
 *  - probes are tiered: cheap counters every poll, disks every
 *    minute, services/OS facts every few minutes;
 *  - CPU% and network rates come from counter deltas between polls, so
 *    nothing sleeps on the host;
 *  - failures back off exponentially (up to 5 minutes, or 1 minute for a host that
 *    was polled successfully in the last 30 minutes) and drop the
 *    connection; a host is marked offline after 2 consecutive failures.
 *
 * Results go to rqlite in one transaction per poll: latest snapshots per
 * section (host_snapshots), raw metric samples, and incrementally maintained
 * 5m/1h rollups. In a cluster only the raft leader polls.
 *
 * Environment:
 *   RQLITE_HOST          rqlite address (default 127.0.0.1:4001)
 *   MASTER_KEY           decrypts stored SSH keys (env, else the data-volume secrets file)
 *   POLLER_HEALTH_PORT   health endpoint port (default 3003)
 *   POLLER_MAX_PARALLEL  hosts polled concurrently (default 8)
 */

const http = require('http');
const crypto = require('crypto');
const { findAdapter, getAdapter } = require('./src/lib/os/registry');
const { COLLECTION_MODE_KEY, DEFAULT_COLLECTION_MODE, parseCollectionMode } = require('./src/lib/os/collection-mode');
const { compareSnapshots, ShadowLogLimiter, firstShadowProbes } = require('./src/lib/os/shadow');
const { startInstalledRefresh } = require('./src/lib/os/db-source');
const ssh = require('./src/lib/collect/ssh');
const store = require('./src/lib/collect/store');
const alerts = require('./src/lib/collect/alerts');
const serverStatus = require('./src/lib/collect/server-status');
const ntfy = require('./src/lib/notifications/ntfy');
const mailer = require('./src/lib/collect/mailer');
const packages = require('./src/lib/collect/packages');
const packageState = require('./src/lib/collect/package-state');
const ownershipScan = require('./src/lib/widgets/ownership/scan');
const { reconcile: reconcileOwnership } = require('./src/lib/widgets/ownership/reconcile');
const { orphanPlan } = require('./src/lib/widgets/ownership/orphans');
const registryRun = require('./src/lib/collect/registry-run');
const { extractMetrics, shapeData } = require('./src/lib/widgets/runtime/data');

const RQLITE_HOST = process.env.RQLITE_HOST || '127.0.0.1:4001';
const { getMasterKey, rqliteAuthHeaders } = require('./src/lib/secrets');
const HEALTH_PORT = parseInt(process.env.POLLER_HEALTH_PORT, 10) || 3003;
const MAX_PARALLEL = parseInt(process.env.POLLER_MAX_PARALLEL, 10) || 8;
const TICK_MS = 1000;
const LEADER_CHECK_MS = 3000;
// rqlite node id: UI cluster settings over NODE_NAME (same as the rqlite start script).
const clusterConfig = require('./src/lib/cluster/config');
const nodeName = () => clusterConfig.effectiveClusterConfig().node_id;
const MIN_INTERVAL_SEC = 5;
const MAX_BACKOFF_MS = 5 * 60 * 1000;
// A host that was polled successfully a moment ago is most likely rebooting or briefly unreachable, not gone: retry it
// at least every minute, so it is picked up soon after it is back. The 5 minute ceiling applies to hosts that have been
// failing for longer than the window (or never answered since this process started).
const RECENT_ONLINE_WINDOW_MS = 30 * 60 * 1000;
const RECENT_BACKOFF_CAP_MS = 60 * 1000;

/**
 * How long to wait before retrying a failed poll: the interval doubled per consecutive failure (at most 64 times the
 * interval), capped at 5 minutes, or at 1 minute while the host's last successful poll is within the last 30 minutes
 * (never below the host's own interval, so a slow-polled host is not retried faster than it is normally polled).
 * @param {number} intervalMs the host's poll interval
 * @param {number} failures consecutive failures including this one
 * @param {number|null} lastOkAt epoch ms of the last successful poll, or null
 * @param {number} [now]
 */
/**
 * Epoch ms of a `servers.last_seen` value (SQLite CURRENT_TIMESTAMP is UTC 'YYYY-MM-DD HH:MM:SS'; rqlite may return it as
 * ISO text with a Z), or null when it is empty or unreadable. A time in the future is clamped to now.
 */
function parseLastSeen(value, now = Date.now()) {
  if (typeof value !== 'string' || !value.trim()) return null;
  const text = value.trim();
  const iso = /^\d{4}-\d{2}-\d{2} \d/.test(text) ? text.replace(' ', 'T') : text;
  const ms = Date.parse(/(Z|[+-]\d{2}:?\d{2})$/.test(iso) ? iso : `${iso}Z`);
  return Number.isFinite(ms) ? Math.min(ms, now) : null;
}

function backoffMs(intervalMs, failures, lastOkAt, now = Date.now()) {
  const recent = typeof lastOkAt === 'number' && now - lastOkAt <= RECENT_ONLINE_WINDOW_MS;
  const cap = recent ? Math.min(MAX_BACKOFF_MS, Math.max(RECENT_BACKOFF_CAP_MS, intervalMs)) : MAX_BACKOFF_MS;
  return Math.min(cap, intervalMs * 2 ** Math.min(failures, 6));
}

const log = (...a) => console.log('[Poller]', ...a);
const warn = (...a) => console.warn('[Poller]', ...a);

// --------------------------------------------------------- collection mode ---

/** Current `os.collection_mode` (default legacy). Re-read when servers reload, at most every 15 s. */
let collectionMode = DEFAULT_COLLECTION_MODE;
let collectionModeAt = 0;
let unknownCollectionMode = null;
const shadowLimiter = new ShadowLogLimiter({ maxLines: 5, windowMs: 10 * 60 * 1000 });

function getCollectionMode() {
  return collectionMode;
}

/** Set the cached mode from a stored value (used by the refresh and by tests). */
function setCollectionMode(value) {
  collectionMode = parseCollectionMode(value).mode;
  return collectionMode;
}

async function refreshCollectionMode(now = Date.now()) {
  if (now - collectionModeAt < 15000) return collectionMode;
  collectionModeAt = now;
  try {
    const rows = await query('SELECT value FROM app_config WHERE key = ?', [COLLECTION_MODE_KEY]);
    const parsed = parseCollectionMode(rows[0] && rows[0].value);
    if (parsed.unknown && parsed.value !== unknownCollectionMode) {
      unknownCollectionMode = parsed.value;
      warn(`unknown ${COLLECTION_MODE_KEY} "${parsed.value}"; using legacy collection`);
    }
    setCollectionMode(parsed.mode);
  } catch (err) {
    warn('collection mode read failed:', err.message);
  }
  return collectionMode;
}

/** The error text for a host whose platform is not an installed OS package, or null when it is. */
function unknownPlatformError(platform) {
  return findAdapter(platform) ? null : `Unknown platform "${platform}": install its OS package`;
}

/** The status update that marks such a host offline without touching a connection. */
function unknownPlatformStatement(id, platform) {
  return { sql: 'UPDATE servers SET is_online = 0, last_error = ? WHERE id = ?', params: [unknownPlatformError(platform), id] };
}

// ---------------------------------------------------------------- rqlite ---

async function rq(path, body, timeoutMs = 15000) {
  const res = await fetch(`http://${RQLITE_HOST}${path}`, {
    method: body ? 'POST' : 'GET',
    headers: body ? { ...rqliteAuthHeaders(), 'Content-Type': 'application/json' } : rqliteAuthHeaders(),
    body: body ? JSON.stringify(body) : undefined,
    signal: AbortSignal.timeout(timeoutMs),
  });
  if (!res.ok) throw new Error(`rqlite ${path} -> HTTP ${res.status}`);
  return res.json();
}

async function query(sql, params = []) {
  const json = await rq('/db/query', [[sql, ...params]]);
  const r = json.results && json.results[0];
  if (!r || r.error) throw new Error(`query failed: ${(r && r.error) || 'no result'}`);
  const cols = r.columns || [];
  return (r.values || []).map(row => Object.fromEntries(cols.map((c, i) => [c, row[i]])));
}

async function executeBatch(statements) {
  if (!statements.length) return [];
  const json = await rq('/db/execute?transaction', statements.map(s => [s.sql, ...(s.params || [])]), 30000);
  const bad = (json.results || []).find(r => r && r.error);
  if (json.error || bad) throw new Error(`execute failed: ${json.error || bad.error}`);
  return json.results || [];
}

/** One notification row written straight to the table (the poller cannot import the TypeScript notify helper). */
function notificationStatement(n) {
  return {
    sql: `INSERT OR IGNORE INTO notifications (id, server_id, severity, title, message, delivered_via, kind, link, dedupe_key, audience, data)
          VALUES (?, ?, ?, ?, ?, '["in_app"]', ?, ?, ?, ?, ?)`,
    params: [
      crypto.randomUUID(), n.serverId || null, n.severity, String(n.title || '').slice(0, 200), String(n.message || '').slice(0, 2000),
      n.kind, n.link || null, n.dedupeKey || null, n.audience || null, n.data ? JSON.stringify(n.data) : null,
    ],
  };
}

/** The display name of a principal id (`apikey:<id>` or a user id), for the ownership report's owner_name column. */
async function ownerNameMap(owners) {
  const map = {};
  for (const id of new Set(owners)) {
    if (String(id).startsWith('apikey:')) {
      const rows = await query('SELECT name FROM api_keys WHERE id = ?', [String(id).slice(7)]);
      if (rows.length) map[id] = rows[0].name;
    } else {
      const rows = await query('SELECT username, display_name FROM users WHERE id = ?', [id]);
      if (rows.length) map[id] = rows[0].display_name || rows[0].username;
    }
  }
  return map;
}

/** rqlite wrappers for the shared registry budget (registry-run.js expects {values} and rows_affected). */
async function budgetQuery(sql, params = []) {
  const json = await rq('/db/query', [[sql, ...params]]);
  const r = json.results && json.results[0];
  if (!r || r.error) throw new Error(`query failed: ${(r && r.error) || 'no result'}`);
  return { values: r.values || [] };
}

async function budgetExecute(sql, params = []) {
  const json = await rq('/db/execute', [[sql, ...params]], 30000);
  const r = json.results && json.results[0];
  if (json.error || (r && r.error)) throw new Error(`execute failed: ${json.error || r.error}`);
  return { rows_affected: r && r.rows_affected != null ? r.rows_affected : 1 };
}

async function isLeader() {
  const status = await rq('/status');
  const store_ = status.store || {};
  const raft = store_.raft || {};
  // Only the raft leader polls. Anything unexpected counts as "not leader",
  // so two nodes never poll at the same time.
  return raft.state === 'Leader';
}

async function schemaReady() {
  try {
    const rows = await query('SELECT MAX(version) AS v FROM schema_migrations');
    return Number(rows[0] && rows[0].v) >= 1;
  } catch {
    return false;
  }
}

/**
 * A join started from the setup page leaves a marker (cluster.json join_started_at) that lets the unauthenticated
 * setup page retry or cancel it. Clear it here, on every node, as soon as the join has visibly worked (more than one
 * voter and the cluster's users are readable), so it never outlives the join just because nobody opened the UI.
 */
async function clearFinishedJoin() {
  if (!clusterConfig.readClusterFile().join_started_at) return;
  const users = await query('SELECT COUNT(*) AS n FROM users');
  if (!(Number(users[0] && users[0].n) > 0)) return;
  const json = await rq('/nodes?nonvoters&ver=2&timeout=2s');
  const list = Array.isArray(json && json.nodes) ? json.nodes : Object.values(json || {});
  if (list.filter(n => n && n.voter !== false).length > 1) {
    clusterConfig.writeClusterFile({ join_started_at: null });
    log('the cluster join has completed; cleared the setup-page join marker');
  }
}

async function readRetention() {
  const cfg = { rawHours: 48, rollup5mDays: 30, rollup1hDays: 400 };
  try {
    const rows = await query("SELECT key, value FROM app_config WHERE key LIKE 'metrics.%'");
    for (const { key, value } of rows) {
      const n = Number(value);
      if (!Number.isFinite(n) || n <= 0) continue;
      if (key === 'metrics.raw_retention_hours') cfg.rawHours = n;
      if (key === 'metrics.rollup_5m_retention_days') cfg.rollup5mDays = n;
      if (key === 'metrics.rollup_1h_retention_days') cfg.rollup1hDays = n;
    }
  } catch (err) {
    warn('retention config read failed:', err.message);
  }
  return cfg;
}

// ------------------------------------------------------------ host agent ---

class HostAgent {
  constructor(row) {
    this.id = row.id;
    this.update(row);
    this.client = null;
    this.connecting = null;
    this.state = null; // counters from the previous poll
    this.shadowState = null; // counters from the previous shadow (package-path) poll
    this.shadowPolls = 0;
    this.shadowDiffs = 0;
    this.lastShadowDiff = null;
    this.lastShadowError = null;
    this.hashes = new Map();
    this.tierLast = {};
    this.started = Date.now();
    this.nextDue = Date.now();
    this.failures = 0;
    // Offline bookkeeping: when the 2-failure rule last tripped, and whether the 2-minute notice has gone out.
    // A never-polled server (is_online 0, no last_seen) is not an outage yet.
    this.offlineSince = Number(row.is_online) === 0 && row.last_seen ? Date.now() : null;
    this.offlineNotified = false;
    this.busy = false;
    this.lastPollAt = null;
    /**
     * Epoch ms of the last successful poll; decides how fast a failing host is retried. Seeded from servers.last_seen
     * (written by whichever node polled last) so the 30-minute window survives a poller restart or a leader change.
     */
    this.lastOkAt = parseLastSeen(row.last_seen);
    this.lastDurationMs = null;
    this.lastError = null;
    this.polls = 0;
  }

  update(row) {
    const changed = this.row && ['hostname', 'ssh_port', 'ssh_user', 'ssh_key_id', 'shell_user', 'shell_key_id', 'platform', 'host_key_fingerprint']
      .some(k => this.row[k] !== row[k]);
    this.row = row;
    if (changed) {
      log(`${row.name}: connection settings changed, reconnecting`);
      this.close();
      this.state = null;
      this.shadowState = null;
      // The cached state held what the slow tier read (CPU model, core count, services), so that tier has to run again
      // on the next poll; otherwise the host reports `Unknown` for minutes (5 on Linux, 15 on Windows) after a re-provision.
      this.tierLast = {};
    }
  }

  get platform() {
    return this.row.platform || 'linux';
  }

  get intervalMs() {
    const adapter = findAdapter(this.platform);
    const def = adapter ? adapter.defaultPollIntervalSec : 15;
    return Math.max(MIN_INTERVAL_SEC, Number(this.row.poll_interval_sec) || def) * 1000;
  }

  close() {
    // A connect still in flight sees the new generation and drops its client instead of keeping it.
    this.generation = (this.generation || 0) + 1;
    if (this.client) {
      try { this.client.end(); } catch { /* ignore */ }
    }
    this.client = null;
    this.connecting = null;
    if (this.shellClient) {
      try { this.shellClient.end(); } catch { /* ignore */ }
    }
    this.shellClient = null;
    this.shellVerifiedAt = 0;
  }

  async ensureConnected() {
    if (this.client) return this.client;
    if (this.connecting) return this.connecting;
    const gen = this.generation || 0;
    this.connecting = (async () => {
      if (!this.row.ssh_key_id) throw new Error('no SSH key assigned');
      const keys = await query('SELECT private_key_enc, passphrase_enc FROM ssh_keys WHERE id = ?', [this.row.ssh_key_id]);
      if (!keys.length) throw new Error('SSH key not found');
      const privateKey = ssh.decryptSecret(keys[0].private_key_enc, getMasterKey());
      const passphrase = keys[0].passphrase_enc ? ssh.decryptSecret(keys[0].passphrase_enc, getMasterKey()) : undefined;
      const client = await ssh.connect({
        host: this.row.hostname,
        port: this.row.ssh_port || 22,
        username: this.row.ssh_user,
        privateKey,
        passphrase,
        expectedFingerprint: this.row.host_key_fingerprint || undefined,
        onNewFingerprint: (fp) => {
          this.row.host_key_fingerprint = fp;
          executeBatch([{ sql: 'UPDATE servers SET host_key_fingerprint = ? WHERE id = ? AND host_key_fingerprint IS NULL', params: [fp, this.id] }])
            .catch(err => warn(`${this.row.name}: storing host key failed:`, err.message));
        },
      });
      if ((this.generation || 0) !== gen) {
        try { client.end(); } catch { /* ignore */ }
        throw new Error('closed while connecting (settings changed or no longer the leader)');
      }
      client.on('close', () => {
        if (this.client === client) {
          log(`${this.row.name}: connection closed`);
          this.client = null;
        }
      });
      client.on('error', (err) => warn(`${this.row.name}: connection error:`, err.message));
      this.client = client;
      log(`${this.row.name}: connected (${this.platform})`);
      return client;
    })();
    try {
      return await this.connecting;
    } finally {
      this.connecting = null;
    }
  }

  // ---- package widgets ------------------------------------------------------

  /** Collectors for the package widgets that have an instance on this server (list cached for 30 s unless forced). */
  async packageCollectors(force) {
    const now = Date.now();
    if (!force && this.pkgListAt && now - this.pkgListAt < 30000) return this.pkgList;
    const rows = await query(
      'SELECT c.type AS type, c.package_id AS package_id, c.spec AS spec, p.files AS files, w.id AS widget_id, w.config AS config FROM widgets w ' +
      'JOIN custom_widgets c ON c.type = w.widget_type JOIN widget_packages p ON p.id = c.package_id ' +
      'WHERE w.server_id = ? AND c.spec IS NOT NULL AND c.enabled = 1 ORDER BY w.id', [this.id]);
    this.pkgList = packages.collectorsFrom(rows);
    this.pkgProbes = packageState.stateProbesFrom(rows);
    this.pkgTrackers = packages.snapshotTrackersFrom(rows);
    this.pkgOwnership = ownershipScan.scannersFrom(rows);
    this.pkgListAt = now;
    return this.pkgList;
  }

  /**
   * A connection as the host's non-admin shell account, for package widgets that ask for it. It is proven
   * unprivileged by logging in as it (not an administrator, no sudo or Docker, ...) when it is opened and
   * again every 5 minutes; anything that fails that check is refused, never run as an administrator.
   */
  /**
   * exec() with the no-reply retry: when the server never answered the exec request and the stdin the
   * command needs was never sent, the command provably did not run, so it is re-run once on a NEW
   * connection (the stall is per connection: sshd suspends that channel, and ending it makes sshd tear
   * the waiting child down). Anything else is returned or thrown as is.
   */
  async execOn(client, command, opts) {
    const wasShell = client === this.shellClient;
    return ssh.execRetrying(client, command, opts, async () => {
      this.close();
      return wasShell ? this.ensureShellClient() : this.ensureConnected();
    });
  }

  async ensureShellClient() {
    if (!this.row.shell_user || !this.row.shell_key_id) throw new Error('this server has no non-admin account (re-provision it)');
    if (!this.shellClient) {
      // The main connection pins the host key first; never connect this account to an unpinned host.
      if (!this.row.host_key_fingerprint) throw new Error('the host key is not pinned yet');
      const gen = this.generation || 0;
      const keys = await query('SELECT private_key_enc, passphrase_enc FROM ssh_keys WHERE id = ?', [this.row.shell_key_id]);
      if (!keys.length) throw new Error('the non-admin account key was not found');
      const client = await ssh.connect({
        host: this.row.hostname,
        port: this.row.ssh_port || 22,
        username: this.row.shell_user,
        privateKey: ssh.decryptSecret(keys[0].private_key_enc, getMasterKey()),
        passphrase: keys[0].passphrase_enc ? ssh.decryptSecret(keys[0].passphrase_enc, getMasterKey()) : undefined,
        expectedFingerprint: this.row.host_key_fingerprint,
      });
      if ((this.generation || 0) !== gen) {
        try { client.end(); } catch { /* ignore */ }
        throw new Error('closed while connecting');
      }
      client.on('close', () => { if (this.shellClient === client) { this.shellClient = null; this.shellVerifiedAt = 0; } });
      client.on('error', (err) => warn(`${this.row.name}: non-admin connection error:`, err.message));
      this.shellClient = client;
      this.shellVerifiedAt = 0;
    }
    if (Date.now() - (this.shellVerifiedAt || 0) > 5 * 60 * 1000) {
      const adapter = getAdapter(this.platform);
      // A Windows script travels on stdin, never on the command line (see collect/windows execScript).
      const verify = adapter.shellVerify.invocation();
      const r = await this.execOn(this.shellClient, verify.command, { stdin: verify.stdin, timeoutMs: 30000 });
      const v = adapter.shellVerify.parse(r.stdout, this.row.shell_user);
      if (!v.ok) {
        try { this.shellClient.end(); } catch { /* ignore */ }
        this.shellClient = null;
        throw new Error(`the non-admin account is not safe to use: ${v.problems.join('; ')}`);
      }
      this.shellVerifiedAt = Date.now();
    }
    return this.shellClient;
  }

  /**
   * Run the package widgets' data commands that are due and store each result as host snapshot section
   * `pkg:<type>` ({ok, data} or {ok:false, error}). In the background on the open connection: it never delays
   * or fails the regular poll or the host's online status.
   */
  /**
   * One ownership scan per package type that declares `spec.ownership`, on its interval. The result is reconciled with the
   * `owned_objects` rows for this server. A scan and its guard are separate: the label on the object is what a host script
   * checks, and a row written here (or a suggestion) never changes an authorization decision.
   */
  async collectOwnership(client, force, now) {
    const scanners = this.pkgOwnership || [];
    if (!scanners.length) return;
    this.ownLast = this.ownLast || {};
    for (const s of scanners) {
      if (!ownershipScan.isDue(s, this.ownLast[s.type], now, force)) continue;
      this.ownLast[s.type] = now;
      // Like a collector, the scan script's `as` decides the account: the Docker labels are read as the privileged service
      // account, which is the only one with Docker access on a split-user host.
      const exec = async (command, opts) => {
        const conn = s.script.as === 'shell' ? await this.ensureShellClient() : client;
        return this.execOn(conn, command, { timeoutMs: opts.timeoutMs, stdin: opts.stdin });
      };
      const result = await ownershipScan.runScan(s, this.platform, exec);
      if (!result.ok) { warn(`${this.row.name}: ${s.type} ownership scan: ${result.error}`); continue; }
      try { await this.storeOwnership(result.objects, now, s, exec); } catch (err) { warn(`${this.row.name}: ${s.type} ownership reconcile: ${err.message}`); }
    }
  }

  async storeOwnership(objects, now, scanner, exec) {
    const rows = await query('SELECT * FROM owned_objects WHERE server_id = ?', [this.id]);
    const out = reconcileOwnership({ rows, objects, now, serverId: this.id });
    const names = await ownerNameMap(out.rows.map(r => r.owner).filter(Boolean));
    const statements = [];
    for (const r of out.rows) {
      const ownerName = r.owner ? (names[r.owner] || null) : null;
      statements.push({
        sql: `INSERT INTO owned_objects (id, server_id, kind, name, owner, owner_name, instance, status, image, stack, privileged, risky, docker_id, first_seen, last_seen, missing_scans, note, suggestion, orphan)
              VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
              ON CONFLICT(id) DO UPDATE SET server_id = excluded.server_id, kind = excluded.kind, name = excluded.name, owner = excluded.owner,
                owner_name = excluded.owner_name, instance = excluded.instance, status = excluded.status, image = excluded.image, stack = excluded.stack,
                privileged = excluded.privileged, risky = excluded.risky, docker_id = excluded.docker_id, last_seen = excluded.last_seen,
                missing_scans = excluded.missing_scans, note = excluded.note, suggestion = excluded.suggestion, orphan = excluded.orphan`,
        params: [r.id, r.server_id, r.kind, r.name, r.owner, ownerName, r.instance, r.status, r.image, r.stack, r.privileged, r.risky, r.docker_id, r.first_seen, r.last_seen, r.missing_scans, r.note, r.suggestion, r.orphan],
      });
    }
    for (const id of out.removed) statements.push({ sql: 'DELETE FROM owned_objects WHERE id = ? AND server_id = ?', params: [id, this.id] });
    for (let i = 0; i < statements.length; i += 200) await executeBatch(statements.slice(i, i + 200));
    await this.sweepOrphans(scanner, now, exec);
  }

  /** A predicate over principal ids: a user id exists while its `users` row does; an `apikey:<id>` while its key and
   *  (when it records one) its creator user exist. */
  async principalExistsMap(owners) {
    const alive = new Set();
    for (const owner of new Set(owners.filter(Boolean))) {
      if (String(owner).startsWith('apikey:')) {
        const rows = await query(
          'SELECT k.id AS id, k.created_by AS created_by, u.id AS uid FROM api_keys k LEFT JOIN users u ON u.id = k.created_by WHERE k.id = ?',
          [String(owner).slice(7)]);
        if (rows.length && (!rows[0].created_by || rows[0].uid)) alive.add(owner);
      } else {
        const rows = await query('SELECT id FROM users WHERE id = ?', [owner]);
        if (rows.length) alive.add(owner);
      }
    }
    return (owner) => alive.has(owner);
  }

  /**
   * The opt-in orphan sweep (the widget config `orphan_policy` = off | report | remove, `grace_hours`, default off and 24).
   * It selects rows whose owner principal is gone and which are not privileged or risky, and either marks them or removes
   * them through the package's ownership remove script. Every removal is audited with `deleted_own` and `orphan`.
   */
  async sweepOrphans(scanner, now, exec) {
    const config = scanner.config && typeof scanner.config === 'object' ? scanner.config : {};
    const policy = String(config.orphan_policy ?? config.orphanPolicy ?? 'off').trim().toLowerCase();
    if (policy !== 'report' && policy !== 'remove') return;
    const rows = await query(
      "SELECT * FROM owned_objects WHERE server_id = ? AND owner IS NOT NULL AND status IN ('active', 'missing')", [this.id]);
    if (!rows.length) {
      warn(`${this.row.name}: ${scanner.type} orphan sweep: no candidate rows (policy ${policy})`);
      return;
    }
    const exists = await this.principalExistsMap(rows.map(r => r.owner));
    const rawGrace = config.grace_hours ?? config.graceHours;
    const configured = rawGrace === undefined || rawGrace === null || rawGrace === '' ? 24 : Number(rawGrace);
    const graceHours = Number.isFinite(configured) && configured >= 0 ? configured : 24;
    const plan = orphanPlan(rows, { now, graceHours, exists, policy });
    const candidates = plan.report.length + plan.remove.length;
    if (!candidates) {
      warn(`${this.row.name}: ${scanner.type} orphan sweep: no candidates (policy ${policy}, grace ${graceHours}h)`);
      return;
    }
    log(`${this.row.name}: ${scanner.type} orphan sweep: ${candidates} candidate(s) (policy ${policy})`);
    if (policy === 'report') {
      await executeBatch(plan.report.map((row) => ({
        sql: "UPDATE owned_objects SET orphan = 1, note = 'orphan: the owner no longer exists' WHERE id = ? AND server_id = ?",
        params: [row.id, this.id],
      })));
      return;
    }
    if (!scanner.remove) {
      warn(`${this.row.name}: ${scanner.type} orphan sweep: policy is remove but the package has no ownership remove script; ${plan.remove.length} candidate(s) left in place`);
      await executeBatch(plan.remove.map((row) => ({
        sql: 'UPDATE owned_objects SET orphan = 1, note = ? WHERE id = ? AND server_id = ?',
        params: ['orphan: removal unavailable: the package has no ownership remove script', row.id, this.id],
      })));
      return;
    }
    const statements = [];
    for (const row of plan.remove) {
      let result;
      try {
        result = await ownershipScan.runRemove(scanner, this.platform, exec, {
          kind: row.kind, name: row.name, owner: row.owner, id: row.id,
        });
      } catch (err) {
        result = { ok: false, error: String((err && err.message) || err) };
      }
      if (result.ok) {
        statements.push({
          sql: "UPDATE owned_objects SET orphan = 1, note = 'orphan: removed' WHERE id = ? AND server_id = ?",
          params: [row.id, this.id],
        });
        statements.push({
          sql: 'INSERT INTO audit_log (id, user_id, server_id, action, category, details, status) VALUES (?, ?, ?, ?, ?, ?, ?)',
          params: [crypto.randomUUID(), null, this.id, 'ownership.orphan_remove', 'widgets',
            JSON.stringify({ deleted_own: true, orphan: true, kind: row.kind, name: row.name, owner: row.owner, label_id: row.id }).slice(0, 900), 'success'],
        });
        log(`${this.row.name}: orphan sweep removed ${row.kind} ${row.name}`);
      } else {
        const error = String(result.error || 'the removal failed').slice(0, 200);
        warn(`${this.row.name}: orphan sweep could not remove ${row.kind} ${row.name}: ${error}`);
        statements.push({
          sql: 'UPDATE owned_objects SET orphan = 1, note = ? WHERE id = ? AND server_id = ?',
          params: [`orphan: removal failed: ${error}`, row.id, this.id],
        });
      }
    }
    await executeBatch(statements);
  }

  collectPackages(client, force) {
    if (this.pkgRunning) {
      // A forced request (a refresh or a restart) must not be lost because a collection was already running.
      if (force) this.pkgForce = true;
      return;
    }
    this.pkgRunning = true;
    (async () => {
      const collectors = await this.packageCollectors(force);
      this.pkgLast = this.pkgLast || {};
      const now = Date.now();
      this.pkgSeen = this.pkgSeen || {};
      for (const c of collectors) {
        const key = c.key || c.type;
        if (this.pkgSeen[key] === undefined) this.pkgSeen[key] = now;
        if (!packages.isDue(c, this.pkgLast[key], now, force, this.pkgSeen[key])) continue;
        this.pkgLast[key] = now;
        // A collector whose `when` does not hold for this widget instance runs nothing on the host. The widget gets an
        // explicit "not collected" answer, so it shows the package's empty state instead of waiting for data forever.
        if (!packages.applies(c, this.row)) {
          await executeBatch([{
            sql: 'INSERT INTO host_snapshots (server_id, section, data, data_hash, collected_at) VALUES (?, ?, ?, ?, ?) ' +
              'ON CONFLICT(server_id, section) DO UPDATE SET data = excluded.data, data_hash = excluded.data_hash, collected_at = excluded.collected_at',
            params: [this.id, packages.sectionFor(c.type, c.instanceId), JSON.stringify(packages.notCollected()), null, Date.now()],
          }]);
          continue;
        }
        const exec = async (command, opts) => {
          const conn = c.as === 'shell' ? await this.ensureShellClient() : client;
          return this.execOn(conn, command, { timeoutMs: opts.timeoutMs, stdin: opts.stdin });
        };
        const result = await packages.runCollector(c, this.platform, exec);
        const json = JSON.stringify(result);
        await executeBatch([{
          sql: 'INSERT INTO host_snapshots (server_id, section, data, data_hash, collected_at) VALUES (?, ?, ?, ?, ?) ' +
            'ON CONFLICT(server_id, section) DO UPDATE SET data = excluded.data, data_hash = excluded.data_hash, collected_at = excluded.collected_at',
          params: [this.id, packages.sectionFor(c.type, c.instanceId), json, null, Date.now()],
        }]);
        const tracked = packages.metricsOf(c, result);
        if (Object.keys(tracked).length) await executeBatch(store.metricStatements(this.id, tracked, Date.now()));
        if (!result.ok) warn(`${this.row.name}: ${c.type}: ${result.error}`);
      }
      // State probes of version 2 packages: what a widget needs to know about this host, stored as `pkg:<type>:state`.
      this.probeLast = this.probeLast || {};
      for (const p of this.pkgProbes || []) {
        const probeKey = p.key || p.type;
        const skey = `state:${probeKey}`;
        if (this.pkgSeen[skey] === undefined) this.pkgSeen[skey] = now;
        if (!packageState.isStateDue(p, this.probeLast[probeKey], this.pkgSeen[skey], now, force)) continue;
        this.probeLast[probeKey] = now;
        // Same as a collector: a probe whose `when` does not hold runs nothing on the host.
        if (!packageState.probeApplies(p, this.row)) {
          await executeBatch([{
            sql: 'INSERT INTO host_snapshots (server_id, section, data, data_hash, collected_at) VALUES (?, ?, ?, ?, ?) ' +
              'ON CONFLICT(server_id, section) DO UPDATE SET data = excluded.data, data_hash = excluded.data_hash, collected_at = excluded.collected_at',
            params: [this.id, packageState.stateSectionFor(p.type, p.instanceId), JSON.stringify(packages.notCollected()), null, Date.now()],
          }]);
          continue;
        }
        const exec = async (command, opts) => {
          const conn = p.script.as === 'shell' ? await this.ensureShellClient() : client;
          return this.execOn(conn, command, { timeoutMs: opts.timeoutMs, stdin: opts.stdin });
        };
        let result;
        if (p.runtime === 'registry') {
          // The host only reports what Docker knows locally; Bosun asks the registry itself, with the login decrypted
          // here and never sent to the host.
          const probe = await packageState.runStateProbe(p, this.platform, exec, {}, undefined, { captureStdout: true });
          result = probe;
          if (probe.ok && probe.stdout) {
            const local = registryRun.parseLocalImageRows(probe.stdout);
            if (local) {
              try {
                const checked = await registryRun.checkRegistryImages({
                  query: budgetQuery, execute: budgetExecute, packageId: p.packageId, serverId: this.id,
                  cacheSec: p.cacheSec, local, now: Math.floor(Date.now() / 1000),
                  decrypt: (enc) => ssh.decryptSecret(enc, getMasterKey()),
                });
                const data = probe.data && typeof probe.data === 'object' ? probe.data : {};
                const docker = data.docker && typeof data.docker === 'object' ? data.docker : {};
                docker.updates = checked.summary.available;
                docker.updates_checked = checked.summary.checked;
                docker.updates_unknown = checked.summary.unknown;
                docker.updates_needs_login = checked.summary.needs_login;
                docker.updates_rate_limited = checked.summary.rate_limited;
                docker.updates_rate_limited_at = checked.summary.rate_limited_at;
                docker.updates_skipped = checked.summary.skipped;
                data.docker = docker;
                probe.data = data;
              } catch (err) {
                warn(`${this.row.name}: ${p.type} registry check failed: ${err.message}`);
              }
            }
          }
          delete result.stdout;
        } else {
          result = await packageState.runStateProbe(p, this.platform, exec);
        }
        await executeBatch([{
          sql: 'INSERT INTO host_snapshots (server_id, section, data, data_hash, collected_at) VALUES (?, ?, ?, ?, ?) ' +
            'ON CONFLICT(server_id, section) DO UPDATE SET data = excluded.data, data_hash = excluded.data_hash, collected_at = excluded.collected_at',
          params: [this.id, packageState.stateSectionFor(p.type, p.instanceId), JSON.stringify(result), null, Date.now()],
        }]);
        if (!result.ok) warn(`${this.row.name}: ${p.type} state: ${result.error}`);
      }
      // Statistics computed from the stored sections of snapshot-sourced widgets.
      for (const t of this.pkgTrackers || []) {
        const rows = await query('SELECT data FROM host_snapshots WHERE server_id = ? AND section = ?', [this.id, t.section]);
        if (!rows.length) continue;
        let parsed = null;
        try { parsed = JSON.parse(rows[0].data); } catch { continue; }
        const tracked = extractMetrics(t.metrics, shapeData(t, parsed));
        if (Object.keys(tracked).length) await executeBatch(store.metricStatements(this.id, tracked, Date.now()));
      }
      // Ownership scans of the packages that declare one (`spec.ownership`). The leader only, like the rest of this.
      await this.collectOwnership(client, force, now);
    })()
      .catch(err => warn(`${this.row.name}: package widget collection failed: ${err.message}`))
      .finally(() => {
        this.pkgRunning = false;
        if (this.pkgForce) { this.pkgForce = false; this.collectPackages(client, true); }
      });
  }

  /** Probes due this poll; marks their tiers as run. */
  dueProbes(now, forceAll) {
    const probes = [];
    for (const tier of getAdapter(this.platform).collector.tiers) {
      const last = this.tierLast[tier.name];
      let due;
      // Forced/initial polls refresh everything except tiers with an initial delay, which keep their own schedule.
      if (tier.periodMs === 0 || (forceAll && !tier.initialDelayMs)) due = true;
      else if (last === undefined) due = now - this.started >= (tier.initialDelayMs || 0);
      else due = now - last >= tier.periodMs;
      if (due) {
        probes.push(...tier.probes);
        this.tierLast[tier.name] = now;
      }
    }
    return probes;
  }

  async poll({ forceAll = false } = {}) {
    this.busy = true;
    const started = Date.now();
    const gen0 = this.generation || 0;
    try {
      const problem = unknownPlatformError(this.platform);
      if (problem) {
        // Not polled until an OS package with this id is installed; the next server reload retries, so installing it
        // later heals the host without a poller restart.
        this.lastError = problem;
        this.nextDue = Date.now() + Math.min(this.intervalMs, 60_000);
        if (leader) await executeBatch([unknownPlatformStatement(this.id, this.platform)]).catch(e => warn('status update failed:', e.message));
        return;
      }
      const adapter = getAdapter(this.platform);
      const client = await this.ensureConnected();
      // First poll after (re)connecting collects everything so widgets fill in.
      const probes = this.dueProbes(started, forceAll || this.polls === 0);
      // legacy is the default; package uses the package probe file and normalizer. A package with no legacy path
      // (a third-party OS) always collects through its package.
      const mode = getCollectionMode();
      const legacy = adapter.collector.legacy;
      const usePackage = mode === 'package' || !legacy;
      const path = usePackage ? adapter.collector : legacy;
      // Linux sends the script on stdin as well; only the command line differs.
      const inv = path.buildInvocation(probes);
      const r = await this.execOn(client, inv.command, { stdin: inv.stdin, timeoutMs: 45000 });
      if (r.timedOut) throw new Error(`collection timed out after ${r.durationMs} ms`);
      const raw = path.splitSections(r.stdout);
      if (!Object.keys(raw).length) {
        throw new Error(`no output from collector (exit ${r.exitCode}): ${(r.stderr || '').trim().slice(0, 200)}`);
      }
      const snap = path.buildSnapshot(raw, this.state, Date.now());
      this.state = snap.state;
      const shadow = mode === 'shadow' && !!legacy;

      // The OS the probes report may be another installed package (FreeBSD hosts answer `freebsd`); a host with no OS yet moves to it.
      const sysId = snap.sections.system && snap.sections.system.id;
      const named = sysId && sysId !== this.platform ? findAdapter(sysId) : null;
      const stmts = store.buildPollStatements(this.id, snap, Date.now(), this.hashes, { switchPlatform: named && named.id !== this.platform ? named.id : null });
      // Wake-on-LAN MACs: filled from the host's NICs while still unset.
      stmts.push(...store.macAutofillStatements(this.id, snap.sections.nics));
      const caps = store.capabilitiesOf(snap.sections, this.caps);
      if (JSON.stringify(caps) !== JSON.stringify(this.caps)) {
        this.caps = caps;
        stmts.push({ sql: 'UPDATE servers SET capabilities = ? WHERE id = ?', params: [JSON.stringify(caps), this.id] });
      }
      // Leadership lost (or the agent was closed) during this poll: the new leader writes and alerts from now on.
      if (!leader || (this.generation || 0) !== gen0) return;
      const fired = alerts.evaluateRules(alertRules, { id: this.id, name: this.row.name }, snap.metrics, Date.now(), alertLastFired);
      const alertMailer = fired.length ? await getAlertMailer() : null;
      stmts.push(...alerts.alertStatements(fired, { id: this.id }, Date.now(), { email: !!alertMailer }));
      // Back online after an outage that was announced: one notice, then the next outage is a new one. After a poller
      // restart this node forgot the flag, so ask the notification log whether the last word was "offline".
      let wasOfflineNotified = this.offlineNotified;
      if (!wasOfflineNotified && this.offlineSince) {
        wasOfflineNotified = await offlineAlreadyNoticed(this.id).catch(() => false);
      }
      if (wasOfflineNotified) {
        const notice = serverStatus.onlineNotice({ serverId: this.id, serverName: this.row.name, offlineSince: this.offlineSince, notified: true, now: Date.now() });
        if (notice) stmts.push(notificationStatement(notice));
      }
      try {
        await executeBatch(stmts);
      } catch (err) {
        // Not recorded, so not fired: let these alerts fire again on the next poll instead of being silenced.
        for (const f of fired) alertLastFired.delete(`${f.rule.id}|${this.id}`);
        throw err;
      }
      this.offlineSince = null;
      this.offlineNotified = false;
      if (fired.length) {
        log(`${this.row.name}: ${fired.length} alert(s) fired`);
        alerts.deliverWebhooks(fired, alertChannels).catch(err => warn('alert delivery failed:', err.message));
        alerts.deliverEmails(fired, { id: this.id, name: this.row.name }, alertMailer, { appUrl: alertAppUrl })
          .catch(err => warn('alert email failed:', err.message));
      }

      this.failures = 0;
      this.lastOkAt = Date.now();
      this.lastError = null;
      this.polls++;
      this.lastDurationMs = Date.now() - started;
      this.nextDue = started + this.intervalMs;
      if (shadow) await this.runShadow(adapter, probes, snap);
      this.collectPackages(client, forceAll || this.polls === 1);
    } catch (err) {
      this.failures++;
      this.lastError = err.message;
      const backoff = backoffMs(this.intervalMs, this.failures, this.lastOkAt);
      this.nextDue = Date.now() + backoff;
      warn(`${this.row.name}: poll failed (${this.failures}x, retry in ${Math.round(backoff / 1000)}s): ${err.message}`);
      // A failed exec usually means a dead connection; start clean next time.
      this.close();
      this.state = null;
      this.shadowState = null;
      this.tierLast = {};
      this.polls = 0;
      const offline = this.failures >= 2 || err.code === 'HOST_KEY_MISMATCH' ? 0 : 1;
      if (offline === 0 && !this.offlineSince) this.offlineSince = Date.now();
      if (!leader) return; // only the leader records host status
      executeBatch([{
        sql: 'UPDATE servers SET is_online = CASE WHEN ? = 0 THEN 0 ELSE is_online END, last_error = ? WHERE id = ?',
        params: [offline, String(err.message).slice(0, 500), this.id],
      }]).catch(e => warn('status update failed:', e.message));
    } finally {
      this.lastPollAt = new Date(started).toISOString();
      this.busy = false;
    }
  }

  /**
   * Shadow mode: run the package path on the same poll and compare it with the legacy snapshot that was written.
   * It keeps its own counter state, never touches the legacy result, and a failure is only logged. Returns the
   * legacy snapshot unchanged (the caller can rely on that even when the package path throws).
   */
  async runShadow(adapter, probes, legacySnap) {
    this.shadowPolls = (this.shadowPolls || 0) + 1;
    try {
      // With no state of its own yet the package path needs every immediate tier, not just what the legacy schedule made due.
      const first = this.shadowState ? [] : firstShadowProbes(adapter.collector.tiers);
      const inv = adapter.collector.buildInvocation(first.length ? first : probes);
      const r = await this.execOn(this.client, inv.command, { stdin: inv.stdin, timeoutMs: 45000 });
      if (r.timedOut) throw new Error(`shadow collection timed out after ${r.durationMs} ms`);
      const raw = adapter.collector.splitSections(r.stdout);
      if (!Object.keys(raw).length) {
        throw new Error(`no output from shadow collector (exit ${r.exitCode}): ${(r.stderr || '').trim().slice(0, 200)}`);
      }
      const snap = adapter.collector.buildSnapshot(raw, this.shadowState, Date.now());
      this.shadowState = snap.state;
      const diffs = compareSnapshots(legacySnap, snap, { skipMissingInLegacy: first.length > 0 });
      if (diffs.length) {
        this.shadowDiffs = (this.shadowDiffs || 0) + diffs.length;
        this.lastShadowDiff = { at: new Date().toISOString(), count: diffs.length, sample: diffs.slice(0, 5) };
        const allowed = shadowLimiter.take(this.id, Math.min(diffs.length, 5));
        if (allowed > 0) {
          warn(`${this.row.name}: shadow collection differs in ${diffs.length} field(s): ${diffs.slice(0, allowed).join('; ')}`);
        }
      }
      this.lastShadowError = null;
    } catch (err) {
      // A broken package path is what shadow mode is meant to reveal, but it must never affect the legacy result.
      this.lastShadowError = String((err && err.message) || err).slice(0, 300);
      warn(`${this.row.name}: shadow collection failed (legacy result unaffected): ${this.lastShadowError}`);
    }
    return legacySnap;
  }

  status() {
    const status = {
      id: this.id, name: this.row.name, platform: this.platform, connected: !!this.client,
      intervalSec: this.intervalMs / 1000, failures: this.failures, lastPollAt: this.lastPollAt,
      lastDurationMs: this.lastDurationMs, lastError: this.lastError, nextDueInSec: Math.max(0, Math.round((this.nextDue - Date.now()) / 1000)),
    };
    if (getCollectionMode() === 'shadow') {
      status.shadowPolls = this.shadowPolls || 0;
      status.shadowDiffs = this.shadowDiffs || 0;
      status.lastShadowDiff = this.lastShadowDiff || null;
      if (this.lastShadowError) status.lastShadowError = this.lastShadowError;
    }
    return status;
  }
}

// ------------------------------------------------------------- scheduler ---

const agents = new Map();
let leader = false;
let lastLeaderCheck = 0;
let lastJoinCheck = 0;
let lastHeartbeat = 0;
let lastServerSync = 0;
let lastRetention = 0;
let lastAlertSync = 0;
let lastOfflineCheck = 0;
let lastNtfyDispatch = 0;
let ntfyDispatchBusy = false;
let alertRules = [];
let alertChannels = new Map();
const alertLastFired = new Map();

// Alert emails: SMTP settings from app_config (smtp.*), password decrypted
// with the master key. Re-read at most every 60 s; the transport is rebuilt
// only when the settings change. null = email disabled.
let alertAppUrl = '';
const getAlertMailer = mailer.mailerCache(async () => {
  const keys = [...mailer.SMTP_KEYS, 'app.url'];
  const rows = await query(`SELECT key, value FROM app_config WHERE key IN (${keys.map(() => '?').join(', ')})`, keys);
  const values = Object.fromEntries(rows.map(r => [r.key, r.value]));
  alertAppUrl = values['app.url'] || '';
  return mailer.configFromValues(values, enc => ssh.decryptSecret(enc, getMasterKey()));
}, { ttlMs: 60000 });

async function syncAlerts() {
  try {
    alertRules = await query('SELECT * FROM alert_rules WHERE enabled = 1');
    const ch = await query('SELECT id, type, config, enabled FROM notification_channels');
    alertChannels = new Map(ch.map(c => [c.id, c]));
  } catch (err) {
    warn('alert rule sync failed:', err.message);
  }
}
let lastTickAt = null;
let ticking = false;

/** Whether the most recent server status notice for this host was "offline" (a new leader must not repeat it). */
async function offlineAlreadyNoticed(serverId) {
  const rows = await query(
    "SELECT kind FROM notifications WHERE server_id = ? AND kind IN ('server_offline', 'server_online') ORDER BY created_at DESC, id DESC LIMIT 1",
    [serverId],
  );
  return !!rows[0] && rows[0].kind === 'server_offline';
}

/** Raise the offline notice for hosts that have stayed down for the grace period. Leader only. */
async function checkOfflineNotices(now) {
  const stmts = [];
  const mark = [];
  for (const a of agents.values()) {
    if (!a.offlineSince || a.offlineNotified) continue;
    if (now - a.offlineSince < serverStatus.OFFLINE_GRACE_MS) continue;
    if (await offlineAlreadyNoticed(a.id)) {
      a.offlineNotified = true;
      continue;
    }
    const notice = serverStatus.offlineNotice({ serverId: a.id, serverName: a.row.name, offlineSince: a.offlineSince, notified: false, now });
    if (!notice) continue;
    stmts.push(notificationStatement(notice));
    mark.push(a);
  }
  if (!stmts.length) return;
  try {
    await executeBatch(stmts);
    for (const a of mark) a.offlineNotified = true;
    for (const a of mark) log(`${a.row.name}: offline for ${Math.round(serverStatus.OFFLINE_GRACE_MS / 60_000)} minutes; notice raised`);
  } catch (err) {
    warn('offline notice failed:', err.message);
  }
}

/** One ntfy delivery pass. Only the leader reaches this (tick returns early otherwise). */
async function dispatchNtfy(now) {
  const rows = await query("SELECT key, value FROM app_config WHERE key LIKE 'notifications.ntfy.%'");
  const values = Object.fromEntries(rows.map(r => [r.key, r.value]));
  return ntfy.dispatchOnce({
    values,
    nowMs: now,
    isLeader: leader,
    query,
    execute: async (sql, params = []) => {
      const results = await executeBatch([{ sql, params }]);
      const r = results && results[0];
      return { rows_affected: r && r.rows_affected != null ? r.rows_affected : 0 };
    },
    decrypt: enc => ssh.decryptSecret(enc, getMasterKey()),
    fetchImpl: fetch,
    warn: (...a) => warn(...a),
  });
}

async function syncServers() {
  await refreshCollectionMode();
  const rows = await query(
    'SELECT id, name, hostname, ssh_port, ssh_user, ssh_key_id, shell_user, shell_key_id, platform, poll_enabled, poll_interval_sec, ' +
    'is_online, last_seen, host_key_fingerprint, poll_requested_at, capabilities FROM servers');
  const seen = new Set();
  for (const row of rows) {
    if (Number(row.poll_enabled) !== 1) continue;
    seen.add(row.id);
    const a = agents.get(row.id);
    const requestedAt = Number(row.poll_requested_at) || 0;
    // A power action asks for a poll after the host has had time to restart; wait until that time.
    const requestDue = requestedAt > 0 && requestedAt <= Date.now();
    if (a) {
      a.update(row);
      // "Refresh" in the UI sets poll_requested_at; poll now with all tiers.
      if (requestDue && requestedAt > (a.lastRequest || 0)) {
        a.lastRequest = requestedAt;
        a.forceNext = true;
        a.nextDue = Math.min(a.nextDue, Date.now());
      }
    } else {
      const agent = new HostAgent(row);
      agent.lastRequest = requestDue ? requestedAt : 0;
      if (requestDue) agent.forceNext = true;
      try { agent.caps = JSON.parse(row.capabilities || '{}'); } catch { agent.caps = {}; }
      agents.set(row.id, agent);
      log(`${row.name}: added (${row.platform || 'linux'} ${row.hostname})`);
    }
  }
  for (const [id, a] of agents) {
    if (!seen.has(id)) {
      log(`${a.row.name}: removed or disabled`);
      a.close();
      agents.delete(id);
    }
  }
}

async function tick() {
  if (ticking) return;
  ticking = true;
  const now = Date.now();
  lastTickAt = new Date(now).toISOString();
  try {
    // Cheap local /status call; checked often so a newly elected leader takes
    // over polling within seconds of a failover.
    if (now - lastLeaderCheck > LEADER_CHECK_MS) {
      lastLeaderCheck = now;
      const was = leader;
      leader = await isLeader().catch(() => false);
      if (was !== leader) {
        log(leader ? `this node (${nodeName()}) is the raft leader; polling` : `${nodeName()} is not the leader; idle`);
        if (!leader) {
          for (const a of agents.values()) a.close();
          agents.clear();
        } else {
          // Per-host alert cooldowns as the previous poller left them (see alerts.seedLastFired).
          try {
            alerts.seedLastFired(await query(alerts.LAST_FIRED_SQL), alertLastFired);
          } catch (err) {
            warn('alert cooldown seed failed (using the rules\' last trigger time):', err.message);
            alertLastFired.clear();
            alertLastFired.seeded = false;
          }
        }
      }
    }
    // Every node: drop a finished join's marker (see clearFinishedJoin).
    if (now - lastJoinCheck > 20000) {
      lastJoinCheck = now;
      await clearFinishedJoin().catch(() => undefined);
    }
    if (!leader) return;

    // Heartbeat so every node can show which node is polling and when.
    if (now - lastHeartbeat > 15000) {
      lastHeartbeat = now;
      executeBatch([{
        sql: "INSERT INTO app_config (key, value, description) VALUES ('poller.active', ?, 'Node currently running the poller (heartbeat)') " +
          'ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = CURRENT_TIMESTAMP',
        params: [JSON.stringify({ node: nodeName(), at: new Date(now).toISOString(), hosts: agents.size })],
      }]).catch(err => warn('heartbeat failed:', err.message));
    }

    if (now - lastServerSync > 2000) {
      lastServerSync = now;
      await syncServers();
    }

    let running = [...agents.values()].filter(a => a.busy).length;
    for (const a of agents.values()) {
      if (running >= MAX_PARALLEL) break;
      if (a.busy || a.nextDue > now) continue;
      running++;
      const forceAll = !!a.forceNext;
      a.forceNext = false;
      a.poll({ forceAll }); // runs concurrently; errors handled inside
    }

    if (now - lastAlertSync > 30000) {
      lastAlertSync = now;
      await syncAlerts();
    }

    // Server offline notices: the host must have been down for the grace period, and the notice is raised once.
    if (now - lastOfflineCheck > 5000) {
      lastOfflineCheck = now;
      await checkOfflineNotices(now).catch(err => warn('offline notice check failed:', err.message));
    }

    // Phone pushes: the leader reads new notification rows and publishes them to ntfy. One pass at a time, so a
    // slow ntfy server cannot make two passes race on the cursor.
    if (!ntfyDispatchBusy && now - lastNtfyDispatch > 5000) {
      ntfyDispatchBusy = true;
      lastNtfyDispatch = now;
      dispatchNtfy(now)
        .catch(err => warn('phone notification dispatch failed:', err.message))
        .finally(() => { ntfyDispatchBusy = false; });
    }

    if (now - lastRetention > 10 * 60 * 1000) {
      lastRetention = now;
      const cfg = await readRetention();
      const defs = await query('SELECT pattern, raw_hours, rollup_5m_days, rollup_1h_days FROM metric_definitions').catch(() => []);
      await executeBatch(store.retentionStatements(cfg, now, defs)).catch(err => warn('retention failed:', err.message));
      // Audit log, notifications and expired sessions, per the cleanup.* settings.
      const cleanupRows = await query("SELECT key, value FROM app_config WHERE key LIKE 'cleanup.%'").catch(() => null);
      if (cleanupRows) await executeBatch(store.cleanupStatements(store.cleanupConfig(cleanupRows))).catch(err => warn('cleanup failed:', err.message));
    }
  } catch (err) {
    warn('tick failed:', err.message);
  } finally {
    ticking = false;
  }
}

function startHealthServer() {
  http.createServer((req, res) => {
    if (req.url === '/health') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({
        status: 'ok', service: 'poller', node: nodeName(), leader, last_tick_at: lastTickAt,
        hosts: [...agents.values()].map(a => a.status()),
      }));
      return;
    }
    res.writeHead(404, { 'Content-Type': 'text/plain' });
    res.end('Bosun Poller');
  }).listen(HEALTH_PORT, '127.0.0.1', () => log('health endpoint on 127.0.0.1:' + HEALTH_PORT));
}

async function main() {
  if (!getMasterKey()) {
    console.error('[Poller] no MASTER_KEY (env or secrets file); cannot decrypt SSH keys. Exiting.');
    process.exit(1);
  }
  log('starting; rqlite at', RQLITE_HOST);
  startHealthServer();
  while (!(await schemaReady())) {
    log('waiting for the database schema (the web app creates it on startup)...');
    await new Promise(r => setTimeout(r, 3000));
  }
  // The installed OS packages, so adapters come from the effective package (built-ins stay available regardless).
  startInstalledRefresh(query);
  setInterval(tick, TICK_MS);
  tick();
}

function shutdown() {
  log('shutting down');
  for (const a of agents.values()) a.close();
  process.exit(0);
}



if (require.main === module) {
  process.on("SIGINT", shutdown);
  process.on("SIGTERM", shutdown);
  main();
}

module.exports = {
  HostAgent, unknownPlatformError, unknownPlatformStatement,
  getCollectionMode, setCollectionMode, refreshCollectionMode, parseCollectionMode,
};
module.exports.backoffMs = backoffMs;
module.exports.parseLastSeen = parseLastSeen;
