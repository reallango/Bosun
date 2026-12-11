/** Types for the platform chain helper (src/lib/widgets/runtime/platform-chain.js). */

/** Replace the parent map (the adapter registry does this whenever the loaded OS packages change). */
export function setPlatformParents(next?: Record<string, string> | Map<string, string> | null): void;
/** The chain for a platform id: `[id]`, or `[id, parent]` when the OS package extends another. */
export function platformChain(id?: string | null): string[];
/** The parent of a platform id, or null. */
export function platformParent(id?: string | null): string | null;
