import { describe, expect, it } from 'vitest';
import { vncAuthResponse, vncDesKey } from './vnc-auth';

describe('vncAuthResponse', () => {
  it('matches the classic DES known-answer vector', () => {
    // The password whose bit-reversed bytes are the DES key 13 34 57 79 9B BC DF F1.
    const password = Buffer.from([0xc8, 0x2c, 0xea, 0x9e, 0xd9, 0x3d, 0xfb, 0x8f]).toString('latin1');
    expect(vncDesKey(password)).toEqual(Buffer.from('133457799bbcdff1', 'hex'));
    const challenge = Buffer.from('0123456789abcdef0123456789abcdef', 'hex');
    expect(vncAuthResponse(password, challenge)).toEqual(Buffer.from('85e813540f0ab40585e813540f0ab405', 'hex'));
  });

  it('rejects a challenge that is not 16 bytes', () => {
    expect(() => vncAuthResponse('x', Buffer.alloc(15))).toThrow(/16 bytes/);
  });
});

describe('vncDesKey', () => {
  it('pads a short password with zeroes and cuts a long one to eight bytes', () => {
    expect(vncDesKey('')).toEqual(Buffer.alloc(8));
    expect(vncDesKey('123456789')).toEqual(vncDesKey('12345678'));
  });

  it('bit-reverses every password byte', () => {
    // 'a' (0x61 = 0110 0001) reversed is 1000 0110 = 0x86.
    expect(vncDesKey('a')[0]).toBe(0x86);
  });
});
