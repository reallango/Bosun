/** The index Tab (or Shift+Tab) moves to inside a dialog, wrapping at both ends. */
export function nextFocusIndex(current: number, count: number, backwards = false): number {
  if (count <= 0) return -1;
  if (current < 0 || current >= count) return backwards ? count - 1 : 0;
  return backwards ? (current - 1 + count) % count : (current + 1) % count;
}
