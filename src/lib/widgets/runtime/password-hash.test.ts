import { describe, expect, it } from 'vitest';
import { sha512Crypt, isSha512Crypt, randomSalt } from './password-hash';
import { validateParamValues } from './script-run';
import { validateParam } from './spec-util';

// Vectors from openssl passwd -6 (the same output as crypt(3) on Linux and cloud-init's passwd: field).
describe('sha512Crypt', () => {
  it('matches the crypt(3) vectors, including the default rounds and a rounds= field', () => {
    expect(sha512Crypt('Hello world!', { salt: 'saltstring' }))
      .toBe('$6$saltstring$svn8UoSVapNtMuq1ukKS4tPQd8iKwSMHWjl/O817G3uBnIFNjnQJuesI68u4OTLiBFdcbYEdFCoEOfaS35inz1');
    expect(sha512Crypt('Hello world!', { salt: 'saltstringsaltst', rounds: 10000 }))
      .toBe('$6$rounds=10000$saltstringsaltst$OW1/O6BYHV6BcXZu8QVeXbDWra3Oeqh0sbHbbMCVNSnCM/UrjmM0Dp8vOuZeHBy/YTBmSK6H9qs/y3RnOaw5v.');
    expect(sha512Crypt('pässwörd', { salt: 'abcdefghijklmnop' }))
      .toBe('$6$abcdefghijklmnop$Z142AM4CbyHnvFikRKauX.vgsnvjYLvt4bZlZZZrlgVhDW0zltnUun6G9I5xvVirZ/Y9MRz96lJh5eoUicidR.');
  });

  it('uses at most 16 salt characters, as crypt(3) does', () => {
    expect(sha512Crypt('x', { salt: '12345678901234567890' }))
      .toBe('$6$1234567890123456$ykbnsvd230krCviGZzkR8m8cwCcay7ILhmtCVq9SB1c3DvSOrWQgqeo7.2yGAQVdBuBA6lgk31v.0KlrwADhA.');
  });

  it('makes a random 16-character salt, so the same password hashes differently', () => {
    const a = sha512Crypt('same password');
    const b = sha512Crypt('same password');
    expect(a).not.toBe(b);
    expect(a).toMatch(/^\$6\$.{16}\$.{86}$/);
    expect(isSha512Crypt(a)).toBe(true);
    expect(isSha512Crypt('plain text')).toBe(false);
    expect(randomSalt()).toMatch(/^[./0-9A-Za-z]{16}$/);
  });
});

describe('a script parameter with hash: sha512-crypt', () => {
  const declared = { password: { type: 'text', maxLength: 128, maxLines: 1, hash: 'sha512-crypt' } } as const;

  it('is validated as text and then hashed in core, so the script only sees the hash', () => {
    const out = validateParamValues(declared, { password: 'correct horse battery staple' });
    expect(out.password).toMatch(/^\$6\$.{16}\$.{86}$/);
    expect(out.password).not.toContain('correct');
  });

  it('leaves an empty value empty (the form may ask for an SSH key instead)', () => {
    const out = validateParamValues({ password: { ...declared.password, default: '' } }, {});
    expect(out.password).toBe('');
  });

  it('never hashes an already hashed value a second time', () => {
    const once = validateParamValues(declared, { password: 'secret' }).password;
    expect(validateParamValues(declared, { password: once }).password).toBe(once);
  });

  it('is refused on a number parameter and with an unknown algorithm', () => {
    expect(validateParam('p', { type: 'number', min: 1, max: 2, hash: 'sha512-crypt' }, 'w').ok).toBe(false);
    expect(validateParam('p', { type: 'text', maxLength: 10, maxLines: 1, hash: 'md5' }, 'w').ok).toBe(false);
    const ok = validateParam('p', { type: 'text', maxLength: 10, maxLines: 1, hash: 'sha512-crypt' }, 'w');
    expect(ok.ok && ok.value.type === 'text' && ok.value.hash).toBe('sha512-crypt');
  });
});
