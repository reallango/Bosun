/**
 * A table view that joins a second list of the context (see `ViewJoin` in spec.ts). Each base row gets the first row of
 * the other list whose `on` fields equal its own, under `join.as`; a row without a match keeps its own fields only.
 *
 * The other list is usually a screen dataset. While it is loading or has failed, the table still shows its base rows:
 * the renderer shows a neutral placeholder in the cells that read the joined fields, and conditions on those fields are
 * false, so update actions stay hidden. Pure (no I/O).
 */
import { getPath, type ViewJoin } from './spec';
import type { Block } from './spec-v2';

export type JoinStatus = 'ready' | 'loading' | 'error';
export type JoinRow = Record<string, unknown>;

export interface JoinInput {
  spec: ViewJoin;
  /** The other list; only an array once it has loaded. */
  data: unknown;
  status: JoinStatus;
}

/** Does a base row match a row of the other list? Every pair of `on` must be equal (as text). */
export function matchJoinedRow(base: JoinRow, other: JoinRow, on: Record<string, string>): boolean {
  for (const [baseField, otherField] of Object.entries(on)) {
    const a = getPath(base, baseField);
    const b = getPath(other, otherField);
    if (a === undefined || a === null || b === undefined || b === null) return false;
    if (String(a) !== String(b)) return false;
  }
  return true;
}

/** Add the matching row of the other list to each base row under `join.spec.as`. */
export function joinRows<T extends JoinRow>(rows: T[], join: JoinInput | undefined | null): T[] {
  if (!join || join.status !== 'ready' || !Array.isArray(join.data)) return rows;
  const others = join.data.filter((row): row is JoinRow => !!row && typeof row === 'object' && !Array.isArray(row));
  if (!others.length) return rows;
  return rows.map(row => {
    const match = others.find(other => matchJoinedRow(row, other, join.spec.on));
    return match ? ({ ...row, [join.spec.as]: match } as T) : row;
  });
}

/** The load aliases a screen's table views join (`datasets.<alias>`), so the screen can paint before they arrive. */
export function joinedAliases(blocks: Block[]): Set<string> {
  const out = new Set<string>();
  const add = (path: string | undefined) => {
    if (!path || !path.startsWith('datasets.')) return;
    const alias = path.slice('datasets.'.length).split('.')[0];
    if (alias) out.add(alias);
  };
  const walk = (list: Block[]) => {
    for (const b of list) {
      if (b.type === 'tabs') for (const tab of b.tabs) walk(tab.blocks);
      else if (b.type === 'section') walk(b.blocks);
      else if (b.type === 'columns') for (const column of b.columns) walk(column.blocks);
      else if (b.type === 'view') add(b.view.join?.path);
    }
  };
  walk(blocks);
  return out;
}
