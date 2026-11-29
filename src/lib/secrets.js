'use strict';

/**
 * MASTER_KEY (encrypts stored SSH keys, SMTP password, TOTP seeds) and
 * AUTH_SECRET (signs login/terminal tokens).
 *
 * Environment variables win, and are also saved to <data volume>/bosun/secrets.json
 * so a node keeps them when recreated without them. Otherwise the file holds
 * them: generated on first use for a new deployment (never for a node that
 * already has a database), or written from a join code when a node joins a
 * cluster (every node of a cluster must share them). The file is re-read when it changes, so
 * all processes pick up secrets written by a join without a restart.
 *
 * Dependency-free CommonJS: used by poller.js, ws-server.js and Next.js.
 */

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const DATA_DIR = process.env.RQLITE_DATA_DIR || '/data/rqlite';
const FILE = process.env.BOSUN_SECRETS_FILE || path.join(DATA_DIR, 'bosun', 'secrets.json');

let cache = null;
let cacheMtime = 0;

function readFile() {
  try {
    const st = fs.statSync(FILE);
    if (cache && st.mtimeMs === cacheMtime) return cache;
    cache = JSON.parse(fs.readFileSync(FILE, 'utf8'));
    cacheMtime = st.mtimeMs;
    return cache;
  } catch {
    return null;
  }
}

function writeFile(data, { exclusive = false } = {}) {
  fs.mkdirSync(path.dirname(FILE), { recursive: true, mode: 0o700 });
  const tmp = `${FILE}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(data, null, 2), { mode: 0o600 });
  if (exclusive) {
    // link() fails if the file exists, atomically: two processes generating at the same time cannot both win
    // (an exists-then-rename check could let the second overwrite keys the first already used).
    try {
      fs.linkSync(tmp, FILE);
    } catch (err) {
      fs.unlinkSync(tmp);
      if (err && err.code === 'EEXIST') return false;
      throw err;
    }
    fs.unlinkSync(tmp);
    cache = null;
    return true;
  }
  fs.renameSync(tmp, FILE);
  cache = null;
  return true;
}

/** True when this node already holds rqlite state, i.e. it has run (and had secrets) before. */
function hasDatabaseState() {
  try {
    return fs.readdirSync(path.join(DATA_DIR, 'raft')).length > 0;
  } catch {
    return false;
  }
}

const warned = new Set();
function warnOnce(id, message) {
  if (warned.has(id)) return;
  warned.add(id);
  process.stderr.write(`[secrets] ${message}\n`);
}

/**
 * Make sure the secrets file exists and return it.
 *
 * Values set in the environment are saved into the file, so a node keeps them when its container is later
 * recreated without those variables. Random values are generated only for a brand-new deployment: a node that
 * already has database state but neither the file nor both variables has lost its secrets, and new random ones
 * would give it a different cluster CA and rqlite password (cut off from its cluster) and a master key that
 * cannot read what it stored. It then gets none, which keeps rqlite local and unclustered, and says why.
 */
function ensureFile() {
  const existing = readFile();
  if (existing) return existing;
  const envMaster = process.env.MASTER_KEY || '';
  const envAuth = process.env.AUTH_SECRET || '';
  if (!(envMaster && envAuth) && hasDatabaseState()) {
    warnOnce('lost', `${FILE} is missing and this node already has a database (${path.join(DATA_DIR, 'raft')}). `
      + 'Not generating new secrets, since they would not match the cluster or the stored data. Copy secrets.json '
      + 'from another node of the cluster (or a backup) to that path, or set MASTER_KEY and AUTH_SECRET, and restart.');
    return null;
  }
  const fromEnv = Boolean(envMaster || envAuth);
  try {
    writeFile({
      master_key: envMaster || crypto.randomBytes(32).toString('base64'),
      auth_secret: envAuth || crypto.randomBytes(32).toString('base64'),
      [fromEnv ? 'saved_from_env_at' : 'generated_at']: new Date().toISOString(),
    }, { exclusive: true });
  } catch {
    // Not writable (e.g. dev outside the container): fall through to null.
  }
  return readFile();
}

function get(envName, key) {
  const f = ensureFile();
  const env = process.env[envName];
  if (env) {
    if (f && f[key] && f[key] !== env) {
      warnOnce(`differs:${envName}`, `${envName} in the environment differs from ${FILE}; using the environment. `
        + 'Remove one of them so a later restart cannot switch between the two.');
    }
    return env;
  }
  return (f && f[key]) || '';
}

function getMasterKey() {
  return get('MASTER_KEY', 'master_key');
}

function getAuthSecret() {
  return get('AUTH_SECRET', 'auth_secret');
}

/** Where each secret comes from (for the UI; never returns the values). */
function secretSources() {
  const f = readFile();
  return {
    master_key: process.env.MASTER_KEY ? 'env' : f && f.master_key ? 'file' : 'none',
    auth_secret: process.env.AUTH_SECRET ? 'env' : f && f.auth_secret ? 'file' : 'none',
  };
}

/**
 * rqlite credentials. rqlited runs with an auth file (written by
 * src/lib/cluster/boot.js on every start) so its HTTP API on port 4001 is not
 * open to the network. The password is derived from AUTH_SECRET, which every
 * node of a cluster shares (join codes carry it), so all nodes and all local
 * processes agree on it without any extra setup. Changing AUTH_SECRET changes
 * it too (all nodes together, as for the secret itself).
 */
const RQLITE_USER = 'bosun';

function rqliteCredentials() {
  const secret = getAuthSecret();
  if (!secret) return null;
  const password = crypto.createHmac('sha256', secret).update('bosun-rqlite-v1').digest('hex');
  return { username: RQLITE_USER, password };
}

/**
 * Headers to send with every request to rqlite (empty when there is no AUTH_SECRET).
 * @returns {Record<string, string>}
 */
function rqliteAuthHeaders() {
  const c = rqliteCredentials();
  return c ? { Authorization: `Basic ${Buffer.from(`${c.username}:${c.password}`).toString('base64')}` } : {};
}

/**
 * The rqlite auth file: the Bosun user may do everything; anyone may only ask
 * /readyz (used by the start scripts and container health checks).
 */
function rqliteAuthConfig() {
  const c = rqliteCredentials();
  if (!c) return null;
  return [
    { username: c.username, password: c.password, perms: ['all'] },
    { username: '*', perms: ['ready'] },
  ];
}

/**
 * Replace the stored secrets with the cluster's (node join). Refuses when the
 * environment pins different values, since env would keep winning.
 */
function adoptClusterSecrets(masterKey, authSecret) {
  if (process.env.MASTER_KEY && process.env.MASTER_KEY !== masterKey) {
    throw new Error('This node sets MASTER_KEY in its environment and it differs from the cluster. Remove it (or set it to the cluster value) and restart.');
  }
  if (process.env.AUTH_SECRET && process.env.AUTH_SECRET !== authSecret) {
    throw new Error('This node sets AUTH_SECRET in its environment and it differs from the cluster. Remove it (or set it to the cluster value) and restart.');
  }
  writeFile({ master_key: masterKey, auth_secret: authSecret, adopted_at: new Date().toISOString() });
}

module.exports = {
  getMasterKey, getAuthSecret, secretSources, adoptClusterSecrets,
  rqliteCredentials, rqliteAuthHeaders, rqliteAuthConfig, RQLITE_USER,
  SECRETS_FILE: FILE,
};
