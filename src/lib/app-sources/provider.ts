import type { AppRecord, AppSummary } from './types';

export interface SearchOptions {
  query?: string;
  category?: string;
  /** Default 30, at most 100. */
  limit?: number;
  offset?: number;
}

export interface SearchResult {
  apps: AppSummary[];
  /** Matches before limit and offset. */
  total: number;
  /** Unix seconds the source's list was built (0 when unknown). */
  updated: number;
  /** True when the list could not be refreshed and an older copy answered. */
  stale: boolean;
  /** Every category of the source, for a filter. */
  categories: string[];
  /** Shown instead of a list when the query is not one this source understands. */
  hint?: string;
}

/** One place apps come from (Unraid's Community Apps feed, a GitHub repository, ...). Each one maps its own format to `AppRecord`. */
export interface AppSourceProvider {
  id: string;
  label: string;
  description: string;
  /** The search box placeholder. */
  placeholder?: string;
  /** The source answers per search (a repository address, rate limited), so the picker searches on Enter, not while typing. */
  submit?: boolean;
  search(opts: SearchOptions): Promise<SearchResult>;
  /** The full record of one app, or null when the source no longer lists it. */
  get(id: string): Promise<AppRecord | null>;
}
