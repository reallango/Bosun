import type { AppSummary } from './types';
import type { SearchOptions } from './provider';

export const DEFAULT_LIMIT = 30;
export const MAX_LIMIT = 100;

const words = (s: string): string[] => s.toLowerCase().split(/[^a-z0-9]+/).filter(Boolean);

/** How well one word matches the app: name beats image, image beats text. 0 means no match. */
function wordScore(app: AppSummary, nameWords: string[], w: string): number {
  const name = app.name.toLowerCase();
  if (name === w) return 100;
  if (name.startsWith(w)) return 60;
  if (nameWords.includes(w)) return 50;
  if (nameWords.some(n => n.startsWith(w))) return 40;
  if (name.includes(w)) return 30;
  if (app.image.toLowerCase().includes(w)) return 20;
  if (app.categories.some(c => c.toLowerCase().includes(w))) return 10;
  if (app.author.toLowerCase().includes(w)) return 8;
  if (app.overview.toLowerCase().includes(w)) return 5;
  return 0;
}

/** Search and page a list of summaries. Every word of the query must match; results are ordered by match, then popularity. */
export function searchApps(apps: AppSummary[], opts: SearchOptions): { apps: AppSummary[]; total: number } {
  const q = words(opts.query ?? '').slice(0, 8);
  const cat = (opts.category ?? '').trim().toLowerCase();
  const rows: { app: AppSummary; score: number }[] = [];
  for (const app of apps) {
    if (cat && !app.categories.some(c => c.toLowerCase() === cat || c.toLowerCase().startsWith(`${cat}:`))) continue;
    let score = 0;
    if (q.length) {
      const nameWords = words(app.name);
      let ok = true;
      for (const w of q) { const s = wordScore(app, nameWords, w); if (!s) { ok = false; break; } score += s; }
      if (!ok) continue;
    }
    rows.push({ app, score });
  }
  rows.sort((a, b) => b.score - a.score || b.app.popularity - a.app.popularity || a.app.name.localeCompare(b.app.name));
  const limit = Math.min(MAX_LIMIT, Math.max(1, Math.floor(opts.limit ?? DEFAULT_LIMIT)));
  const offset = Math.max(0, Math.floor(opts.offset ?? 0));
  return { total: rows.length, apps: rows.slice(offset, offset + limit).map(r => r.app) };
}
