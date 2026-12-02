/**
 * Shell command text with likely secrets hidden, for the copies kept in the audit log and in notifications (the approver
 * of a pending request still sees the full command). Builds on mask-secrets (env assignments, `--token x`) and adds the
 * shapes commands carry secrets in: `mysql -pX`, `sshpass -p X`, auth headers, URL passwords and query tokens, and
 * well-known token formats.
 */
import { MASK, maskCommandLine } from '@/lib/widgets/runtime/mask-secrets';

const TOKEN_SHAPES: RegExp[] = [
  /\b(?:ghp|gho|ghs|ghu|ghr)_[A-Za-z0-9]{20,}\b/g,
  /\bgithub_pat_[A-Za-z0-9_]{20,}\b/g,
  /\bsk-(?:[A-Za-z0-9_-]{20,})/g,
  /\bxox[abpr]-[A-Za-z0-9-]{10,}/g,
  /\bAKIA[0-9A-Z]{16}\b/g,
  /\bptr_[A-Za-z0-9+/=_.:-]{10,}(?![A-Za-z0-9+/=_.:-])/g, // a Portainer API token (standard base64: + / =)
  /\beyJ[A-Za-z0-9_-]{5,}\.[A-Za-z0-9_-]{5,}\.[A-Za-z0-9_-]+/g, // a JWT: base64url JSON header, payload, signature
];

/** Command text with likely secrets replaced by MASK. Spacing and line endings are kept. */
export function redactCommandText(text: string): string {
  let s = text.split(/(\r?\n)/).map((part, i) => (i % 2 ? part : maskCommandLine(part))).join('');
  // mysql -pSECRET / mariadb -p SECRET is not a password prompt only when the value is attached; sshpass -p takes the next word.
  s = s.replace(/\b((?:mysql|mariadb|mysqldump|mariadb-dump)\b[^\n|;&]*?\s-p)([^\s'"]+)/g, (_m, pre: string) => pre + MASK);
  s = s.replace(/\b(sshpass\s+-p\s*)([^\s'"]+)/g, (_m, pre: string) => pre + MASK);
  // Authorization: Bearer X / Basic X / Token X, and API key headers.
  s = s.replace(/\b(authorization\s*:\s*(?:(?:bearer|basic|token|digest)\s+)?)([^\s'"]+)/gi, (_m, pre: string) => pre + MASK);
  s = s.replace(/\b((?:x-api-key|x-auth-token|api-key|private-token)\s*:\s*)([^\s'"]+)/gi, (_m, pre: string) => pre + MASK);
  // https://user:password@host
  s = s.replace(/\b([a-z][a-z0-9+.-]*:\/\/[^\s/:@'"]+:)([^\s/@'"]+)(@)/gi, (_m, pre: string, _p: string, at: string) => pre + MASK + at);
  // ?token=X&password=Y in URLs and query strings.
  s = s.replace(/([?&](?:password|passwd|passphrase|pass|pwd|pw|token|access_token|secret|api_key|apikey|key)=)([^&\s'"#]+)/gi, (_m, pre: string) => pre + MASK);
  for (const re of TOKEN_SHAPES) s = s.replace(re, MASK);
  return s;
}
