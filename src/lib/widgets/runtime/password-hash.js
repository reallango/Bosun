'use strict';

/**
 * SHA-512 crypt (the `$6$...` hash in /etc/shadow and cloud-init `passwd:`), so a package can ask for a password
 * without its script ever seeing it: core hashes the value while it validates the script's parameters, and only the
 * hash reaches the host. Pure Node, no native module (a Windows host has no crypt(3)).
 *
 * The algorithm is Ulrich Drepper's SHA-crypt specification; the encoding table is glibc's.
 */

const crypto = require('crypto');

const B64 = './0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz';
const SALT_MAX = 16;
const DEFAULT_ROUNDS = 5000;
const MIN_ROUNDS = 1000;
const MAX_ROUNDS = 999999999;
const HASH_RE = /^\$6\$(?:rounds=\d+\$)?[^$]{1,16}\$[./0-9A-Za-z]{86}$/;

// glibc's byte order for the last digest: three bytes per four characters, then the last byte on its own.
const PERM = [
  [0, 21, 42], [22, 43, 1], [44, 2, 23], [3, 24, 45], [25, 46, 4],
  [47, 5, 26], [6, 27, 48], [28, 49, 7], [50, 8, 29], [9, 30, 51],
  [31, 52, 10], [53, 11, 32], [12, 33, 54], [34, 55, 13], [56, 14, 35],
  [15, 36, 57], [37, 58, 16], [59, 17, 38], [18, 39, 60], [40, 61, 19],
  [62, 20, 41],
];

const sha512 = (buf) => crypto.createHash('sha512').update(buf).digest();

function b64From24(b2, b1, b0, count, out) {
  let word = (b2 << 16) | (b1 << 8) | b0;
  for (let i = 0; i < count; i += 1) {
    out.push(B64[word & 0x3f]);
    word >>= 6;
  }
}

/** A random salt of the allowed alphabet (the default is 16 characters, as crypt(3) uses). */
function randomSalt(length = SALT_MAX) {
  const n = Math.max(1, Math.min(SALT_MAX, Math.floor(length)));
  const bytes = crypto.randomBytes(n);
  let out = '';
  for (let i = 0; i < n; i += 1) out += B64[bytes[i] & 0x3f];
  return out;
}

/**
 * The `$6$` hash of `password`. `opts.salt` makes it reproducible (tests); otherwise a random one is used.
 * `opts.rounds` defaults to 5000 (written without a `rounds=` field, as crypt(3) does).
 */
function sha512Crypt(password, opts = {}) {
  const pw = Buffer.from(String(password), 'utf8');
  let salt = String(opts.salt === undefined ? randomSalt() : opts.salt).split('$')[0].slice(0, SALT_MAX);
  if (salt === '') salt = randomSalt();
  const saltBuf = Buffer.from(salt, 'utf8');
  let rounds = opts.rounds === undefined ? DEFAULT_ROUNDS : Math.floor(Number(opts.rounds));
  if (!Number.isFinite(rounds)) rounds = DEFAULT_ROUNDS;
  rounds = Math.max(MIN_ROUNDS, Math.min(MAX_ROUNDS, rounds));
  const prefix = rounds === DEFAULT_ROUNDS ? '$6$' : `$6$rounds=${rounds}$`;

  const b = sha512(Buffer.concat([pw, saltBuf, pw]));
  const a = crypto.createHash('sha512');
  a.update(pw);
  a.update(saltBuf);
  let left = pw.length;
  while (left > 64) { a.update(b); left -= 64; }
  a.update(b.subarray(0, left));
  for (let i = pw.length; i > 0; i >>= 1) a.update((i & 1) ? b : pw);
  let digest = a.digest();

  const dp = sha512(Buffer.concat(Array(pw.length).fill(pw)));
  const p = Buffer.alloc(pw.length);
  for (let i = 0; i < p.length; i += 1) p[i] = dp[i % 64];

  const ds = sha512(Buffer.concat(Array(16 + digest[0]).fill(saltBuf)));
  const s = Buffer.alloc(saltBuf.length);
  for (let i = 0; i < s.length; i += 1) s[i] = ds[i % 64];

  for (let i = 0; i < rounds; i += 1) {
    const h = crypto.createHash('sha512');
    h.update((i & 1) ? p : digest);
    if (i % 3) h.update(s);
    if (i % 7) h.update(p);
    h.update((i & 1) ? digest : p);
    digest = h.digest();
  }

  const out = [];
  for (const [x, y, z] of PERM) b64From24(digest[x], digest[y], digest[z], 4, out);
  b64From24(0, 0, digest[63], 2, out);
  return `${prefix}${salt}$${out.join('')}`;
}

/** Is this already a SHA-512 crypt hash? A validated value that is one is never hashed a second time. */
const isSha512Crypt = (value) => HASH_RE.test(String(value));

module.exports = { sha512Crypt, isSha512Crypt, randomSalt, DEFAULT_ROUNDS };
