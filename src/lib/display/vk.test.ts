import { describe, expect, it } from 'vitest';
import { KEYSYM } from './keysym';
import { keysymToVk, vkEvents } from './vk';

describe('keysymToVk', () => {
  it('maps letters, digits, named keys and function keys', () => {
    expect(keysymToVk(0x41)).toBe(0x41); // A
    expect(keysymToVk(0x61)).toBe(0x41); // a -> VK_A
    expect(keysymToVk(0x30)).toBe(0x30);
    expect(keysymToVk(KEYSYM.return)).toBe(0x0d);
    expect(keysymToVk(KEYSYM.escape)).toBe(0x1b);
    expect(keysymToVk(KEYSYM.delete)).toBe(0x2e);
    expect(keysymToVk(0xffbe)).toBe(0x70); // F1
    expect(keysymToVk(0xffc9)).toBe(0x7b); // F12
  });

  it('maps US punctuation to the VK_OEM codes', () => {
    expect(keysymToVk(0x3b)).toBe(0xba); // ;
    expect(keysymToVk(0x3d)).toBe(0xbb); // =
    expect(keysymToVk(0x2c)).toBe(0xbc); // ,
    expect(keysymToVk(0x2d)).toBe(0xbd); // -
    expect(keysymToVk(0x2e)).toBe(0xbe); // .
    expect(keysymToVk(0x2f)).toBe(0xbf); // /
    expect(keysymToVk(0x60)).toBe(0xc0); // `
    expect(keysymToVk(0x5b)).toBe(0xdb); // [
    expect(keysymToVk(0x5c)).toBe(0xdc); // backslash
    expect(keysymToVk(0x5d)).toBe(0xdd); // ]
    expect(keysymToVk(0x27)).toBe(0xde); // '
  });

  it('returns null for a Unicode keysym the Windows keyboard API cannot press', () => {
    expect(keysymToVk(0x010000e9)).toBeNull();
  });
});

describe('vkEvents', () => {
  it('expands ctrl+alt+delete into press/release events', () => {
    expect(vkEvents('ctrl+alt+delete')).toEqual([
      { vk: 0x11, down: true }, { vk: 0x12, down: true }, { vk: 0x2e, down: true },
      { vk: 0x2e, down: false }, { vk: 0x12, down: false }, { vk: 0x11, down: false },
    ]);
  });

  it('keeps Shift for an upper-case letter and sends the letter VK', () => {
    expect(vkEvents('shift+a')).toEqual([
      { vk: 0x10, down: true }, { vk: 0x41, down: true },
      { vk: 0x41, down: false }, { vk: 0x10, down: false },
    ]);
  });

  it('maps Enter and a shifted symbol', () => {
    expect(vkEvents('enter')).toEqual([{ vk: 0x0d, down: true }, { vk: 0x0d, down: false }]);
    expect(vkEvents('!')).toEqual([
      { vk: 0x10, down: true }, { vk: 0x31, down: true },
      { vk: 0x31, down: false }, { vk: 0x10, down: false },
    ]);
  });

  it('refuses a key that has no Windows virtual-key code', () => {
    expect(() => vkEvents('é')).toThrow(/cannot be sent/);
  });
});
