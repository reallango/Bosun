/**
 * Windows virtual-key codes for the snapshot provider. The MCP tools keep speaking X11 keysyms (the same names the VNC
 * provider uses); this maps those keysyms to the VK codes Msvm_Keyboard.PressKey/ReleaseKey expects.
 */
import { charToKeysym, KEYSYM, parseKeyCombo } from './keysym';

export interface VkEvent { vk: number; down: boolean }

const NAMED: Record<number, number> = {
  [KEYSYM.backspace]: 0x08,
  [KEYSYM.tab]: 0x09,
  [KEYSYM.return]: 0x0d,
  [KEYSYM.escape]: 0x1b,
  [KEYSYM.insert]: 0x2d,
  [KEYSYM.delete]: 0x2e,
  [KEYSYM.home]: 0x24,
  [KEYSYM.end]: 0x23,
  [KEYSYM.pageup]: 0x21,
  [KEYSYM.pagedown]: 0x22,
  [KEYSYM.left]: 0x25,
  [KEYSYM.up]: 0x26,
  [KEYSYM.right]: 0x27,
  [KEYSYM.down]: 0x28,
  [KEYSYM.shift]: 0x10,
  [KEYSYM.control]: 0x11,
  [KEYSYM.alt]: 0x12,
  // AltGr is Ctrl+Alt on Windows; a single VK cannot express it, so the Alt key is the closest single modifier.
  [KEYSYM.altgr]: 0x12,
  [KEYSYM.super]: 0x5b,
  [KEYSYM.space]: 0x20,
  [KEYSYM.capslock]: 0x14,
  [KEYSYM.numlock]: 0x90,
  [KEYSYM.scrolllock]: 0x91,
};

/** US-layout punctuation: the keysym of the unshifted key -> VK_OEM_* code. */
const PUNCTUATION: Record<number, number> = {
  0x3b: 0xba, // ;
  0x3d: 0xbb, // =
  0x2c: 0xbc, // ,
  0x2d: 0xbd, // -
  0x2e: 0xbe, // .
  0x2f: 0xbf, // /
  0x60: 0xc0, // `
  0x5b: 0xdb, // [
  0x5c: 0xdc, // backslash
  0x5d: 0xdd, // ]
  0x27: 0xde, // '
};

export function keysymToVk(keysym: number): number | null {
  if (NAMED[keysym] !== undefined) return NAMED[keysym];
  if (keysym >= 0xffbe && keysym <= 0xffc9) return 0x70 + (keysym - 0xffbe); // F1..F12
  if (keysym >= 0x41 && keysym <= 0x5a) return keysym; // A..Z
  if (keysym >= 0x61 && keysym <= 0x7a) return keysym - 0x20;
  if (keysym >= 0x30 && keysym <= 0x39) return keysym;
  if (PUNCTUATION[keysym] !== undefined) return PUNCTUATION[keysym];
  return null;
}

/** The press/release events for a combination such as `ctrl+alt+delete` or `shift+a`. */
export function vkEvents(keys: string): VkEvent[] {
  const events: VkEvent[] = [];
  for (const e of parseKeyCombo(keys)) {
    const vk = keysymToVk(e.keysym);
    if (vk === null) throw new Error(`The key "${keys}" cannot be sent to a Windows guest.`);
    events.push({ vk, down: e.down });
  }
  return events;
}

/** The VK sequence that types `text` on a US keyboard, with Shift around upper case and shifted symbols. */
export function textToVkEvents(text: string): VkEvent[] {
  const out: VkEvent[] = [];
  for (const ch of String(text)) {
    const key = charToKeysym(ch);
    if (!key) continue;
    const vk = keysymToVk(key.keysym);
    if (vk === null) throw new Error(`The character "${ch}" cannot be typed into a Windows guest.`);
    if (key.shift) out.push({ vk: NAMED[KEYSYM.shift], down: true });
    out.push({ vk, down: true }, { vk, down: false });
    if (key.shift) out.push({ vk: NAMED[KEYSYM.shift], down: false });
  }
  return out;
}

/** Keep one keyseq call's events JSON small enough for the Windows command line, with 400 characters to spare. */
export const MAX_KEYSEQ_JSON_CHARS = 2000;

export function chunkVkEvents(events: VkEvent[], maxChars = MAX_KEYSEQ_JSON_CHARS): VkEvent[][] {
  const chunks: VkEvent[][] = [];
  let chunk: VkEvent[] = [];
  let length = 2; // []
  for (const event of events) {
    const size = JSON.stringify(event).length + (chunk.length ? 1 : 0);
    if (chunk.length && length + size > maxChars) {
      chunks.push(chunk);
      chunk = [];
      length = 2;
    }
    chunk.push(event);
    length += size;
  }
  if (chunk.length) chunks.push(chunk);
  return chunks;
}
