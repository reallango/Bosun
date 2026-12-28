import crypto from 'crypto';

const ALGORITHM = 'aes-256-gcm';
const IV_LENGTH = 16;
const TAG_LENGTH = 16;
const KEY_LENGTH = 32;

export function deriveKey(masterKey: string): Buffer {
  const salt = 'bosun-ssh-key-encryption';
  return crypto.pbkdf2Sync(masterKey, salt, 100000, KEY_LENGTH, 'sha256');
}

/**
 * True when `value` decrypts with an already derived `key`. The GCM tag check is proof; the plaintext is discarded
 * and never returned, so a caller can recognise its own ciphertext without handling the secret.
 */
export function decryptsWithKey(value: string, key: Buffer): boolean {
  try {
    const combined = Buffer.from(value, 'base64');
    if (combined.length < IV_LENGTH + TAG_LENGTH) return false;
    const decipher = crypto.createDecipheriv(ALGORITHM, key, combined.subarray(0, IV_LENGTH));
    decipher.setAuthTag(combined.subarray(IV_LENGTH, IV_LENGTH + TAG_LENGTH));
    decipher.update(combined.subarray(IV_LENGTH + TAG_LENGTH));
    decipher.final();
    return true;
  } catch {
    return false;
  }
}

export function encrypt(plaintext: string, masterKey: string): string {
  const key = deriveKey(masterKey);
  const iv = crypto.randomBytes(IV_LENGTH);
  const cipher = crypto.createCipheriv(ALGORITHM, key, iv);
  let encrypted = cipher.update(plaintext, 'utf8', 'base64');
  encrypted += cipher.final('base64');
  const authTag = cipher.getAuthTag();
  const combined = Buffer.concat([iv, authTag, Buffer.from(encrypted, 'base64')]);
  return combined.toString('base64');
}

export function decrypt(encryptedBase64: string, masterKey: string): string {
  const key = deriveKey(masterKey);
  const combined = Buffer.from(encryptedBase64, 'base64');
  const iv = combined.subarray(0, IV_LENGTH);
  const authTag = combined.subarray(IV_LENGTH, IV_LENGTH + TAG_LENGTH);
  const encrypted = combined.subarray(IV_LENGTH + TAG_LENGTH);
  const decipher = crypto.createDecipheriv(ALGORITHM, key, iv);
  decipher.setAuthTag(authTag);
  let decrypted = decipher.update(encrypted, undefined, 'utf8');
  decrypted += decipher.final('utf8');
  return decrypted;
}

export function generateFingerprint(publicKey: string): string {
  const hash = crypto.createHash('sha256');
  hash.update(publicKey.trim());
  const digest = hash.digest('base64');
  return 'SHA256:' + digest.replace(/=+$/, '');
}