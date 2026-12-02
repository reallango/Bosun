import crypto from 'crypto';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  SECRET_MAX_LENGTH, SECRET_MIN_LENGTH, SECRET_SYMBOLS, SecretError,
  checkManualSecretValue, checkSecretCharset, checkSecretLength, checkSecretName,
  generateSecretValue, parseSecretRef, secretHandle,
} from './generate';

afterEach(() => vi.restoreAllMocks());

describe('secret names and handles', () => {
  it('accepts path-like names and builds the handle', () => {
    expect(checkSecretName('vm/test-win11/bosun-test')).toBe('vm/test-win11/bosun-test');
    expect(secretHandle('vm/test-win11/bosun-test')).toBe('secret:vm/test-win11/bosun-test');
    expect(parseSecretRef('secret:vm/test-win11/bosun-test')).toBe('vm/test-win11/bosun-test');
    expect(parseSecretRef('vm/test-win11/bosun-test')).toBe('vm/test-win11/bosun-test');
  });

  it('rejects names that are not lower-case, too long or empty', () => {
    for (const name of ['', 'Upper', '/leading', 'has space', 'a'.repeat(121)]) {
      expect(() => checkSecretName(name)).toThrow(SecretError);
    }
  });

  it('rejects path segments that a URL would normalise away', () => {
    for (const name of ['vm/../x', 'vm/./x', 'vm//x', 'vm/']) {
      expect(() => checkSecretName(name)).toThrow(SecretError);
    }
  });

  it('rejects a non-string reference', () => {
    expect(() => parseSecretRef(undefined)).toThrow(SecretError);
  });
});

describe('generated values', () => {
  it('uses the default length and charset', () => {
    const value = generateSecretValue();
    expect(value).toHaveLength(20);
    expect(value).toMatch(/[A-Z]/);
    expect(value).toMatch(/[a-z]/);
    expect(value).toMatch(/[0-9]/);
    expect(value.split('').some(c => SECRET_SYMBOLS.includes(c))).toBe(true);
  });

  it('honours the length and the alnum charset (no symbols)', () => {
    for (const length of [SECRET_MIN_LENGTH, 33, SECRET_MAX_LENGTH]) {
      const value = generateSecretValue(length, 'alnum');
      expect(value).toHaveLength(length);
      expect(value).toMatch(/^[A-Za-z0-9]+$/);
      expect(value).toMatch(/[A-Z]/);
      expect(value).toMatch(/[a-z]/);
      expect(value).toMatch(/[0-9]/);
    }
  });

  it('uses crypto.randomInt for every draw, not Math.random', () => {
    const randomInt = vi.spyOn(crypto, 'randomInt');
    const math = vi.spyOn(Math, 'random');
    generateSecretValue(24, 'alnum_symbols');
    expect(randomInt).toHaveBeenCalled();
    expect(math).not.toHaveBeenCalled();
  });

  it('refuses lengths and charsets outside the contract', () => {
    expect(() => checkSecretLength(11)).toThrow(SecretError);
    expect(() => checkSecretLength(129)).toThrow(SecretError);
    expect(() => checkSecretLength(20.5)).toThrow(SecretError);
    expect(() => checkSecretCharset('emoji')).toThrow(SecretError);
  });
});

describe('manual values', () => {
  it('accepts a one-line value and refuses control characters', () => {
    expect(checkManualSecretValue('correct horse battery staple!')).toBe('correct horse battery staple!');
    expect(() => checkManualSecretValue('line\nbreak')).toThrow(SecretError);
    expect(() => checkManualSecretValue('')).toThrow(SecretError);
    expect(() => checkManualSecretValue('a'.repeat(2001))).toThrow(SecretError);
  });
});
