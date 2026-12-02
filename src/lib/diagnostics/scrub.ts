/**
 * Redaction for text that leaves Bosun in a bug report. GitHub issues are public, so every free-form line (console
 * errors, browser errors) goes through here before it is shown or put in the issue URL.
 *
 * The same rules run in the browser (no `names`) and on the server (with the server, container and stack names it
 * knows). Structured diagnostics (versions, counts) never need scrubbing; this is for messages that may quote a host.
 */
export interface ScrubOptions {
  /** Names to replace as well: servers, containers, stacks. Longest first, so a longer name wins over a prefix. */
  names?: readonly string[];
}

const PLACEHOLDER = {
  url: '<url>',
  email: '<email>',
  ip: '<ip>',
  id: '<id>',
  host: '<host>',
  secret: '<redacted>',
  name: '<name>',
};

const URL_RE = /\b(?:https?|ftp|wss?):\/\/[^\s<>"'`]+/gi;
const EMAIL_RE = /\b[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,24}\b/g;
const UUID_RE = /\b[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\b/gi;
const IPV4_RE = /(?<![\d.])(?:\d{1,3}\.){3}\d{1,3}(?![\d.])/g;
const IPV6_RE = /(?<![0-9a-z:])(?=[0-9a-f:]*:)[0-9a-f:]{2,45}(?![0-9a-z:])/gi;
const AUTH_BEARER_RE = /\b(authorization)\b(\s*[:=]\s*)(Bearer\s+\S+)/gi;
const BEARER_RE = /\b(Bearer)\s+[A-Za-z0-9._~+/=-]+/gi;
// `_`, `-` and `.` separate a name from what comes before it, so DB_PASSWORD and TADMIN_PW are seen; the short forms
// (PW, PASS) only count as a whole segment, so PWM_CHANNEL stays readable.
const SECRET_RE = /(?<![A-Za-z0-9])(password|passwd|passphrase|pass|pwd|pw|token|secret|api[_-]?key|key|auth|authorization)(?![A-Za-z0-9])(\s*[:=]\s*)(?!Bearer\s)(?:"[^"]*"|'[^']*'|[^\s,;<][^\s,;]*)/gi;
// A bare credential of a known shape (a Portainer API token, a GitHub token, ...) that a message may quote on its own.
const TOKEN_RE = /\b(?:ptr_[A-Za-z0-9+/=_.:-]{10,}(?![A-Za-z0-9+/=_.:-])|gh[pousr]_[A-Za-z0-9]{20,}\b|github_pat_[A-Za-z0-9_]{20,}\b|sk-[A-Za-z0-9_-]{20,}\b|xox[abpr]-[A-Za-z0-9-]{10,}\b|AKIA[0-9A-Z]{16}\b)/g;
const HOST_RE = /(?<![A-Za-z0-9_/.@-])(?:[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?\.)+([A-Za-z]{2,24})(?![A-Za-z0-9_-])/g;

/** Extensions that look like a domain but are files (stack traces name them); keep them readable. */
const FILE_TLDS = new Set([
  'js', 'mjs', 'cjs', 'jsx', 'ts', 'tsx', 'json', 'css', 'map', 'md', 'mdx', 'sh', 'bash', 'py', 'rb', 'go', 'rs',
  'yml', 'yaml', 'toml', 'txt', 'log', 'html', 'htm', 'xml', 'lock', 'sql', 'env', 'pem', 'crt', 'ini', 'conf', 'cfg',
  'pid', 'sock', 'tmp', 'db', 'bak', 'zip', 'gz', 'tar', 'exe', 'dll', 'so', 'png', 'jpg', 'jpeg', 'gif', 'svg', 'ico',
  'woff', 'woff2', 'ttf', 'wasm',
]);

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function isIpv4(value: string): boolean {
  return value.split('.').every(part => Number(part) <= 255);
}

/** A candidate with a colon is only an address when it is unambiguous (a `::`, a hex letter, or 8 groups). */
function isIpv6(value: string): boolean {
  const groups = value.split(':');
  if (groups.length < 2) return false;
  if (!groups.every(group => group === '' || /^[0-9a-f]{1,4}$/i.test(group))) return false;
  if (value.includes('::')) return groups.length <= 8 && (value.match(/::/g) ?? []).length === 1;
  if (groups.length !== 8) return false;
  return /[a-f]/i.test(value) || groups.every(group => group.length === 4);
}

function nameRegExp(name: string): RegExp {
  return new RegExp(`(?<![A-Za-z0-9_])${escapeRegExp(name)}(?![A-Za-z0-9_])`, 'gi');
}

/** Names worth replacing: real strings, longest first so a longer name wins over a shorter prefix. */
function usableNames(names: readonly string[] | undefined): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const raw of names ?? []) {
    const name = String(raw ?? '').trim();
    if (name.length < 2 || name.length > 120) continue;
    const key = name.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(name);
  }
  return out.sort((a, b) => b.length - a.length);
}

/** Redact a single line or block of text. Never throws: a scrubber that fails must not break the report. */
export function scrub(text: string, options: ScrubOptions = {}): string {
  let out = String(text ?? '');
  if (!out) return out;
  out = out.replace(URL_RE, PLACEHOLDER.url);
  out = out.replace(EMAIL_RE, PLACEHOLDER.email);
  out = out.replace(UUID_RE, PLACEHOLDER.id);
  out = out.replace(IPV4_RE, match => (isIpv4(match) ? PLACEHOLDER.ip : match));
  out = out.replace(IPV6_RE, match => (isIpv6(match) ? PLACEHOLDER.ip : match));
  out = out.replace(AUTH_BEARER_RE, `$1$2Bearer ${PLACEHOLDER.secret}`);
  out = out.replace(BEARER_RE, `$1 ${PLACEHOLDER.secret}`);
  out = out.replace(SECRET_RE, (_match, key: string, separator: string) => `${key}${separator}${PLACEHOLDER.secret}`);
  out = out.replace(TOKEN_RE, PLACEHOLDER.secret);
  out = out.replace(HOST_RE, (match, tld: string) => (FILE_TLDS.has(tld.toLowerCase()) ? match : PLACEHOLDER.host));
  for (const name of usableNames(options.names)) out = out.replace(nameRegExp(name), PLACEHOLDER.name);
  return out;
}

/** Scrub each line; empty lines are kept so a stack trace stays readable. */
export function scrubLines(lines: readonly string[], options: ScrubOptions = {}): string[] {
  return lines.map(line => scrub(line, options));
}
