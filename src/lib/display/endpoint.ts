/**
 * The generic "remote display" capability. A package action of kind `display` runs one of its scripts, which prints
 * the endpoint of the display it provides as `key=value` lines:
 *
 *   protocol=vnc
 *   host=127.0.0.1
 *   port=5900
 *   password=...   (optional)
 *   name=...       (optional, the VM or session name shown in the tab)
 *   warning=...    (optional, a note the console page shows)
 *
 * Nothing here knows what a VM is. A snapshot provider (Hyper-V screenshot + input scripts) reports `protocol=snapshot`
 * and plugs into the same session, page and MCP tools (see display/manager.ts).
 */

export interface DisplayEndpoint {
  /** `vnc` or `snapshot` (a polled screenshot + input provider, e.g. Hyper-V). */
  protocol: string;
  /** VNC only: the host loopback address and TCP port. */
  host?: string;
  port?: number;
  password?: string;
  name?: string;
  warning?: string;
  /** Snapshot only: the provider id (for diagnostics) and the package scripts that take a frame and send input. */
  provider?: string;
  screenshot?: string;
  input?: string;
  /** Snapshot only: the widget/action that offered the display and the target parameter (usually `id`). */
  widgetType?: string;
  actionId?: string;
  targetParam?: string;
}

/** What a snapshot session remembers so the core can run the provider's scripts later. */
export interface DisplaySessionConfig {
  type: 'vnc' | 'snapshot';
  provider?: string;
  screenshot?: string;
  input?: string;
  widgetType?: string;
  actionId?: string;
  targetParam?: string;
}

export type EndpointResult = { ok: true; value: DisplayEndpoint } | { ok: false; error: string };

const LOOPBACK = new Set(['127.0.0.1', 'localhost', '::1', '0:0:0:0:0:0:0:1']);

/**
 * Parse the `key=value` output of a display script. An `ERROR:` line wins over any fields (the script failed).
 * `host` defaults to 127.0.0.1 and is forced back to it when a provider names another address: the bridge only ever
 * connects to the host's own loopback, so a display script can never turn it into a tunnel to somewhere else.
 */
export function parseDisplayEndpoint(stdout: string): EndpointResult {
  const fields: Record<string, string> = {};
  let scriptError: string | null = null;
  for (const raw of String(stdout).split(/\r?\n/)) {
    const line = raw.trim();
    if (!line) continue;
    const err = /^ERROR:\s*(.*)$/i.exec(line);
    if (err) { scriptError = err[1] || 'the display script failed'; continue; }
    const m = /^([a-zA-Z][a-zA-Z0-9_]*)=(.*)$/.exec(line);
    if (m) fields[m[1].toLowerCase()] = m[2];
  }
  if (scriptError) return { ok: false, error: scriptError };

  const protocol = (fields.protocol || '').toLowerCase();
  if (!protocol) return { ok: false, error: 'The display script did not report a protocol.' };
  if (protocol === 'snapshot') {
    // A snapshot provider has no host port; the package's display action supplies the screenshot/input script ids.
    const script = (v: string | undefined) => {
      if (!v) return undefined;
      return /^[a-z][a-zA-Z0-9_]*$/.test(v) ? v : null;
    };
    const screenshot = script(fields.screenshot);
    const input = script(fields.input);
    if (screenshot === null || input === null) {
      return { ok: false, error: 'The display script named an invalid screenshot/input script.' };
    }
    return {
      ok: true,
      value: {
        protocol,
        ...(fields.provider ? { provider: fields.provider } : {}),
        ...(screenshot ? { screenshot } : {}),
        ...(input ? { input } : {}),
        ...(fields.name ? { name: fields.name } : {}),
        ...(fields.warning ? { warning: fields.warning } : {}),
      },
    };
  }
  const port = Number(fields.port);
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    return { ok: false, error: 'The display script did not report a valid port.' };
  }
  const reportedHost = (fields.host || '127.0.0.1').trim();
  const loopback = LOOPBACK.has(reportedHost.toLowerCase());
  const warning = fields.warning
    || (loopback ? undefined : `The display listens on ${reportedHost}; the console connects through 127.0.0.1, but it is reachable from the network.`);
  return {
    ok: true,
    value: {
      protocol,
      host: '127.0.0.1',
      port,
      ...(fields.password ? { password: fields.password } : {}),
      ...(fields.name ? { name: fields.name } : {}),
      ...(warning ? { warning } : {}),
    },
  };
}

/** The display half of a package action, as far as endpoint selection is concerned. */
export interface DisplayScripts {
  type?: 'vnc' | 'snapshot';
  screenshot?: string;
  input?: string;
}

export interface DisplayEndpointMeta {
  widgetType: string;
  actionId: string;
  targetParam?: string;
}

/**
 * Combine a parsed endpoint with the action that offered it. An explicit type is enforced; without one the endpoint's
 * own protocol chooses, so the same action can be VNC on one platform and a snapshot provider on another.
 */
export function endpointForDisplay(parsed: DisplayEndpoint, display: DisplayScripts | undefined, meta: DisplayEndpointMeta): EndpointResult {
  if (display?.type === 'snapshot' && parsed.protocol !== 'snapshot') {
    return { ok: false, error: 'The display script must report protocol=snapshot for this action.' };
  }
  if (display?.type === 'vnc' && parsed.protocol === 'snapshot') {
    return { ok: false, error: 'The display script reported a snapshot but the action declares VNC.' };
  }
  if (parsed.protocol === 'snapshot') {
    if (!display?.screenshot || !display?.input) {
      return { ok: false, error: 'The snapshot display action has no screenshot/input script.' };
    }
    return {
      ok: true,
      value: { ...parsed, protocol: 'snapshot', screenshot: display.screenshot, input: display.input, ...meta },
    };
  }
  return { ok: true, value: { ...parsed, ...meta } };
}

export interface LocationLike { protocol: string; host: string; pathname?: string }

/**
 * The base path the app is served under (`''` when it is at the root). `NEXT_PUBLIC_BASE_PATH` wins; otherwise it is
 * the part of the current path before `/display/` or `/ws/`, so a reverse proxy that prefixes the whole app keeps
 * working. The terminal uses the same origin and no base path; a console opened under a prefix needs this.
 */
export function displayBasePath(location: LocationLike, env: Record<string, string | undefined> = {}): string {
  const configured = env.NEXT_PUBLIC_BASE_PATH || '';
  if (configured) return `/${configured.replace(/^\/+|\/+$/g, '')}`.replace(/\/$/, '');
  const path = location.pathname || '';
  const m = /^(.*?)\/(?:display|ws)\//.exec(path);
  return m && m[1] ? m[1].replace(/\/$/, '') : '';
}

/** The WebSocket URL of a display session, derived from the page's own location (ws -> wss on https, base path kept). */
export function displayWsUrl(location: LocationLike, sessionId: string): string {
  const proto = location.protocol === 'https:' ? 'wss' : 'ws';
  const base = displayBasePath(location);
  return `${proto}://${location.host}${base}/ws/display?sessionId=${encodeURIComponent(sessionId)}`;
}
