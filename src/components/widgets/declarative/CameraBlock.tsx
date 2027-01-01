'use client';

import { useCallback, useEffect, useRef, useState } from 'react';
import { Camera, CameraOff } from 'lucide-react';
import { fetchWithAuth } from '@/lib/api/fetchWithAuth';
import { readJson } from '@/lib/api/readJson';

/**
 * A widget's camera (level 36): `live` shows the stream, `latest` the newest kept or recorded picture, and `history` adds
 * a strip of the kept pictures with their times.
 *
 * The live stream is an `img` fed by `multipart/x-mixed-replace`: the browser replaces the picture as parts arrive, so no
 * script and no WebSocket are needed. A connection lasts fifteen minutes on the server, so the page reconnects by itself
 * every fourteen — only while it is visible, because a hidden tab stops the stream instead of holding a host process.
 */
interface KeptPicture { id: string; at: number; size: number }

const RECONNECT_MS = 14 * 60 * 1000;
const LATEST_REFRESH_MS = 5000;
const HISTORY_REFRESH_MS = 30_000;
const HISTORY_STRIP = 24;

/** One camera URL: the widget instance whose settings apply, plus whatever the endpoint needs (a time, a picture id). */
function cameraUrl(serverId: string, widgetType: string, widgetId: string | undefined, suffix: string, extra: Record<string, string> = {}): string {
  const query = new URLSearchParams();
  if (widgetId) query.set('widget_id', widgetId);
  for (const [name, value] of Object.entries(extra)) query.set(name, value);
  const qs = query.toString();
  return `/api/servers/${encodeURIComponent(serverId)}/widget-camera/${encodeURIComponent(widgetType)}${suffix}${qs ? `?${qs}` : ''}`;
}

function clockOf(at: number): string {
  return new Date(at).toLocaleString(undefined, { dateStyle: 'short', timeStyle: 'medium' });
}

/** Nothing to show yet, one sentence and not an error dialog: a camera that is off is a normal thing. */
function CameraNote({ text }: { text: string }) {
  return (
    <div className="flex items-center gap-1.5 text-xs text-muted-foreground">
      <CameraOff className="size-3.5 shrink-0" aria-hidden />
      <span>{text}</span>
    </div>
  );
}

function LiveView({ src }: { src: string }) {
  const [visible, setVisible] = useState(() => typeof document === 'undefined' || document.visibilityState === 'visible');
  const [attempt, setAttempt] = useState(0);
  const [broken, setBroken] = useState(false);
  const failures = useRef(0);

  // A hidden tab stops the stream: the host process is shared by every viewer, so an unseen one must not hold it.
  useEffect(() => {
    if (typeof document === 'undefined') return;
    const onVisibility = () => setVisible(document.visibilityState === 'visible');
    document.addEventListener('visibilitychange', onVisibility);
    return () => document.removeEventListener('visibilitychange', onVisibility);
  }, []);

  // The server ends a live connection after fifteen minutes: reconnect before that, and only while visible.
  useEffect(() => {
    if (!visible || broken) return;
    const timer = setTimeout(() => setAttempt(n => n + 1), RECONNECT_MS);
    return () => clearTimeout(timer);
  }, [visible, broken, attempt]);

  // Coming back to the tab starts a fresh picture at once instead of showing what was there before.
  const wasVisible = useRef(visible);
  useEffect(() => {
    if (visible && !wasVisible.current) setAttempt(n => n + 1);
    wasVisible.current = visible;
  }, [visible]);

  if (!visible) return <CameraNote text="The live view is paused while this tab is hidden." />;
  if (broken) return <CameraNote text="The live view could not be opened. The camera may be switched off, or you may not have permission to see it." />;
  return (
    <div className="overflow-hidden rounded border border-border bg-black">
      {/* eslint-disable-next-line @next/next/no-img-element */}
      <img
        key={`${src}#${attempt}`}
        src={src}
        alt="Live picture of the camera"
        className="max-h-[420px] w-full object-contain"
        onLoad={() => { failures.current = 0; }}
        onError={() => {
          // One failure is a reconnect; a camera that keeps failing is off, and a retry loop would only cost host time.
          failures.current += 1;
          if (failures.current >= 3) setBroken(true);
        }}
      />
    </div>
  );
}

function LatestView({ url, history }: { url: (suffix: string, extra?: Record<string, string>) => string; history: boolean }) {
  const [tick, setTick] = useState(0);
  const [failed, setFailed] = useState(false);
  const [kept, setKept] = useState<KeptPicture[] | null>(null);
  const [picked, setPicked] = useState<string | null>(null);
  const [problem, setProblem] = useState<string | null>(null);

  useEffect(() => {
    const timer = setInterval(() => setTick(n => n + 1), LATEST_REFRESH_MS);
    return () => clearInterval(timer);
  }, []);

  const loadHistory = useCallback(async () => {
    if (!history) return;
    try {
      const res = await fetchWithAuth(url('/history'), { cache: 'no-store' });
      if (!res.ok) return;
      const body = await readJson<{ data?: { pictures?: KeptPicture[]; problem?: string | null } }>(res);
      setKept(body.data?.pictures ?? []);
      setProblem(body.data?.problem ?? null);
    } catch { /* the strip simply stays as it was */ }
  }, [url, history]);

  useEffect(() => {
    if (!history) return;
    void loadHistory();
    const timer = setInterval(() => void loadHistory(), HISTORY_REFRESH_MS);
    return () => clearInterval(timer);
  }, [history, loadHistory]);

  if (failed && !kept?.length) return <CameraNote text="No picture yet. Bosun keeps one while the camera is recording." />;
  const shown = picked ? url(`/history/${encodeURIComponent(picked)}`) : url('/latest', { t: String(tick) });
  const index = kept && picked ? kept.findIndex(k => k.id === picked) : -1;
  return (
    <div className="space-y-2">
      <div className="overflow-hidden rounded border border-border bg-black">
        {/* eslint-disable-next-line @next/next/no-img-element */}
        <img
          key={shown}
          src={shown}
          alt="Newest picture of the camera"
          className="max-h-[420px] w-full object-contain"
          onLoad={() => setFailed(false)}
          onError={() => setFailed(true)}
        />
      </div>
      {picked && <div className="flex items-center justify-between text-xs text-muted-foreground"><span>{clockOf(kept?.[index]?.at ?? 0)}</span><button type="button" className="underline" onClick={() => setPicked(null)}>Back to the newest</button></div>}
      {history && problem && <CameraNote text={problem} />}
      {history && !!kept?.length && (
        <div className="space-y-1">
          <div className="flex gap-1 overflow-x-auto pb-1">
            {kept.slice(-HISTORY_STRIP).map(k => (
              <button key={k.id} type="button" onClick={() => setPicked(k.id)} title={clockOf(k.at)}
                className={`shrink-0 overflow-hidden rounded border ${picked === k.id ? 'border-primary' : 'border-border'}`}>
                {/* eslint-disable-next-line @next/next/no-img-element */}
                <img src={url(`/history/${encodeURIComponent(k.id)}`)} alt={clockOf(k.at)} loading="lazy" className="size-16 object-cover" />
              </button>
            ))}
          </div>
          {kept.length > 1 && (
            <input
              type="range" min={0} max={kept.length - 1} value={index < 0 ? kept.length - 1 : index}
              onChange={e => setPicked(kept[Number(e.target.value)]?.id ?? null)}
              aria-label="Kept pictures, oldest first" className="w-full accent-primary"
            />
          )}
        </div>
      )}
    </div>
  );
}

export function CameraBlock({ block, serverId, widgetType, widgetId }: {
  block: { mode: 'live' | 'latest'; history: boolean };
  serverId?: string;
  widgetType?: string;
  widgetId?: string;
}) {
  const url = useCallback(
    (suffix: string, extra: Record<string, string> = {}) => cameraUrl(serverId ?? '', widgetType ?? '', widgetId, suffix, extra),
    [serverId, widgetType, widgetId],
  );
  if (!serverId || !widgetType) return <CameraNote text="The camera needs a server and a widget type." />;
  return (
    <div className="space-y-1">
      <div className="flex items-center gap-1 text-xs font-medium text-muted-foreground"><Camera className="size-3.5" aria-hidden />{block.mode === 'live' ? 'Live' : 'Camera'}</div>
      {block.mode === 'live' ? <LiveView src={url('/live')} /> : <LatestView url={url} history={block.history} />}
    </div>
  );
}
