/**
 * Plain-language reasons for a failed SSH connection or command, for routes that
 * act on a host on the user's behalf (Test connection, Detect OS, ...).
 *
 * The text is shown to the user and written to the audit log, so it must stay
 * useful and safe: no key material, passwords, host key fingerprints or stack
 * traces. Anything that did not come from the SSH layer returns null, so callers
 * can keep answering 500 for genuine internal errors.
 */

export interface SshTarget {
  host: string;
  port?: number | null;
}

/** Socket-level failures Node reports; ssh2 passes them through unchanged. */
const NETWORK_CODES = new Set(['ECONNREFUSED', 'EHOSTUNREACH', 'ENETUNREACH', 'EHOSTDOWN', 'ETIMEDOUT', 'ENOTFOUND', 'EAI_AGAIN']);

/** Codes set by src/lib/collect/ssh.js and the connection pool. */
const SSH_CODES = new Set(['SSH_CHANNEL_OPEN_FAILED', 'SSH_EXEC_NO_REPLY', 'HOST_KEY_MISMATCH']);

const TIMEOUT_MESSAGE = /timed out while waiting for handshake|connect ETIMEDOUT/i;
const REFUSED_MESSAGE = /ECONNREFUSED|connect ECONNREFUSED/i;
const UNREACHABLE_MESSAGE = /EHOSTUNREACH|ENETUNREACH|EHOSTDOWN|no route to host/i;
const DNS_MESSAGE = /ENOTFOUND|EAI_AGAIN|getaddrinfo/i;
const AUTH_MESSAGE = /all configured authentication methods failed|permission denied \(publickey/i;
const HOST_KEY_MESSAGE = /^Host key for .* changed/i;
const CONNECTION_CLOSED_MESSAGE = /connection closed before ready|connection closed while the command was running/i;

function address(target: SshTarget): string {
  return `${target.host}:${Number(target.port) || 22}`;
}

function detail(error: unknown) {
  const e = (error || {}) as { message?: unknown; code?: unknown; level?: unknown };
  return {
    message: typeof e.message === 'string' ? e.message : String(error),
    code: typeof e.code === 'string' ? e.code : '',
    level: typeof e.level === 'string' ? e.level : '',
  };
}

/** True when the error was thrown by the SSH layer rather than by Bosun itself. */
function fromSsh({ message, code, level }: { message: string; code: string; level: string }): boolean {
  if (SSH_CODES.has(code) || NETWORK_CODES.has(code)) return true;
  // ssh2 tags its own errors: client-socket, client-timeout, client-authentication, client-dns, agent.
  if (level.startsWith('client-') || level === 'agent') return true;
  return TIMEOUT_MESSAGE.test(message) || REFUSED_MESSAGE.test(message) || UNREACHABLE_MESSAGE.test(message)
    || DNS_MESSAGE.test(message) || AUTH_MESSAGE.test(message) || HOST_KEY_MESSAGE.test(message)
    || CONNECTION_CLOSED_MESSAGE.test(message);
}

/** A short, safe reason for a failed SSH connection or command; null for other errors. */
export function sshFailureMessage(error: unknown, target: SshTarget): string | null {
  const d = detail(error);
  if (!fromSsh(d)) return null;
  const where = address(target);

  if (d.code === 'HOST_KEY_MISMATCH' || HOST_KEY_MESSAGE.test(d.message)) {
    return `The host key for ${target.host} changed since Bosun first connected. Clear the stored fingerprint in the server settings if this is expected.`;
  }
  if (d.level === 'client-authentication' || AUTH_MESSAGE.test(d.message)) {
    return 'SSH login was rejected (key not accepted)';
  }
  if (d.code === 'ECONNREFUSED' || REFUSED_MESSAGE.test(d.message)) {
    return `Connection refused by ${where}`;
  }
  if (d.code === 'EHOSTUNREACH' || d.code === 'ENETUNREACH' || d.code === 'EHOSTDOWN' || UNREACHABLE_MESSAGE.test(d.message)) {
    return `Host unreachable (${where})`;
  }
  if (d.code === 'ENOTFOUND' || d.code === 'EAI_AGAIN' || DNS_MESSAGE.test(d.message)) {
    return `The host name ${target.host} could not be resolved`;
  }
  if (d.level === 'client-timeout' || d.code === 'ETIMEDOUT' || TIMEOUT_MESSAGE.test(d.message)) {
    return `Timed out waiting for ${where} to answer SSH (is the host up and reachable on that port?)`;
  }
  if (d.code === 'SSH_EXEC_NO_REPLY') {
    return `The host accepted the SSH login but did not answer the command (it may be busy, or security software may be blocking it)`;
  }
  return `The SSH connection to ${where} failed`;
}
