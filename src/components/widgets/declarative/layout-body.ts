/** The class of the wrapper around a layout block that fills a widget's body. Pure, so the flex chain the list scrolls in
 * can be checked without a DOM. */

export interface BodyBlockLike { type: string; view?: { type?: string } }

export const fillsBody = (b: BodyBlockLike): boolean =>
  b.type === 'stat' || b.type === 'gauges' || b.type === 'meters' || b.type === 'terminal' || b.type === 'files'
  || (b.type === 'view' && (b.view?.type === 'list' || b.view?.type === 'table' || b.view?.type === 'chart'));

export const FILLED_BODY_CLASS = 'flex min-h-0 flex-1 flex-col overflow-hidden';

/** A fields view fills the body without clipping: its list compresses to the box, and the outer body scrolls if the floor cannot fit. */
export const FIELDS_BODY_CLASS = 'flex min-h-0 flex-1 flex-col';

export function bodyBlockClass(fill: boolean, block: BodyBlockLike): string | undefined {
  // A kv block is the same list of labelled values as a fields view, so it gets the same fitting.
  if (fill && (block.type === 'kv' || (block.type === 'view' && block.view?.type === 'fields'))) return FIELDS_BODY_CLASS;
  if (fill && fillsBody(block)) return FILLED_BODY_CLASS;
  if (fill && block.type === 'info') return 'mt-auto shrink-0';
  return undefined;
}
