/**
 * X11 keysyms for the RFB KeyEvent message. A VNC server speaks keysyms, not characters: `type` maps each character
 * to the keysym of its key plus Shift when the character needs it on a US layout, and `key` expands combinations such
 * as `ctrl+alt+delete`.
 */

export interface KeyEventSpec { keysym: number; down: boolean }

export const KEYSYM = {
  backspace: 0xff08,
  tab: 0xff09,
  return: 0xff0d,
  escape: 0xff1b,
  insert: 0xff63,
  delete: 0xffff,
  home: 0xff50,
  end: 0xff57,
  pageup: 0xff55,
  pagedown: 0xff56,
  left: 0xff51,
  up: 0xff52,
  right: 0xff53,
  down: 0xff54,
  shift: 0xffe1,
  control: 0xffe3,
  alt: 0xffe9,
  altgr: 0xffea,
  super: 0xffeb,
  space: 0x20,
  capslock: 0xffe5,
  numlock: 0xff7f,
  scrolllock: 0xff14,
} as const;

/** The characters that need Shift on a US layout, mapped to the unshifted key they share. */
const SHIFTED: Record<string, string> = {
  '!': '1', '@': '2', '#': '3', '$': '4', '%': '5', '^': '6', '&': '7', '*': '8', '(': '9', ')': '0',
  '_': '-', '+': '=', '{': '[', '}': ']', '|': '\\', ':': ';', '"': "'", '<': ',', '>': '.', '?': '/', '~': '`',
};

/** Keys whose keysym is the character itself and that are typed without Shift. */
const UNSHIFTED = new Set([' ', '-', '=', '[', ']', '\\', ';', "'", ',', '.', '/', '`']);

/**
 * A character and whether Shift must be held to type it. Upper-case letters send the upper-case keysym: QEMU's VNC
 * server compares the keysym's case with the live Shift state and otherwise presses Caps Lock, which types the letter
 * back in lower case. Shifted symbols use their unshifted key; QEMU does not case-sync those.
 */
export function charToKeysym(ch: string): { keysym: number; shift: boolean } | null {
  if (ch === '\n' || ch === '\r') return { keysym: KEYSYM.return, shift: false };
  if (ch === '\t') return { keysym: KEYSYM.tab, shift: false };
  if (ch === '\b') return { keysym: KEYSYM.backspace, shift: false };
  if (ch === '\x1b') return { keysym: KEYSYM.escape, shift: false };
  const code = ch.codePointAt(0);
  if (code === undefined) return null;
  if (/^[a-z0-9]$/.test(ch)) return { keysym: code, shift: false };
  if (/^[A-Z]$/.test(ch)) return { keysym: code, shift: true };
  if (SHIFTED[ch]) return { keysym: SHIFTED[ch].charCodeAt(0), shift: true };
  if (UNSHIFTED.has(ch)) return { keysym: code, shift: false };
  // Latin-1 and other Unicode: the keysym is the code point (X11's Unicode keysyms use 0x01000000 | cp).
  return { keysym: code <= 0xff ? code : 0x01000000 | code, shift: false };
}

/** `ctrl+alt+delete` (or `ctrl+alt+del`, any modifier order): send it as the dedicated Ctrl+Alt+Del action. */
export function isCtrlAltDelete(keys: string): boolean {
  const tokens = String(keys).split('+').map(t => t.trim().toLowerCase()).filter(Boolean);
  if (tokens.length !== 3) return false;
  const count = (values: string[]) => tokens.filter(t => values.includes(t)).length;
  return count(['ctrl', 'control']) === 1 && count(['alt']) === 1 && count(['delete', 'del']) === 1;
}

/** The KeyEvent messages that type `text`, with Shift held only where a character needs it. */
export function textToKeyEvents(text: string): KeyEventSpec[] {
  const out: KeyEventSpec[] = [];
  for (const ch of String(text)) {
    const k = charToKeysym(ch);
    if (!k) continue;
    if (k.shift) out.push({ keysym: KEYSYM.shift, down: true });
    out.push({ keysym: k.keysym, down: true }, { keysym: k.keysym, down: false });
    if (k.shift) out.push({ keysym: KEYSYM.shift, down: false });
  }
  return out;
}

const MODIFIERS: Record<string, number> = {
  ctrl: KEYSYM.control, control: KEYSYM.control,
  alt: KEYSYM.alt, option: KEYSYM.alt,
  shift: KEYSYM.shift,
  super: KEYSYM.super, meta: KEYSYM.super, win: KEYSYM.super, cmd: KEYSYM.super,
  altgr: KEYSYM.altgr,
};

const NAMED: Record<string, number | string> = {
  enter: KEYSYM.return, return: KEYSYM.return,
  esc: KEYSYM.escape, escape: KEYSYM.escape,
  tab: KEYSYM.tab, space: KEYSYM.space, spacebar: KEYSYM.space,
  backspace: KEYSYM.backspace, bs: KEYSYM.backspace,
  delete: KEYSYM.delete, del: KEYSYM.delete, insert: KEYSYM.insert,
  home: KEYSYM.home, end: KEYSYM.end, pageup: KEYSYM.pageup, pagedown: KEYSYM.pagedown,
  left: KEYSYM.left, up: KEYSYM.up, right: KEYSYM.right, down: KEYSYM.down,
  capslock: KEYSYM.capslock, numlock: KEYSYM.numlock, scrolllock: KEYSYM.scrolllock,
  plus: '+',
};

/** `ctrl+alt+delete`, `enter`, `f2`: the KeyEvent messages that press and release the combination. */
export function parseKeyCombo(keys: string): KeyEventSpec[] {
  const tokens = String(keys).split('+').map(t => t.trim()).filter(Boolean);
  if (!tokens.length) throw new Error('keys is empty');
  const mods: number[] = [];
  let main: { keysym: number; shift: boolean } | null = null;
  for (const token of tokens) {
    const lower = token.toLowerCase();
    if (MODIFIERS[lower]) { if (!mods.includes(MODIFIERS[lower])) mods.push(MODIFIERS[lower]); continue; }
    if (NAMED[lower] === undefined && /^f([1-9]|1[0-2])$/.test(lower)) {
      if (main) throw new Error(`keys has more than one key: ${keys}`);
      main = { keysym: 0xffbe + Number(lower.slice(1)) - 1, shift: false };
      continue;
    }
    if (NAMED[lower] !== undefined) {
      if (main) throw new Error(`keys has more than one key: ${keys}`);
      const named = NAMED[lower];
      main = typeof named === 'number' ? { keysym: named, shift: false } : charToKeysym(named)!;
      continue;
    }
    if (token.length === 1) {
      if (main) throw new Error(`keys has more than one key: ${keys}`);
      main = charToKeysym(token);
      continue;
    }
    throw new Error(`Unknown key: ${token}`);
  }
  if (!main) throw new Error(`keys needs a non-modifier key: ${keys}`);
  const down = [...mods];
  if (main.shift && !down.includes(KEYSYM.shift)) down.push(KEYSYM.shift);
  // QEMU case-syncs A-Z with Shift, so a Shift-modified lower-case letter must go as its upper-case keysym.
  if (down.includes(KEYSYM.shift) && main.keysym >= 0x61 && main.keysym <= 0x7a) {
    main = { ...main, keysym: main.keysym - 0x20 };
  }
  const out: KeyEventSpec[] = down.map(keysym => ({ keysym, down: true }));
  out.push({ keysym: main.keysym, down: true }, { keysym: main.keysym, down: false });
  for (const keysym of [...down].reverse()) out.push({ keysym, down: false });
  return out;
}
