/**
 * One Files block at a time owns document-level keyboard actions. A dashboard can show several cards; the last block
 * the person touched is the one whose selection a Delete key at the document belongs to.
 */
let activeId: string | null = null;

export function claimActiveFilesBlock(id: string): void {
  activeId = id;
}

export function isActiveFilesBlock(id: string): boolean {
  return activeId === id;
}

export function releaseFilesBlock(id: string): void {
  if (activeId === id) activeId = null;
}

/** Tests start from a clean page; production blocks release themselves when they unmount. */
export function resetActiveFilesBlock(): void {
  activeId = null;
}
