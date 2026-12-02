import { useState, useEffect, useCallback, useRef } from 'react';
import { fetchWithAuth } from '@/lib/api/fetchWithAuth';
import { readJson } from '@/lib/api/readJson';
import { useWidgetFrame } from '@/components/dashboard/widget-context';

/** What a version 2 widget gets besides its data: what the state probe found, lookup values, its settings and the server. */
export interface WidgetDataExtra {
  state?: unknown;
  stateError?: string;
  lookups?: Record<string, string | null>;
  config?: Record<string, unknown>;
  server?: Record<string, unknown>;
  collectedAt?: string | null;
  /** The collector's `when` did not hold for this widget: nothing ran on the host (level 20). */
  notCollected?: boolean;
}

/**
 * Polls /api/widgets/:id/data. The enclosing WidgetFrame's "Refresh" action
 * triggers a forced (cache-bypassing) fetch through the same code path.
 */
export function useWidgetData(widgetId: string, refreshInterval: number = 15) {
  const [data, setData] = useState<unknown>(null);
  const [isLoading, setIsLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [unavailable, setUnavailable] = useState<string | null>(null);
  const [extra, setExtra] = useState<WidgetDataExtra>({});
  const mounted = useRef(true);
  const frame = useWidgetFrame();

  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
    };
  }, []);

  const fetchData = useCallback(async (force = false) => {
    try {
      const url = force ? `/api/widgets/${widgetId}/data?force=true` : `/api/widgets/${widgetId}/data`;
      const res = await fetchWithAuth(url);
      const json = await readJson<{ data?: unknown; unavailable?: string; error?: { message?: string } } & WidgetDataExtra>(res);
      if (!mounted.current) return;
      if (json.error) {
        setError(json.error.message || 'Request failed');
      } else {
        setData(json.data);
        setUnavailable(json.unavailable ?? null);
        setExtra({ state: json.state, stateError: json.stateError, lookups: json.lookups, config: json.config, server: json.server, collectedAt: json.collectedAt, notCollected: json.notCollected });
        setError(null);
      }
    } catch (err) {
      if (mounted.current) setError(err instanceof Error ? err.message : String(err));
    } finally {
      if (mounted.current) setIsLoading(false);
    }
  }, [widgetId]);

  useEffect(() => {
    fetchData();

    const interval = setInterval(() => {
      if (typeof document === 'undefined' || !document.hidden) fetchData();
    }, refreshInterval * 1000);
    return () => clearInterval(interval);
  }, [fetchData, refreshInterval]);

  useEffect(() => {
    const handleVisibility = () => {
      if (!document.hidden) fetchData();
    };
    document.addEventListener('visibilitychange', handleVisibility);
    return () => document.removeEventListener('visibilitychange', handleVisibility);
  }, [fetchData]);

  const refresh = useCallback(() => fetchData(true), [fetchData]);
  // A settings save changes the config (a look, a chart's metrics) but not the collected data: the cached row plus the
  // new config is enough, so reload without forcing a live collection.
  const reload = useCallback(() => fetchData(false), [fetchData]);

  // Let the frame's Refresh menu item drive a forced fetch for this widget.
  useEffect(() => {
    if (!frame) return;
    return frame.registerRefresh(refresh);
  }, [frame, refresh]);

  // A settings save asks the widget to render again with the new config at once.
  useEffect(() => {
    if (!frame?.registerReload) return;
    return frame.registerReload(reload);
  }, [frame, reload]);

  return { data, isLoading, error, refresh, reload, unavailable, extra };
}
