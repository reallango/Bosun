import { parseXml } from './xml';
import { fromCommunityEntry } from './community-apps';
import type { AppRecord } from './types';

type Obj = Record<string, unknown>;
const isObj = (v: unknown): v is Obj => !!v && typeof v === 'object' && !Array.isArray(v);

/**
 * An Unraid template file (`<Container version="2">`) as an app. The Community Apps feed is made of these files, so the same
 * mapping reads them. `<Config>` entries may sit directly under the root, like in the feed.
 */
export function fromTemplateXml(text: string): { ok: true; app: AppRecord } | { ok: false; error: string } {
  const parsed = parseXml(text);
  if (!parsed.ok) return parsed;
  const root = parsed.value.Container;
  if (!isObj(root)) return { ok: false, error: 'This is not an Unraid template (no <Container> element)' };
  const entry: Obj = { ...root };
  // A bare text child is a string; the feed entry mapping expects the same.
  if (typeof entry.Name !== 'string' || !entry.Name || typeof entry.Repository !== 'string' || !entry.Repository) {
    return { ok: false, error: 'The template has no Name or Repository' };
  }
  const app = fromCommunityEntry(entry);
  return { ok: true, app };
}
