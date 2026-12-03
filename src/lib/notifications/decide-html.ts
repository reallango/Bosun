/**
 * Self-contained HTML for /decide/<token>. No script, no stylesheet or font from anywhere else, no /_next asset:
 * Cloudflare Access only has to bypass this one path, and nothing on the page can load a resource outside it.
 */
import { redactCommandText } from '@/lib/security/redact-command';

export const INVALID_MESSAGE = 'This link is no longer valid. Open Bosun to see the request.';

const COMMAND_MAX = 2000;
const COMMAND_TRUNCATED = '… (open Bosun for the full command)';

const STYLE = `
:root { color-scheme: light dark; }
* { box-sizing: border-box; }
body { margin: 0; min-height: 100vh; display: flex; align-items: center; justify-content: center; padding: 24px;
  font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, Helvetica, Arial, sans-serif;
  background: #f5f5f4; color: #1c1917; }
main { width: 100%; max-width: 440px; background: #ffffff; border: 1px solid #e7e5e4; border-radius: 14px; padding: 24px;
  box-shadow: 0 10px 30px rgba(0,0,0,.08); }
h1 { margin: 0 0 4px; font-size: 20px; line-height: 1.3; }
p { margin: 8px 0; font-size: 15px; line-height: 1.45; }
.muted { color: #57534e; font-size: 13px; }
dl { margin: 16px 0; display: grid; grid-template-columns: max-content 1fr; gap: 6px 14px; font-size: 14px; }
dt { color: #57534e; }
dd { margin: 0; overflow-wrap: anywhere; }
.risk { font-weight: 600; }
pre { margin: 6px 0 0; padding: 10px; background: #f5f5f4; border-radius: 8px; overflow: auto; font-size: 12px;
  white-space: pre-wrap; overflow-wrap: anywhere; }
form { margin-top: 20px; }
label { display: block; font-size: 13px; color: #57534e; margin-bottom: 4px; }
input[type=text] { width: 100%; padding: 10px 12px; font-size: 16px; border: 1px solid #d6d3d1; border-radius: 8px; }
button { width: 100%; margin-top: 14px; padding: 12px 16px; font-size: 16px; font-weight: 600; border: 0;
  border-radius: 8px; cursor: pointer; }
.approve { background: #166534; color: #ffffff; }
.deny { background: #b91c1c; color: #ffffff; }
.error { margin-top: 14px; padding: 10px 12px; border-radius: 8px; background: #fef2f2; color: #991b1b; font-size: 14px; }
.warn { color: #991b1b; }
@media (prefers-color-scheme: dark) {
  body { background: #1c1917; color: #fafaf9; }
  main { background: #292524; border-color: #44403c; }
  .muted, dt, label { color: #a8a29e; }
  pre { background: #1c1917; }
  input[type=text] { background: #1c1917; color: #fafaf9; border-color: #57534e; }
}
`;

function esc(value: unknown): string {
  return String(value ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

/** The phone page is outside Cloudflare Access, so it gets the same redaction as the bell, plus a length cap. */
function phoneCommand(text: string | null): string {
  const redacted = redactCommandText(String(text ?? ''));
  return redacted.length <= COMMAND_MAX ? redacted : `${redacted.slice(0, COMMAND_MAX)}${COMMAND_TRUNCATED}`;
}

function page(title: string, body: string): string {
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="robots" content="noindex, nofollow">
<title>${esc(title)}</title>
<style>${STYLE}</style>
</head>
<body>
<main>${body}</main>
</body>
</html>`;
}

/** The one page every unusable token gets: unknown, expired, used, revoked, or a request already decided. */
export function renderInvalidPage(): string {
  return page('Bosun', `<h1>Bosun</h1><p>${esc(INVALID_MESSAGE)}</p>`);
}

/** A page for a token that is valid but the action cannot be done (rate limited, approver unavailable, wrong code). */
export function renderErrorPage(message: string): string {
  return page('Bosun', `<h1>Bosun</h1><p>${esc(message)}</p>`);
}

export interface DecideRequestView {
  requester: string;
  summary: string;
  permission_label: string;
  risk: string;
  server_name: string | null;
  reason: string | null;
  command: { command: string; as: 'user' | 'service'; container: string | null } | null;
  link_expires_at: string;
}

export interface DecidePageOptions {
  action: 'approve' | 'deny';
  request: DecideRequestView;
  requireTotp: boolean;
  error?: string | null;
  now?: number;
}

/** The confirmation page: what is asked, and one button (plus a code field when the setting asks for one). */
export function renderDecisionPage(opts: DecidePageOptions): string {
  const { action, request, requireTotp } = opts;
  const now = opts.now ?? Date.now();
  const minutes = Math.max(0, Math.round((Date.parse(request.link_expires_at) - now) / 60_000));
  const approve = action === 'approve';
  const who = request.requester;
  const riskClass = request.risk === 'high' ? 'risk warn' : 'risk';
  const rows = [
    `<dt>Asks</dt><dd>${esc(who)}</dd>`,
    `<dt>Request</dt><dd>${esc(request.summary)}</dd>`,
    `<dt>Permission</dt><dd>${esc(request.permission_label)} <span class="${riskClass}">(${esc(request.risk)} risk)</span></dd>`,
    request.server_name ? `<dt>Server</dt><dd>${esc(request.server_name)}</dd>` : '',
    request.command ? `<dt>Account</dt><dd>${request.command.as === 'service' ? 'Privileged service account' : 'Non-admin account'}${request.command.container ? ` in ${esc(request.command.container)}` : ''}</dd>` : '',
    request.reason ? `<dt>Reason</dt><dd>${esc(request.reason)}</dd>` : '',
    `<dt>This link</dt><dd>${minutes > 0 ? `expires in ${minutes} minute${minutes === 1 ? '' : 's'}` : 'expires soon'}</dd>`,
  ].filter(Boolean).join('\n');
  const command = request.command && request.command.command
    ? `<pre>${esc(phoneCommand(request.command.command))}</pre>`
    : '';
  const warning = request.command && request.command.as === 'service'
    ? '<p class="warn">This runs as the privileged service account.</p>'
    : '';
  const error = opts.error ? `<div class="error" role="alert">${esc(opts.error)}</div>` : '';
  const codeField = requireTotp
    ? `<label for="code">Two-factor code</label><input id="code" name="code" type="text" inputmode="numeric" autocomplete="one-time-code" maxlength="8" required>`
    : '';
  const label = approve ? 'Approve' : 'Deny';
  return page(`Bosun – ${label}`, `<h1>${approve ? 'Approve' : 'Deny'} this request?</h1>
<p class="muted">Review what is being asked before you confirm.</p>
<dl>
${rows}
</dl>
${command}
${warning}
${error}
<form method="post" action="">
<input type="hidden" name="confirm" value="1">
${codeField}
<button class="${approve ? 'approve' : 'deny'}" type="submit">${label}</button>
</form>
<p class="muted">This page never signs you in. The link works once and expires within the hour.</p>`);
}

/** What the phone shows after a decision. */
export function renderResultPage(ok: boolean, message: string): string {
  return page('Bosun', `<h1>${ok ? 'Done' : 'Not done'}</h1><p>${esc(message)}</p><p class="muted">You can close this page.</p>`);
}
