/**
 * VNC authentication (RFB security type 2): the server sends a 16-byte challenge, the client DES-encrypts it with the
 * password (each password byte bit-reversed, padded or cut to 8 bytes) and sends the 16 bytes back.
 *
 * OpenSSL 3 refuses plain `des-ecb`, so single DES is done through 3DES with the same key three times
 * (E_K(D_K(E_K(x))) = E_K(x)); `des-ede3-ecb` is still in the default provider.
 */
import crypto from 'crypto';

/** The DES key VNC uses for a password: 8 bytes, each bit-reversed. */
export function vncDesKey(password: string): Buffer {
  const raw = Buffer.from(password, 'latin1');
  const key = Buffer.alloc(8);
  raw.copy(key, 0, 0, Math.min(8, raw.length));
  for (let i = 0; i < 8; i++) key[i] = reverseBits(key[i]);
  return key;
}

function reverseBits(byte: number): number {
  let out = 0;
  for (let i = 0; i < 8; i++) {
    out = (out << 1) | (byte & 1);
    byte >>= 1;
  }
  return out & 0xff;
}

/** Encrypt one 16-byte VNC challenge with a password. */
export function vncAuthResponse(password: string, challenge: Buffer): Buffer {
  if (challenge.length !== 16) throw new Error('The VNC challenge must be 16 bytes');
  const key = vncDesKey(password);
  const cipher = crypto.createCipheriv('des-ede3-ecb', Buffer.concat([key, key, key]), null);
  cipher.setAutoPadding(false);
  return Buffer.concat([cipher.update(challenge), cipher.final()]);
}
