import { getMasterKey } from '@/lib/secrets';
import type { Client } from 'ssh2';
import { rqlite } from '@/lib/db/rqlite-client';
import { decrypt } from '@/lib/crypto/keys';
// Shared CommonJS helpers (also used by poller.js / ws-server.js).
import * as sshHelpers from '@/lib/collect/ssh';
import { getAdapter } from '@/lib/os/registry';
import type { PlatformId } from '@/lib/os/platforms';

export interface SSHConnectionConfig {
  host: string;
  port: number;
  username: string;
  privateKey: string;
  passphrase?: string;
}

export interface CommandResult {
  stdout: string;
  stderr: string;
  exitCode: number;
  durationMs: number;
  timedOut?: boolean;
  /** The command was stopped because the caller's signal aborted. */
  aborted?: boolean;
  /** The output was capped at maxBytes; the command kept running. */
  truncated?: boolean;
  /** The connection died mid-command. The command DID run (callers must not retry it); output is partial. */
  connectionLost?: boolean;
}


export interface ExecOptions {
  timeoutMs?: number;
  stdin?: string;
  /** Called with output as it arrives (long-running jobs). */
  onData?: (text: string, isErr: boolean) => void;
  /** Abort to close the channel. */
  signal?: AbortSignal;
  /**
   * Use a new SSH sign-in for this command, then close it. Existing pooled connections (terminals, transfers, running
   * commands) are left alone. Used when a re-check must see a changed account/group membership immediately.
   */
  fresh?: boolean;
}

interface Entry {
  key: string;
  client: Client | null;
  connecting: Promise<Client> | null;
  lastUsed: number;
  serverId: string;
}

const IDLE_CLOSE_MS = 5 * 60 * 1000;

/**
 * One persistent SSH connection per (server, account), multiplexing exec
 * channels. The web app only needs SSH for user actions (container control,
 * model management, custom commands, detection); monitoring data comes from
 * the poller via the database. Idle connections close after 5 minutes.
 */
export class SSHConnectionPool {
  private entries = new Map<string, Entry>();
  private sweeper: NodeJS.Timeout | null = null;

  private keyOf(serverId: string, cfg: SSHConnectionConfig) {
    return `${serverId}|${cfg.username}@${cfg.host}:${cfg.port}`;
  }

  private startSweeper() {
    if (this.sweeper) return;
    this.sweeper = setInterval(() => {
      const now = Date.now();
      for (const e of Array.from(this.entries.values())) {
        if (now - e.lastUsed > IDLE_CLOSE_MS) this.drop(e);
      }
    }, 60_000);
    this.sweeper.unref?.();
  }

  private drop(e: Entry) {
    try { e.client?.end(); } catch { /* ignore */ }
    this.entries.delete(e.key);
  }

  async getConnection(serverId: string, cfg: SSHConnectionConfig): Promise<Client> {
    this.startSweeper();
    const key = this.keyOf(serverId, cfg);
    let e = this.entries.get(key);
    if (!e) {
      e = { key, client: null, connecting: null, lastUsed: Date.now(), serverId };
      this.entries.set(key, e);
    }
    e.lastUsed = Date.now();
    if (e.client) return e.client;
    if (e.connecting) return e.connecting;

    const entry = e;
    entry.connecting = (async () => {
      const client = await this.connect(serverId, cfg);
      client.on('close', () => {
        if (entry.client === client) this.entries.delete(entry.key);
      });
      entry.client = client;
      return client;
    })();
    try {
      return await entry.connecting;
    } catch (err) {
      this.entries.delete(key);
      throw err;
    } finally {
      entry.connecting = null;
    }
  }

  /** A new sign-in that is not stored in the pool. The caller closes it. */
  private async connect(serverId: string, cfg: SSHConnectionConfig): Promise<Client> {
    // No catch: if the pinned key can't be read, don't connect (never fall back to accepting any key).
    const fpRes = await rqlite.query('SELECT host_key_fingerprint FROM servers WHERE id = ?', [serverId]);
    const expected = (fpRes?.values?.[0]?.[0] as string | null) || undefined;
    const client: Client = await sshHelpers.connect({
      host: cfg.host,
      port: cfg.port,
      username: cfg.username,
      privateKey: cfg.privateKey,
      passphrase: cfg.passphrase,
      expectedFingerprint: expected,
      onNewFingerprint: (fp: string) => {
        rqlite.execute('UPDATE servers SET host_key_fingerprint = ? WHERE id = ? AND host_key_fingerprint IS NULL', [fp, serverId])
          .catch(() => undefined);
      },
    });
    client.on('error', () => { /* surfaced through exec failures */ });
    return client;
  }

  async executeCommand(serverId: string, cfg: SSHConnectionConfig, command: string, opts: ExecOptions = {}): Promise<CommandResult> {
    const execOpts = { timeoutMs: opts.timeoutMs ?? 30000, stdin: opts.stdin, onData: opts.onData, signal: opts.signal };
    if (opts.fresh) {
      let client = await this.connect(serverId, cfg);
      try {
        // A retry on another fresh connection is still safe: the pool's rule is to retry only when the command
        // provably never started.
        return await sshHelpers.execRetrying(client, command, execOpts, async () => {
          try { client.end(); } catch { /* already closed */ }
          client = await this.connect(serverId, cfg);
          return client;
        });
      } finally {
        try { client.end(); } catch { /* already closed */ }
      }
    }
    const client = await this.getConnection(serverId, cfg);
    // Retry once, on a fresh connection, only when the command provably never started: no channel was
    // opened, or the server never answered the exec request and the stdin it needs was never sent
    // (a Windows script fed on stdin). A connection lost mid-command resolves (connectionLost) in
    // exec(), so a reboot, an OS update or a VM power action is never executed twice.
    return sshHelpers.execRetrying(client, command, execOpts, async () => {
      const e = this.entries.get(this.keyOf(serverId, cfg));
      if (e) this.drop(e);
      return this.getConnection(serverId, cfg);
    });
  }

  /** Kept for API compatibility; channels need no release. */
  releaseConnection(): void { /* no-op */ }

  async drainServer(serverId: string): Promise<void> {
    for (const e of Array.from(this.entries.values())) {
      if (e.serverId === serverId) this.drop(e);
    }
  }

  async drainAll(): Promise<void> {
    for (const e of Array.from(this.entries.values())) this.drop(e);
  }

  getStats(): { servers: number; connections: number } {
    const servers = new Set(Array.from(this.entries.values()).map(e => e.serverId));
    return { servers: servers.size, connections: this.entries.size };
  }
}

// One pool per server process, shared by all route modules (survives HMR in dev).
const g = globalThis as unknown as { __bosunSshPool?: SSHConnectionPool };
export const sshPool: SSHConnectionPool = g.__bosunSshPool ?? (g.__bosunSshPool = new SSHConnectionPool());

export interface ServerTarget {
  id: string;
  name: string;
  platform: PlatformId;
  config: SSHConnectionConfig;
}

/** Load a server's connection settings and decrypted key from the database. */
export async function loadServerTarget(serverId: string): Promise<ServerTarget> {
  const r = await rqlite.query(
    'SELECT s.id, s.name, s.hostname, s.ssh_port, s.ssh_user, s.platform, k.private_key_enc, k.passphrase_enc ' +
    'FROM servers s LEFT JOIN ssh_keys k ON k.id = s.ssh_key_id WHERE s.id = ?', [serverId]);
  const row = r.values?.[0];
  if (!row) throw Object.assign(new Error('Server not found'), { status: 404 });
  const [id, name, hostname, port, user, platform, keyEnc, passEnc] = row as (string | number | null)[];
  if (!keyEnc) throw Object.assign(new Error('No SSH key assigned to this server'), { status: 400 });
  const masterKey = getMasterKey();
  return {
    id: String(id),
    name: String(name),
    platform: getAdapter(typeof platform === 'string' ? platform : null).id,
    config: {
      host: String(hostname),
      port: Number(port) || 22,
      username: String(user),
      privateKey: decrypt(String(keyEnc), masterKey),
      passphrase: passEnc ? decrypt(String(passEnc), masterKey) : undefined,
    },
  };
}

/**
 * Run a command on a server by id. On Windows `command` is a PowerShell
 * script, which travels to the host on stdin (see collect/windows execScript);
 * on Linux a POSIX shell command.
 */
export async function runOnServerId(serverId: string, command: string, opts: ExecOptions = {}): Promise<CommandResult & { platform: PlatformId }> {
  const t = await loadServerTarget(serverId);
  const adapter = getAdapter(t.platform);
  const inv = adapter.execInvocation(command, { stdin: opts.stdin });
  const r = await sshPool.executeCommand(t.id, t.config, inv.command, { ...opts, stdin: inv.stdin });
  // PowerShell wraps its error and progress streams in CLIXML; show the plain text instead.
  return { ...r, stdout: adapter.cleanOutput(r.stdout), stderr: adapter.cleanOutput(r.stderr), platform: t.platform };
}
