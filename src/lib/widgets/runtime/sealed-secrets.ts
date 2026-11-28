import { isSecretKey, maskArgs, maskCommandLine, maskEnvText, maskComposeText, type Replacer } from './mask-secrets';
import crypto from 'crypto';

export interface SealScope { serverId: string; target: string } // target: the container or stack name ('' when none)

export const SEALED_RE: RegExp = /bosun-sealed:([A-Za-z0-9_-]{16,})/g;

// Cache for encryption keys
const keyCache = new Map<string, Buffer>();

function getEncryptionKey(masterKey: string): Buffer {
  const cached = keyCache.get(masterKey);
  if (cached) return cached;
  
  const key = crypto.createHash('sha256').update(`bosun-sealed-secrets:${masterKey}`).digest();
  keyCache.set(masterKey, key);
  return key;
}

/** Encrypts JSON {v: value, s: scope.serverId, t: scope.target, e: expiry ms} with AES-256-GCM.
 *  Key = sha256 of ('bosun-sealed-secrets:' + masterKey) (crypto.createHash('sha256').update(...).digest()), computed once per masterKey and cached in a Map.
 *  Output: 'bosun-sealed:' + base64url(iv(12 bytes) + authTag(16 bytes) + ciphertext). Expiry = Date.now() + ttlMs (default 24 hours). */
export function sealValue(value: string, scope: SealScope, masterKey: string, ttlMs: number = 24 * 60 * 60 * 1000): string {
  const key = getEncryptionKey(masterKey);
  
  // Create JSON payload
  const payload = {
    v: value,
    s: scope.serverId,
    t: scope.target,
    e: Date.now() + ttlMs
  };
  
  const json = JSON.stringify(payload);
  const iv = crypto.randomBytes(12);
  
  // Use the correct crypto API for GCM mode
  const cipher = crypto.createCipherGCM('aes-256-gcm', key, iv);
  
  let encrypted = cipher.update(json, 'utf8', 'binary');
  encrypted += cipher.final('binary');
  const authTag = cipher.getAuthTag();
  
  // Combine iv + authTag + ciphertext and encode as base64url
  const combined = Buffer.concat([iv, authTag, Buffer.from(encrypted, 'binary')]);
  const encoded = combined.toString('base64url');
  
  return `bosun-sealed:${encoded}`;
}

/** Decrypts one token body (the part after 'bosun-sealed:'). Throws Error('A hidden value can no longer be used: enter it again.') when it cannot be decrypted, is expired, or its serverId/target differ from scope. */
export function openSealed(body: string, scope: SealScope, masterKey: string): string {
  const key = getEncryptionKey(masterKey);
  
  try {
    // Decode base64url
    const combined = Buffer.from(body, 'base64url');
    
    // Extract components
    const iv = combined.subarray(0, 12);
    const authTag = combined.subarray(12, 28);
    const ciphertext = combined.subarray(28);
    
    // Decrypt using the correct crypto API for GCM mode
    const decipher = crypto.createDecipherGCM('aes-256-gcm', key, iv);
    decipher.setAuthTag(authTag);
    decipher.setAAD(Buffer.from(''));
    
    let decrypted = decipher.update(ciphertext, 'binary', 'utf8');
    decrypted += decipher.final('utf8');
    
    // Parse JSON
    const payload = JSON.parse(decrypted);
    
    // Validate scope
    if (payload.s !== scope.serverId) {
      throw new Error('A hidden value can no longer be used: enter it again.');
    }
    
    if (payload.t !== scope.target) {
      throw new Error('A hidden value can no longer be used: enter it again.');
    }
    
    // Validate expiry
    if (payload.e < Date.now()) {
      throw new Error('A hidden value can no longer be used: enter it again.');
    }
    
    return payload.v;
  } catch (error) {
    if (error instanceof Error && error.message.includes('A hidden value can no longer be used')) {
      throw error;
    }
    throw new Error('A hidden value can no longer be used: enter it again.');
  }
}

/** Walk any JSON-like value and return a copy where secrets are replaced using `replace`:
 *  - an object property whose key passes isSecretKey and whose value is a non-empty string -> replace(value, key)
 *  - an array whose items are all strings -> maskArgs(array, replace)
 *  - any other string containing '\n' -> maskEnvText(maskComposeText(s, replace), replace)
 *  - any other string -> maskCommandLine(s, replace)
 *  - a string that already contains 'bosun-sealed:' is returned unchanged
 *  numbers, booleans, null unchanged. Do not modify the input. */
export function maskDeep<T>(data: T, replace: Replacer): T {
  if (data === null || typeof data !== 'object') {
    return data;
  }
  
  if (Array.isArray(data)) {
    // Check if all items are strings
    const allStrings = data.every(item => typeof item === 'string');
    if (allStrings) {
      return maskArgs(data as string[], replace) as unknown as T;
    }
    
    // Recursively process array elements
    return data.map(item => maskDeep(item, replace)) as unknown as T;
  }
  
  if (typeof data === 'object') {
    const result: any = {};
    for (const key in data) {
      if (Object.prototype.hasOwnProperty.call(data, key)) {
        const value = data[key];
        if (typeof value === 'string') {
          // Check if string already contains sealed secret
          if (value.includes('bosun-sealed:')) {
            result[key] = value;
          } else if (isSecretKey(key) && value !== '') {
            result[key] = replace(value, key);
          } else if (value.includes('\n')) {
            // For multiline strings, use maskEnvText and maskComposeText
            result[key] = maskEnvText(maskComposeText(value, replace), replace);
          } else {
            // For single line strings, use maskCommandLine
            result[key] = maskCommandLine(value, replace);
          }
        } else if (typeof value === 'object' && value !== null) {
          result[key] = maskDeep(value, replace);
        } else {
          result[key] = value;
        }
      }
    }
    return result;
  }
  
  return data;
}

/** maskDeep with replace = (v) => sealValue(v, scope, masterKey). */
export function sealDeep<T>(data: T, scope: SealScope, masterKey: string): T {
  return maskDeep(data, (value, key) => sealValue(value, scope, masterKey)) as T;
}

/** Walk any JSON-like value (strings, arrays, object values; object keys are left alone) and replace every 'bosun-sealed:<body>' inside strings with openSealed(body, scope, masterKey). Returns a copy. */
export function unsealDeep<T>(data: T, scope: SealScope, masterKey: string): T {
  if (data === null || typeof data !== 'object') {
    return data;
  }
  
  if (Array.isArray(data)) {
    return data.map(item => unsealDeep(item, scope, masterKey)) as unknown as T;
  }
  
  if (typeof data === 'object') {
    const result: any = {};
    for (const key in data) {
      if (Object.prototype.hasOwnProperty.call(data, key)) {
        const value = data[key];
        if (typeof value === 'string') {
          // Replace all sealed secrets in the string
          const replaced = value.replace(SEALED_RE, (_, body) => openSealed(body, scope, masterKey));
          result[key] = replaced;
        } else if (typeof value === 'object' && value !== null) {
          result[key] = unsealDeep(value, scope, masterKey);
        } else {
          result[key] = value;
        }
      }
    }
    return result;
  }
  
  return data;
}
