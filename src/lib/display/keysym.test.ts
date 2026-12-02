import { describe, expect, it } from 'vitest';
import { KEYSYM, charToKeysym, isCtrlAltDelete, parseKeyCombo, textToKeyEvents } from './keysym';

describe('charToKeysym', () => {
  it('maps letters, digits and the keys typed without Shift', () => {
    expect(charToKeysym('a')).toEqual({ keysym: 0x61, shift: false });
    expect(charToKeysym('1')).toEqual({ keysym: 0x31, shift: false });
    expect(charToKeysym(' ')).toEqual({ keysym: 0x20, shift: false });
    expect(charToKeysym('-')).toEqual({ keysym: 0x2d, shift: false });
  });

  it('asks for Shift on upper case and shifted symbols', () => {
    expect(charToKeysym('A')).toEqual({ keysym: 0x41, shift: true });
    expect(charToKeysym('!')).toEqual({ keysym: 0x31, shift: true });
    expect(charToKeysym('+')).toEqual({ keysym: 0x3d, shift: true });
    expect(charToKeysym(':')).toEqual({ keysym: 0x3b, shift: true });
  });

  it('maps control characters to named keys and other Unicode to Unicode keysyms', () => {
    expect(charToKeysym('\n')).toEqual({ keysym: KEYSYM.return, shift: false });
    expect(charToKeysym('\t')).toEqual({ keysym: KEYSYM.tab, shift: false });
    expect(charToKeysym('\b')).toEqual({ keysym: KEYSYM.backspace, shift: false });
    expect(charToKeysym('é')).toEqual({ keysym: 0xe9, shift: false });
    expect(charToKeysym('€')).toEqual({ keysym: 0x010020ac, shift: false });
  });
});

describe('textToKeyEvents', () => {
  it('holds Shift only around the characters that need it', () => {
    const events = textToKeyEvents('aA!');
    expect(events).toEqual([
      { keysym: 0x61, down: true }, { keysym: 0x61, down: false },
      { keysym: KEYSYM.shift, down: true }, { keysym: 0x41, down: true }, { keysym: 0x41, down: false }, { keysym: KEYSYM.shift, down: false },
      { keysym: KEYSYM.shift, down: true }, { keysym: 0x31, down: true }, { keysym: 0x31, down: false }, { keysym: KEYSYM.shift, down: false },
    ]);
  });

  it('sends an upper-case letter as its upper-case keysym with Shift held', () => {
    expect(textToKeyEvents('Hello')).toEqual([
      { keysym: KEYSYM.shift, down: true }, { keysym: 0x48, down: true }, { keysym: 0x48, down: false }, { keysym: KEYSYM.shift, down: false },
      { keysym: 0x65, down: true }, { keysym: 0x65, down: false },
      { keysym: 0x6c, down: true }, { keysym: 0x6c, down: false },
      { keysym: 0x6c, down: true }, { keysym: 0x6c, down: false },
      { keysym: 0x6f, down: true }, { keysym: 0x6f, down: false },
    ]);
  });

  it('turns a newline into Return', () => {
    expect(textToKeyEvents('\n')).toEqual([{ keysym: KEYSYM.return, down: true }, { keysym: KEYSYM.return, down: false }]);
  });
});

describe('isCtrlAltDelete', () => {
  it('recognizes the Ctrl+Alt+Del aliases and ignores other combinations', () => {
    expect(isCtrlAltDelete('ctrl+alt+delete')).toBe(true);
    expect(isCtrlAltDelete('ctrl+alt+del')).toBe(true);
    expect(isCtrlAltDelete('control+alt+delete')).toBe(true);
    expect(isCtrlAltDelete('alt+ctrl+delete')).toBe(true);
    expect(isCtrlAltDelete('ctrl+delete')).toBe(false);
    expect(isCtrlAltDelete('ctrl+alt+shift+delete')).toBe(false);
    expect(isCtrlAltDelete('ctrl+alt+backspace')).toBe(false);
  });
});

describe('parseKeyCombo', () => {
  it('presses modifiers in order and releases them in reverse', () => {
    expect(parseKeyCombo('ctrl+alt+delete')).toEqual([
      { keysym: KEYSYM.control, down: true },
      { keysym: KEYSYM.alt, down: true },
      { keysym: KEYSYM.delete, down: true },
      { keysym: KEYSYM.delete, down: false },
      { keysym: KEYSYM.alt, down: false },
      { keysym: KEYSYM.control, down: false },
    ]);
  });

  it('accepts named keys, function keys, and Shift with a character', () => {
    expect(parseKeyCombo('enter')).toEqual([{ keysym: KEYSYM.return, down: true }, { keysym: KEYSYM.return, down: false }]);
    expect(parseKeyCombo('f2')).toEqual([{ keysym: 0xffbf, down: true }, { keysym: 0xffbf, down: false }]);
    expect(parseKeyCombo('capslock')).toEqual([{ keysym: KEYSYM.capslock, down: true }, { keysym: KEYSYM.capslock, down: false }]);
    expect(parseKeyCombo('shift+a')).toEqual([
      { keysym: KEYSYM.shift, down: true },
      { keysym: 0x41, down: true }, { keysym: 0x41, down: false },
      { keysym: KEYSYM.shift, down: false },
    ]);
  });

  it('rejects an empty combination, an unknown key, and two main keys', () => {
    expect(() => parseKeyCombo('')).toThrow(/empty/);
    expect(() => parseKeyCombo('ctrl')).toThrow(/non-modifier/);
    expect(() => parseKeyCombo('hyper+x')).toThrow(/Unknown key/);
    expect(() => parseKeyCombo('a+b')).toThrow(/more than one key/);
  });
});
