/**
 * Secret names, handles and generated values. Pure (no database): the caller stores the value encrypted.
 *
 * A handle is `secret:<name>`; an MCP tool may also pass the bare name. Names are stable, lower-case and may carry a
 * path (`vm/test-win11/bosun-test`). Generated values are built with crypto.randomInt and always contain an upper-case
 * letter, a lower-case letter and a digit, plus a symbol when the charset asks for one, so Windows complexity rules
 * pass.
 */
import crypto from 'crypto';

export const SECRET_NAME_RE = /^[a-z0-9][a-z0-9._/-]{0,119}$/;
export const SECRET_HANDLE_PREFIX = 'secret:';
export const SECRET_MIN_LENGTH = 12;
export const SECRET_MAX_LENGTH = 128;
export const SECRET_DEFAULT_LENGTH = 20;
export const SECRET_MAX_MANUAL_LENGTH = 2000;

/** Symbols that type on a US keyboard (Shift plus a key, never a dead key). */
export const SECRET_SYMBOLS = '!@#$%^*-_=+.?';

export type SecretCharset = 'alnum' | 'alnum_symbols';
export const SECRET_CHARSETS: readonly SecretCharset[] = ['alnum', 'alnum_symbols'];
export const SECRET_DEFAULT_CHARSET: SecretCharset = 'alnum_symbols';

const UPPER = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ';
const LOWER = 'abcdefghijklmnopqrstuvwxyz';
const DIGITS = '0123456789';

export class SecretError extends Error {
  readonly status: number;
  readonly code: string;

  constructor(message: string, status = 400, code = 'INVALID_SECRET') {
    super(message);
    this.name = 'SecretError';
    this.status = status;
    this.code = code;
  }
}

export function secretHandle(name: string): string {
  return `${SECRET_HANDLE_PREFIX}${name}`;
}

function nameError(): SecretError {
  return new SecretError('A secret name is 1-120 characters: lower-case letters, digits, dot, underscore, slash or dash, starting with a letter or digit; path segments may not be empty, "." or ".."');
}

function checkName(name: string): string {
  // The extra segment rule keeps a name addressable as URL path segments (a ".." segment would be normalised away).
  if (!SECRET_NAME_RE.test(name) || name.split('/').some(segment => !segment || segment === '.' || segment === '..')) throw nameError();
  return name;
}

/** The bare name from a handle (`secret:<name>`) or a bare name. Throws for anything that is not a valid name. */
export function parseSecretRef(ref: unknown): string {
  if (typeof ref !== 'string') throw new SecretError('A secret name or handle is required');
  const raw = ref.trim();
  return checkName(raw.startsWith(SECRET_HANDLE_PREFIX) ? raw.slice(SECRET_HANDLE_PREFIX.length) : raw);
}

export function checkSecretName(name: unknown): string {
  if (typeof name !== 'string') throw new SecretError('name is required');
  return checkName(name);
}

export function checkSecretLength(length: unknown): number {
  if (length === undefined || length === null || length === '') return SECRET_DEFAULT_LENGTH;
  const n = Number(length);
  if (!Number.isInteger(n) || n < SECRET_MIN_LENGTH || n > SECRET_MAX_LENGTH) {
    throw new SecretError(`length must be a whole number from ${SECRET_MIN_LENGTH} to ${SECRET_MAX_LENGTH}`);
  }
  return n;
}

export function checkSecretCharset(charset: unknown): SecretCharset {
  if (charset === undefined || charset === null || charset === '') return SECRET_DEFAULT_CHARSET;
  if (charset !== 'alnum' && charset !== 'alnum_symbols') throw new SecretError('charset must be "alnum" or "alnum_symbols"');
  return charset;
}

function pick(alphabet: string): string {
  return alphabet[crypto.randomInt(alphabet.length)];
}

function shuffle(chars: string[]): string[] {
  for (let i = chars.length - 1; i > 0; i--) {
    const j = crypto.randomInt(i + 1);
    [chars[i], chars[j]] = [chars[j], chars[i]];
  }
  return chars;
}

/**
 * A random value of exactly `length` characters. Every class the charset promises appears at least once; the rest is
 * drawn from the union, then the whole string is shuffled so the guaranteed characters are not in fixed positions.
 */
export function generateSecretValue(length: unknown = SECRET_DEFAULT_LENGTH, charset: unknown = SECRET_DEFAULT_CHARSET): string {
  const n = checkSecretLength(length);
  const set = checkSecretCharset(charset);
  const required = [pick(UPPER), pick(LOWER), pick(DIGITS)];
  if (set === 'alnum_symbols') required.push(pick(SECRET_SYMBOLS));
  const alphabet = UPPER + LOWER + DIGITS + (set === 'alnum_symbols' ? SECRET_SYMBOLS : '');
  const chars = [...required];
  while (chars.length < n) chars.push(pick(alphabet));
  return shuffle(chars).join('');
}

/** A manually entered value must be one line and fit in the encrypted column. */
export function checkManualSecretValue(value: unknown): string {
  if (typeof value !== 'string' || value.length === 0) throw new SecretError('value must be text');
  if (value.length > SECRET_MAX_MANUAL_LENGTH) throw new SecretError(`value can be at most ${SECRET_MAX_MANUAL_LENGTH} characters`);
  if (/[\u0000-\u001f\u007f]/.test(value)) throw new SecretError('value must be on one line');
  return value;
}
