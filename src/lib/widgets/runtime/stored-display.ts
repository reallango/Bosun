/**
 * How a screen shows its stored datasets before the live load answers: the request entries, and the merge that keeps
 * whatever has arrived so far. Kept apart from the hook so the progressive behaviour can be tested without React.
 */
import { screenArgs, type ViewContext } from './layout';
import type { ScreenSpec } from './spec-screens';

export interface StoredEntry {
  alias: string;
  dataset: string;
  args: Record<string, unknown>;
  /** The widget instance whose stored settings fill the arguments the entry leaves out (level 36). */
  widget_id?: string;
}

/** The datasets a screen loads, with the arguments its context gives each one. */
export function storedEntries(screen: ScreenSpec, context: ViewContext, widgetId?: string): StoredEntry[] {
  return Object.entries(screen.load).map(([alias, l]) => ({
    alias, dataset: l.dataset, args: screenArgs(l.args, context), ...(widgetId ? { widget_id: widgetId } : {}),
  }));
}

/** One stored dataset as the batch route (or the single GET) returns it. */
export interface StoredPayload {
  data: unknown;
  collectedAt?: string;
}

/** What is shown while the live load runs. */
export interface StoredState {
  datasets: Record<string, unknown>;
  /** The newest collection time of the stored results shown (0 until one arrived). */
  loadedAt: number;
}

export const EMPTY_STORED: StoredState = { datasets: {}, loadedAt: 0 };

/**
 * Merge stored results that arrived (one batch, or one at a time) into what is already shown. A dataset that did not
 * arrive stays absent, so the live load below still fills it; the collection time is the newest one seen.
 */
export function applyStored(state: StoredState, arrived: Record<string, StoredPayload | undefined>): StoredState {
  const datasets = { ...state.datasets };
  let loadedAt = state.loadedAt;
  for (const [alias, payload] of Object.entries(arrived)) {
    if (!payload) continue;
    datasets[alias] = payload.data;
    const at = payload.collectedAt ? Date.parse(payload.collectedAt) : NaN;
    if (Number.isFinite(at)) loadedAt = Math.max(loadedAt, at);
  }
  return { datasets, loadedAt };
}
