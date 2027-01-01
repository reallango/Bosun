'use client';

import { useCallback, useEffect, useRef, useState } from 'react';
import { Camera, CameraOff, RefreshCw } from 'lucide-react';
import { fetchWithAuth } from '@/lib/api/fetchWithAuth';
import { readJson } from '@/lib/api/readJson';
import { FrameReader } from '@/lib/widgets/camera/frame-reader';
import { fillTemplate } from '@/lib/widgets/runtime/spec';

/**
 * A widget's camera (level 36): `live` shows the stream, `latest` the newest kept or recorded picture, and `history` adds
 * a strip of the kept pictures with their times.
 *
 * Both views read their bytes with `fetch` and show them from an object URL. A `<img src>` cannot take a multipart
 * stream any more, and it cannot tell a refusal (a 403, a switched-off camera, too many viewers) from a broken picture;
 * reading the response lets the view say what happened and keep the last picture while the next connection opens.
 *
 * Nothing here touches the host on its own: the newest picture is served from Bosun's own disk, and a new one is only
 * taken when someone presses the button.
 */
interface KeptPicture { id: string; at: number; size: number }

const LATEST_REFRESH_MS = 5000;
const HISTORY_REFRESH_MS = 30_000;
const HISTORY_STRIP = 24;
/** A live stream with no frame for this long is shown as stale instead of pretending it is live. */
const STALE_AFTER_MS = 15_000;
const RETRY_BASE_MS = 1000;
const RETRY_MAX_MS = 30_000;
/** After this many failed connections with no frame at all, the view says why instead of looking broken. */
const FAILURES_BEFORE_NOTE = 3;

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

/** What an answer that carried no picture means, in one sentence a person can act on. */
function refusal(status: number): string {
  if (status === 403) return 'You do not have permission to see this camera.';
  if (status === 404) return 'This widget offers no camera, or it is no longer here.';
  if (status === 409) return 'The camera of this widget is switched off.';
  if (status === 429) return 'Too many people are watching this camera right now; try again in a moment.';
  if (status === 422) return 'This widget needs a newer Bosun.';
  if (status === 504 || status === 502) return 'The camera did not answer.';
  return 'The camera could not be reached.';
}

/** Nothing to show yet, one sentence and not an error dialog: a camera that is off is a normal thing. */
function CameraNote({ text, tone = 'quiet' }: { text: string; tone?: 'quiet' | 'bad' }) {
  return (
    <div className={`flex items-center gap-1.5 text-xs ${tone === 'bad' ? 'text-destructive' : 'text-muted-foreground'}`}>
      <CameraOff className="size-3.5 shrink-0" aria-hidden />
      <span>{text}</span>
    </div>
  );
}

/** Whether the page is visible: a hidden tab must not hold a host process open. */
function useVisible(): boolean {
  const [visible, setVisible] = useState(() => typeof document === 'undefined' || document.visibilityState === 'visible');
  useEffect(() => {
    if (typeof document === 'undefined') return;
    const onVisibility = () => setVisible(document.visibilityState === 'visible');
    document.addEventListener('visibilitychange', onVisibility);
    return () => document.removeEventListener('visibilitychange', onVisibility);
  }, []);
  return visible;
}

/** The quarter turn and the mirrors a camera block asks for, drawn by the browser; the picture itself never changes. */
interface Orientation { rotate: number; flipX: boolean; flipY: boolean }

/** `{...}` templates and plain values, as a package may write them: the picture is only ever turned, never resized by data. */
function orientationOf(block: { rotate?: number | string; flipX?: boolean | string; flipY?: boolean | string }, ctx?: Record<string, unknown>): Orientation {
  const number = (value: number | string | undefined): number => {
    const raw = typeof value === 'string' ? Number(fillTemplate(value, ctx ?? {}).trim()) : value;
    return raw === 0 || raw === 90 || raw === 180 || raw === 270 ? raw : 0;
  };
  const flag = (value: boolean | string | undefined): boolean => {
    if (typeof value === 'string') {
      const text = fillTemplate(value, ctx ?? {}).trim().toLowerCase();
      return text === 'true' || text === '1' || text === 'yes';
    }
    return value === true;
  };
  return { rotate: number(block.rotate), flipX: flag(block.flipX), flipY: flag(block.flipY) };
}

/** As tall as a picture gets (the `max-h-[420px]` of an upright one), so a sideways one fits the screen too. */
const MAX_PICTURE_HEIGHT = 420;

/**
 * One picture with its turn and mirrors. A quarter turn swaps the box the picture is drawn in, so nothing is cropped: the
 * wrapper takes the turned shape once the picture's own shape is known, and the picture is drawn across it and turned
 * inside it.
 */
function OrientedPicture({ src, alt, orientation, className }: {
  src: string; alt: string; orientation: Orientation; className: string;
}) {
  const [shape, setShape] = useState<number | null>(null);
  const { rotate, flipX, flipY } = orientation;
  const mirror = `${flipX ? ' scaleX(-1)' : ''}${flipY ? ' scaleY(-1)' : ''}`;
  const quarter = rotate === 90 || rotate === 270;
  const remember = (el: HTMLImageElement) => {
    if (el.naturalWidth > 0 && el.naturalHeight > 0) setShape(el.naturalWidth / el.naturalHeight);
  };
  if (!quarter) {
    return (
      <img src={src} alt={alt} onLoad={e => remember(e.currentTarget)} className={className}
        style={rotate || mirror ? { transform: `rotate(${rotate}deg)${mirror}` } : undefined} />
    );
  }
  const ratio = shape ?? 4 / 3;
  return (
    <div className="relative mx-auto w-full overflow-hidden" style={{ aspectRatio: String(1 / ratio), maxWidth: `${Math.round(MAX_PICTURE_HEIGHT / ratio)}px` }}>
      {/* eslint-disable-next-line @next/next/no-img-element */}
      <img src={src} alt={alt} onLoad={e => remember(e.currentTarget)} className="absolute left-1/2 top-1/2 max-w-none object-contain"
        style={{
          // The picture's width runs along the box's height and the other way round.
          width: `${ratio * 100}%`,
          height: `${100 / ratio}%`,
          transform: `translate(-50%, -50%) rotate(${rotate}deg)${mirror}`,
        }} />
    </div>
  );
}

function LiveView({ src, orientation }: { src: string; orientation: Orientation }) {
  const visible = useVisible();
  const [attempt, setAttempt] = useState(0);
  const [picture, setPicture] = useState<string | null>(null);
  const [problem, setProblem] = useState<string | null>(null);
  const [noFrameYet, setNoFrameYet] = useState(false);
  const [stale, setStale] = useState(false);
  const failures = useRef(0);
  const lastFrameAt = useRef(0);
  const shown = useRef<string | null>(null);

  // The object URL of the picture on screen is ours: it is revoked when a newer one replaces it, and on the way out.
  const show = useCallback((next: string) => {
    if (shown.current) URL.revokeObjectURL(shown.current);
    shown.current = next;
    lastFrameAt.current = Date.now();
    failures.current = 0;
    setPicture(next);
    setNoFrameYet(false);
    setStale(false);
  }, []);
  useEffect(() => () => { if (shown.current) URL.revokeObjectURL(shown.current); shown.current = null; }, []);

  // One connection: read the frames, show each as it arrives, and reconnect with a growing pause when it ends.
  useEffect(() => {
    if (!visible) return;
    const controller = new AbortController();
    let timer: ReturnType<typeof setTimeout> | null = null;
    const retry = () => {
      failures.current += 1;
      if (!shown.current && failures.current >= FAILURES_BEFORE_NOTE) setNoFrameYet(true);
      const wait = Math.min(RETRY_MAX_MS, RETRY_BASE_MS * 2 ** Math.min(failures.current - 1, 5));
      timer = setTimeout(() => setAttempt(n => n + 1), wait);
    };
    void (async () => {
      try {
        const res = await fetchWithAuth(src, { signal: controller.signal, cache: 'no-store' });
        if (!res.ok) { setProblem(refusal(res.status)); retry(); return; }
        setProblem(null);
        const reader = res.body?.getReader();
        if (!reader) { retry(); return; }
        const frames = new FrameReader();
        for (;;) {
          const { value, done } = await reader.read();
          if (done) break;
          if (!value || !value.length) continue;
          for (const frame of frames.push(value)) show(URL.createObjectURL(new Blob([new Uint8Array(frame.bytes)], { type: frame.type })));
        }
        // The server ends a connection after fifteen minutes: open the next one.
        retry();
      } catch (err) {
        if (controller.signal.aborted) return;
        setProblem(err instanceof Error ? err.message : 'The live view stopped.');
        retry();
      }
    })();
    return () => {
      controller.abort();
      if (timer) clearTimeout(timer);
    };
  }, [src, attempt, visible, show]);

  // A stream that has gone quiet says so instead of looking live.
  useEffect(() => {
    if (!picture) return;
    const timer = setInterval(() => setStale(Date.now() - lastFrameAt.current > STALE_AFTER_MS), 1000);
    return () => clearInterval(timer);
  }, [picture]);

  if (!visible) return <CameraNote text="The live view is paused while this tab is hidden." />;
  return (
    <div className="space-y-1">
      {picture && (
        <div className="relative overflow-hidden rounded border border-border bg-black">
          <OrientedPicture src={picture} alt="Live picture of the camera" orientation={orientation} className="max-h-[420px] w-full object-contain" />
          {stale && (
            <div className="absolute inset-x-0 bottom-0 bg-black/70 px-2 py-1 text-center text-xs text-white">
              No new picture for a while: the camera may have stopped.
            </div>
          )}
        </div>
      )}
      {!picture && !problem && !noFrameYet && <CameraNote text="Connecting to the camera…" />}
      {!picture && !problem && noFrameYet && <CameraNote tone="bad" text="No live picture yet. Bosun keeps trying; check that the camera is on and answers." />}
      {problem && <CameraNote tone="bad" text={problem} />}
    </div>
  );
}

function LatestView({ url, history, orientation }: { url: (suffix: string, extra?: Record<string, string>) => string; history: boolean; orientation: Orientation }) {
  const visible = useVisible();
  const [shot, setShot] = useState<{ url: string; at: number } | null>(null);
  const [none, setNone] = useState(false);
  const [problem, setProblem] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const etag = useRef<string | null>(null);
  const shown = useRef<string | null>(null);
  const [kept, setKept] = useState<KeptPicture[] | null>(null);
  const [picked, setPicked] = useState<string | null>(null);
  const [historyNote, setHistoryNote] = useState<string | null>(null);

  const load = useCallback(async () => {
    try {
      const res = await fetchWithAuth(url('/latest'), {
        cache: 'no-store',
        headers: etag.current ? { 'If-None-Match': etag.current } : undefined,
      });
      if (res.status === 304) { setNone(false); return; }
      if (res.status === 404) {
        setNone(true);
        setProblem(null);
        return;
      }
      if (!res.ok) { setProblem(refusal(res.status)); return; }
      const blob = await res.blob();
      const next = URL.createObjectURL(blob);
      if (shown.current) URL.revokeObjectURL(shown.current);
      shown.current = next;
      etag.current = res.headers.get('ETag');
      setShot({ url: next, at: Number(res.headers.get('X-Bosun-Camera-At') ?? Date.now()) });
      setNone(false);
      setProblem(null);
    } catch { /* keep whatever is on screen and try again on the next tick */ }
  }, [url]);
  useEffect(() => () => { if (shown.current) URL.revokeObjectURL(shown.current); shown.current = null; }, []);

  // Only a visible tab asks: a camera nobody is looking at costs nothing.
  useEffect(() => {
    if (!visible) return;
    void load();
    const timer = setInterval(() => void load(), LATEST_REFRESH_MS);
    return () => clearInterval(timer);
  }, [visible, load]);

  const loadHistory = useCallback(async () => {
    if (!history) return;
    try {
      const res = await fetchWithAuth(url('/history'), { cache: 'no-store' });
      if (!res.ok) { setHistoryNote(refusal(res.status)); return; }
      const body = await readJson<{ data?: { pictures?: KeptPicture[]; problem?: string | null } }>(res);
      setKept(body.data?.pictures ?? []);
      setHistoryNote(body.data?.problem ?? null);
    } catch { /* the strip simply stays as it was */ }
  }, [url, history]);

  useEffect(() => {
    if (!history || !visible) return;
    void loadHistory();
    const timer = setInterval(() => void loadHistory(), HISTORY_REFRESH_MS);
    return () => clearInterval(timer);
  }, [history, visible, loadHistory]);

  const takeNow = useCallback(async () => {
    setBusy(true);
    try {
      const res = await fetchWithAuth(url('/latest', { fresh: '1' }), { cache: 'no-store' });
      if (!res.ok) {
        if (res.status === 404) { setNone(true); setProblem(null); return; }
        setProblem(refusal(res.status));
        return;
      }
      etag.current = null;
      await load();
    } catch {
      setProblem('The camera did not answer.');
    } finally {
      setBusy(false);
    }
  }, [url, load]);

  const shownUrl = picked ? url(`/history/${encodeURIComponent(picked)}`) : shot?.url;
  const index = kept && picked ? kept.findIndex(k => k.id === picked) : -1;
  const freshButton = (
    <button type="button" onClick={() => void takeNow()} disabled={busy}
      className="inline-flex items-center gap-1 rounded border border-border px-2 py-0.5 text-xs hover:bg-muted disabled:opacity-50">
      <RefreshCw className={`size-3 ${busy ? 'animate-spin' : ''}`} aria-hidden />
      Take a picture
    </button>
  );
  return (
    <div className="space-y-2">
      {shownUrl ? (
        <div className="overflow-hidden rounded border border-border bg-black">
          <OrientedPicture src={shownUrl} alt="Newest picture of the camera" orientation={orientation} className="max-h-[420px] w-full object-contain" />
        </div>
      ) : none ? (
        <div className="space-y-1">
          <CameraNote text="No picture yet. Bosun keeps one while the camera is recording." />
          {freshButton}
        </div>
      ) : null}
      {problem && <CameraNote tone="bad" text={problem} />}
      {shot && !picked && (
        <div className="flex items-center justify-between gap-2 text-xs text-muted-foreground">
          <span>{clockOf(shot.at)}</span>
          {freshButton}
        </div>
      )}
      {picked && (
        <div className="flex items-center justify-between text-xs text-muted-foreground">
          <span>{clockOf(kept?.[index]?.at ?? 0)}</span>
          <button type="button" className="underline" onClick={() => setPicked(null)}>Back to the newest</button>
        </div>
      )}
      {history && historyNote && <CameraNote text={historyNote} />}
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

export function CameraBlock({ block, ctx, serverId, widgetType, widgetId }: {
  block: { mode: 'live' | 'latest'; history: boolean; rotate?: number | string; flipX?: boolean | string; flipY?: boolean | string };
  /** The block's own context: a turn or a mirror may come from the widget's data or settings. */
  ctx?: Record<string, unknown>;
  serverId?: string;
  widgetType?: string;
  widgetId?: string;
}) {
  const orientation = orientationOf(block, ctx);
  const url = useCallback(
    (suffix: string, extra: Record<string, string> = {}) => cameraUrl(serverId ?? '', widgetType ?? '', widgetId, suffix, extra),
    [serverId, widgetType, widgetId],
  );
  if (!serverId || !widgetType) return <CameraNote text="The camera needs a server and a widget type." />;
  return (
    <div className="space-y-1">
      <div className="flex items-center gap-1 text-xs font-medium text-muted-foreground"><Camera className="size-3.5" aria-hidden />{block.mode === 'live' ? 'Live' : 'Camera'}</div>
      {block.mode === 'live'
        ? <LiveView src={url('/live')} orientation={orientation} />
        : <LatestView url={url} history={block.history} orientation={orientation} />}
    </div>
  );
}
