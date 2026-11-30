/**
 * Which widgets are on the page, for the "This page" section of a bug report. A dashboard widget frame and a
 * widget/screen page register themselves; the report dialog reads the list. No titles or names are kept: only the
 * widget type and its saved look.
 */
export interface PageWidgetEntry {
  type: string;
  look: string | null;
}

const STATE_KEY = '__bosunPageWidgets';

function registry(): Map<string, PageWidgetEntry> {
  const g = globalThis as unknown as Record<string, Map<string, PageWidgetEntry> | undefined>;
  if (!g[STATE_KEY]) g[STATE_KEY] = new Map();
  return g[STATE_KEY] as Map<string, PageWidgetEntry>;
}

/** Register one placement. Returns the unregister function for a cleanup effect. */
export function registerPageWidget(id: string, type: string, look: string | null): () => void {
  const entries = registry();
  entries.set(id, { type, look });
  return () => {
    if (entries.get(id)?.type === type) entries.delete(id);
  };
}

/** The page's widgets, one entry per type and look. */
export function listPageWidgets(): PageWidgetEntry[] {
  const seen = new Set<string>();
  const out: PageWidgetEntry[] = [];
  for (const { type, look } of Array.from(registry().values())) {
    if (!type) continue;
    const key = `${type}\u0000${look ?? ''}`;
    if (seen.has(key)) continue;
    seen.add(key);
    out.push({ type, look });
  }
  return out.sort((a, b) => a.type.localeCompare(b.type) || (a.look ?? '').localeCompare(b.look ?? ''));
}

/** Forget every registered widget (tests, or a navigation the cleanup did not cover). */
export function clearPageWidgets(): void {
  registry().clear();
}
