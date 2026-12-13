/**
 * External URLs a widget row may open or show: the gate shared by the list row's `icon` and `link`, and the resolver for
 * Unraid-style WebUI templates (`http://[IP]:[PORT:8080]/path`).
 *
 * Pure (no I/O), so the browser, the tests and the host scripts can agree on the same limits.
 */

/** The longest URL a label or a spec may carry (the same limit ps.sh applies to the two container labels). */
export const MAX_EXTERNAL_URL_LENGTH = 300;

const HTTP_SCHEME = /^https?:\/\//i;
/** Whitespace, control characters, and the two characters that would break a JSON string or an attribute value. */
const UNSAFE_URL_CHARS = /[\s\u0000-\u001f\u007f"\\]/;

/**
 * The URL to use in an `href` or `src`, or null. Only http(s) with a host; no whitespace or control characters, no
 * `user:pass@` (or any `@`) in the authority, no unresolved `[IP]` / `[PORT:n]` placeholder, and at most 300 characters.
 */
export function safeExternalUrl(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  const url = value.trim();
  if (!url || url.length > MAX_EXTERNAL_URL_LENGTH) return null;
  if (!HTTP_SCHEME.test(url)) return null;
  if (UNSAFE_URL_CHARS.test(url)) return null;
  // A placeholder that is still here is not a link; neither is an IPv6 literal (we never produce one, and a bracketed
  // host would have to survive the same check on the host side).
  if (/[\[\]]/.test(url)) return null;
  const authority = url.slice(url.indexOf('://') + 3).split(/[/?#]/, 1)[0] ?? '';
  if (authority.includes('@')) return null;
  let parsed: URL;
  try { parsed = new URL(url); } catch { return null; }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return null;
  if (parsed.username || parsed.password) return null;
  return parsed.hostname ? url : null;
}

/** The server address and the row's `ports` text, for resolving `[IP]` and `[PORT:n]`. */
export interface WebUiContext {
  /** The address Bosun connects to (`server.hostname`). */
  host?: string | null;
  /** The container's `docker ps` Ports text (`0.0.0.0:8080->80/tcp`). */
  ports?: string | null;
}

const PORT_PLACEHOLDER = /\[PORT:(\d{1,5})\]/g;
const PORT_MAPPING = /^(.+):(\d+)(?:-(\d+))?->(\d+)(?:-(\d+))?\/(tcp|udp)$/;

/** A host that can go between `http://` and the rest of a URL without needing brackets or quoting. */
function normalizeHost(host: unknown): string | null {
  if (typeof host !== 'string') return null;
  const value = host.trim();
  if (!value || /[\s\u0000-\u001f\u007f\[\]"\\/@?#:]/.test(value)) return null;
  return value;
}

/**
 * The host port Docker publishes for a container port, from the `Ports` text `docker ps` prints. Handles ranges
 * (`0.0.0.0:9000-9002->8000-8002/tcp`), prefers TCP, and returns null when the container port is not published.
 */
export function hostPortFor(ports: unknown, containerPort: number): number | null {
  if (typeof ports !== 'string' || !ports) return null;
  if (!Number.isInteger(containerPort) || containerPort < 1 || containerPort > 65535) return null;
  let udp: number | null = null;
  for (const raw of ports.split(',')) {
    const match = PORT_MAPPING.exec(raw.trim());
    if (!match) continue;
    const hostStart = Number(match[2]);
    const hostEnd = match[3] ? Number(match[3]) : hostStart;
    const containerStart = Number(match[4]);
    const containerEnd = match[5] ? Number(match[5]) : containerStart;
    if (containerPort < containerStart || containerPort > containerEnd) continue;
    const host = hostStart + (containerPort - containerStart);
    if (host < hostStart || host > hostEnd || host < 1 || host > 65535) continue;
    if (match[6] === 'tcp') return host;
    if (udp === null) udp = host;
  }
  return udp;
}

/**
 * Resolve an Unraid-style WebUI template to a safe URL: `[IP]` becomes the server address, `[PORT:n]` the host port
 * published for container port n. A literal URL is used as it is. Returns null when the template is not http(s), when
 * a placeholder cannot be resolved, or when the result still has a placeholder.
 */
export function resolveWebUiUrl(template: unknown, context: WebUiContext = {}): string | null {
  if (typeof template !== 'string') return null;
  let url = template.trim();
  if (!url) return null;
  if (url.includes('[IP]')) {
    const host = normalizeHost(context.host);
    if (!host) return null;
    url = url.split('[IP]').join(host);
  }
  let missing = false;
  url = url.replace(PORT_PLACEHOLDER, (_match, digits: string) => {
    const hostPort = hostPortFor(context.ports, Number(digits));
    if (hostPort === null) { missing = true; return ''; }
    return String(hostPort);
  });
  if (missing) return null;
  return safeExternalUrl(url);
}
