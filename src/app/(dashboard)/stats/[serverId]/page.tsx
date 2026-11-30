'use client';

import { useEffect, useState } from 'react';
import Link from 'next/link';
import { useParams } from 'next/navigation';
import Header from '@/components/layout/Header';
import { LineChart, SERIES_COLORS } from '@/components/charts/LineChart';
import { useMetricSeries, type MetricInfo } from '@/hooks/useMetrics';
import { fetchWithAuth } from '@/lib/api/fetchWithAuth';
import { StatsTimeControls, type StatsWindow } from '@/components/stats/StatsTimeControls';

interface ServerItem { id: string; name: string; hostname?: string }

/** One server's whole recorded history: a small chart per metric, with the same window controls as the fleet page. */
export default function ServerStatsPage() {
  const { serverId } = useParams<{ serverId: string }>();
  const [server, setServer] = useState<ServerItem | null>(null);
  const [catalog, setCatalog] = useState<MetricInfo[]>([]);
  const [range, setRange] = useState('24h');
  const [custom, setCustom] = useState<StatsWindow | null>(null);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    fetchWithAuth(`/api/servers/${encodeURIComponent(serverId)}`)
      .then(r => r.json())
      .then(j => setServer(j?.data?.server ?? j?.data ?? null))
      .catch(() => undefined);
    fetchWithAuth(`/api/metrics?serverId=${encodeURIComponent(serverId)}`)
      .then(r => r.json())
      .then(j => setCatalog(j?.data?.metrics ?? []))
      .catch(err => setError(String(err)));
  }, [serverId]);

  const metrics = catalog.map(m => m.metric);
  const { data, error: seriesError, loading } = useMetricSeries(serverId, metrics, range, custom ?? undefined);
  const shownError = error || seriesError;

  return (
    <>
      <Header title={server?.name || 'Server statistics'} />
      <div className="page max-w-[1500px] space-y-4">
        <div className="flex flex-wrap items-end justify-between gap-3">
          <div>
            <Link href="/stats" className="text-sm text-blue-600 hover:underline dark:text-blue-400">← All servers</Link>
            <p className="mt-1 text-sm text-gray-500">
              Every metric this host has recorded{server?.hostname ? ` · ${server.hostname}` : ''}. Drag across any chart to zoom.
            </p>
          </div>
          <StatsTimeControls range={range} custom={custom}
            onRange={r => { setCustom(null); setRange(r); }}
            onCustom={w => setCustom(w)} onReset={() => setCustom(null)} />
        </div>

        {shownError && <p className="text-sm text-red-600">{shownError}</p>}
        {!catalog.length && !loading && <p className="text-sm text-gray-500">No history recorded yet for this server.</p>}

        <div className="grid gap-3 md:grid-cols-2 xl:grid-cols-3">
          {catalog.map((m, i) => {
            const result = data?.series.find(s => s.metric === m.metric);
            const series = result ? [{
              key: m.metric,
              label: m.label,
              points: result.points,
              color: SERIES_COLORS[i % SERIES_COLORS.length],
            }] : [];
            return (
              <section key={m.metric} className="rounded-xl border border-gray-200 bg-white p-3 dark:border-gray-700 dark:bg-gray-900">
                <div className="mb-1 flex items-baseline justify-between gap-2">
                  <h2 className="truncate text-sm font-medium" title={m.label}>{m.label}</h2>
                  <span className="shrink-0 text-[11px] text-gray-500">{m.metric}</span>
                </div>
                <LineChart series={series} unit={m.unit}
                  from={data?.from ?? Math.floor(Date.now() / 1000) - 86400}
                  to={data?.to ?? Math.floor(Date.now() / 1000)}
                  yMax={m.unit === '%' ? 100 : undefined} height={130}
                  gapSec={Math.max((data?.step ?? 60) * 3, 120)}
                  onSelectRange={(from, to) => setCustom({ from, to })} />
              </section>
            );
          })}
        </div>
      </div>
    </>
  );
}
