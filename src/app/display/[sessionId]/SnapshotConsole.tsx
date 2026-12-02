'use client';

import {
  forwardRef, useCallback, useEffect, useImperativeHandle, useRef, useState,
  type KeyboardEvent, type MouseEvent, type WheelEvent,
} from 'react';
import { fetchWithAuth } from '@/lib/api/fetchWithAuth';
import { readJson } from '@/lib/api/readJson';
import { displayBasePath } from '@/lib/display/endpoint';
import { textToVkEvents, type VkEvent } from '@/lib/display/vk';

export interface SnapshotConsoleHandle {
  ctrlAltDel(): void;
  typeText(text: string): void;
  fullscreen(): void;
}

interface Props {
  sessionId: string;
  onStatus: (status: 'connecting' | 'connected' | 'error', error?: string | null) => void;
}

const MIN_INTERVAL_MS = 500;
const MAX_INTERVAL_MS = 3000;
const TYPE_BATCH_MS = 40;

/** A key that produces one printable character (letters, digits, punctuation, space). */
function isPrintableKey(event: KeyboardEvent<HTMLDivElement>): boolean {
  const chars = Array.from(event.key);
  return chars.length === 1 && chars[0] >= ' ' && chars[0] !== '\x7f';
}

/**
 * A polled console: the host returns a frame, the page shows it, and clicks/scrolls/keys go back through Bosun's own
 * API. No direct host connection is opened from the browser, so a reverse proxy works exactly as for the VNC page.
 */
export const SnapshotConsole = forwardRef<SnapshotConsoleHandle, Props>(function SnapshotConsole({ sessionId, onStatus }, ref) {
  const containerRef = useRef<HTMLDivElement | null>(null);
  const imgRef = useRef<HTMLImageElement | null>(null);
  const onStatusRef = useRef(onStatus);
  const frameUrlRef = useRef<string | null>(null);
  const clickTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const lastScroll = useRef(0);
  const outbox = useRef<{ body: Record<string, unknown>; events?: VkEvent[] }[]>([]);
  const sending = useRef(false);
  const printableText = useRef('');
  const printableTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const rawKeys = useRef(new Set<number>());
  const [frameUrl, setFrameUrl] = useState<string | null>(null);
  const [keyboard, setKeyboard] = useState(false);
  const [text, setText] = useState('');

  useEffect(() => { onStatusRef.current = onStatus; }, [onStatus]);
  useEffect(() => () => {
    if (frameUrlRef.current) URL.revokeObjectURL(frameUrlRef.current);
    if (clickTimer.current) clearTimeout(clickTimer.current);
    if (printableTimer.current) clearTimeout(printableTimer.current);
  }, []);

  const api = useCallback((suffix: string) => `${displayBasePath(window.location)}/api/display/${encodeURIComponent(sessionId)}${suffix}`, [sessionId]);

  const send = useCallback(async (body: Record<string, unknown>) => {
    const res = await fetchWithAuth(api('/input'), {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    });
    if (!res.ok) {
      const json = await readJson<{ error?: { message?: string } }>(res).catch(() => null);
      throw new Error(json?.error?.message || `The input failed (${res.status}).`);
    }
  }, [api]);

  const reportError = useCallback((err: unknown) => {
    onStatusRef.current('error', err instanceof Error ? err.message : String(err));
  }, []);

  // One in-order outbox for the page. Consecutive keyseq batches are merged while a request is in flight, so a fast
  // typist produces one SSH exec per round trip instead of one per key.
  const pump = useCallback(async () => {
    if (sending.current) return;
    sending.current = true;
    try {
      while (outbox.current.length) {
        const item = outbox.current.shift()!;
        try {
          await send(item.body);
        } catch (err) {
          reportError(err);
        }
      }
    } finally {
      sending.current = false;
    }
  }, [send, reportError]);

  const appendKeyseq = useCallback((events: VkEvent[]) => {
    if (!events.length) return;
    const last = outbox.current[outbox.current.length - 1];
    if (last?.events) {
      last.events.push(...events);
      last.body = { action: 'keyseq', events: last.events };
    } else {
      outbox.current.push({ body: { action: 'keyseq', events }, events });
    }
    void pump();
  }, [pump]);

  const flushPrintable = useCallback(() => {
    if (printableTimer.current) {
      clearTimeout(printableTimer.current);
      printableTimer.current = null;
    }
    const text = printableText.current;
    printableText.current = '';
    if (!text) return;
    try {
      appendKeyseq(textToVkEvents(text));
    } catch (err) {
      reportError(err);
    }
  }, [appendKeyseq, reportError]);

  const sendText = useCallback((value: string) => {
    if (!value) return;
    flushPrintable();
    try {
      appendKeyseq(textToVkEvents(value));
    } catch (err) {
      reportError(err);
    }
  }, [appendKeyseq, flushPrintable, reportError]);

  const fire = useCallback((body: Record<string, unknown>) => {
    flushPrintable();
    outbox.current.push({ body });
    void pump();
  }, [flushPrintable, pump]);

  const queuePrintable = useCallback((key: string) => {
    printableText.current += key;
    if (printableText.current.length >= 1000) {
      flushPrintable();
      return;
    }
    if (!printableTimer.current) {
      printableTimer.current = setTimeout(() => {
        printableTimer.current = null;
        flushPrintable();
      }, TYPE_BATCH_MS);
    }
  }, [flushPrintable]);

  useEffect(() => {
    let cancelled = false;
    let timer: ReturnType<typeof setTimeout> | null = null;
    let interval = 900;
    let failed = false;
    onStatusRef.current('connecting', null);

    const tick = async () => {
      if (cancelled) return;
      if (document.hidden) { timer = setTimeout(tick, 1000); return; }
      const started = Date.now();
      try {
        const res = await fetchWithAuth(api(`/frame?t=${Date.now()}`), { cache: 'no-store' });
        if (!res.ok) {
          const json = await readJson<{ error?: { message?: string } }>(res).catch(() => null);
          throw new Error(json?.error?.message || `The frame failed (${res.status}).`);
        }
        const blob = await res.blob();
        if (cancelled) return;
        const url = URL.createObjectURL(blob);
        if (frameUrlRef.current) URL.revokeObjectURL(frameUrlRef.current);
        frameUrlRef.current = url;
        setFrameUrl(url);
        onStatusRef.current('connected', null);
        const took = Date.now() - started;
        interval = took > 1500 ? Math.min(MAX_INTERVAL_MS, interval + 250) : Math.max(MIN_INTERVAL_MS, interval - 100);
      } catch (err) {
        if (!cancelled) {
          failed = true;
          onStatusRef.current('error', err instanceof Error ? err.message : String(err));
        }
      } finally {
        if (!cancelled && !failed) timer = setTimeout(tick, interval);
      }
    };

    void tick();
    const onVisible = () => {
      if (cancelled || document.hidden || failed) return;
      if (timer) clearTimeout(timer);
      void tick();
    };
    document.addEventListener('visibilitychange', onVisible);
    return () => {
      cancelled = true;
      if (timer) clearTimeout(timer);
      document.removeEventListener('visibilitychange', onVisible);
    };
  }, [api, sessionId]);

  const point = useCallback((event: { clientX: number; clientY: number }) => {
    const img = imgRef.current;
    if (!img) return null;
    const rect = img.getBoundingClientRect();
    if (!rect.width || !rect.height) return null;
    const x = Math.round((event.clientX - rect.left) * (img.naturalWidth / rect.width));
    const y = Math.round((event.clientY - rect.top) * (img.naturalHeight / rect.height));
    if (x < 0 || y < 0 || x >= img.naturalWidth || y >= img.naturalHeight) return null;
    return { x, y };
  }, []);

  const onClick = useCallback((event: MouseEvent<HTMLImageElement>) => {
    event.preventDefault();
    const p = point(event);
    if (!p) return;
    if (clickTimer.current) clearTimeout(clickTimer.current);
    clickTimer.current = setTimeout(() => { fire({ action: 'click', ...p }); }, 220);
  }, [fire, point]);

  const onDoubleClick = useCallback((event: MouseEvent<HTMLImageElement>) => {
    event.preventDefault();
    const p = point(event);
    if (!p) return;
    if (clickTimer.current) clearTimeout(clickTimer.current);
    fire({ action: 'click', ...p, double: true });
  }, [fire, point]);

  const onWheel = useCallback((event: WheelEvent<HTMLImageElement>) => {
    event.preventDefault();
    if (!event.deltaY) return;
    const now = Date.now();
    if (now - lastScroll.current < 80) return;
    lastScroll.current = now;
    const p = point(event);
    if (!p) return;
    fire({ action: 'scroll', ...p, dy: event.deltaY > 0 ? 1 : -1 });
  }, [fire, point]);

  const onKeyDown = useCallback((event: KeyboardEvent<HTMLDivElement>) => {
    if (!keyboard) return;
    event.preventDefault();
    const printable = isPrintableKey(event) && !event.ctrlKey && !event.metaKey && !event.altKey;
    if (printable) {
      // Printable characters become one TypeText call per short batch: far fewer SSH execs, and no raw keystroke log.
      queuePrintable(event.key);
      return;
    }
    if (!event.keyCode) return;
    rawKeys.current.add(event.keyCode);
    // fire() flushes pending text first, so the guest sees the batch before this key event.
    fire({ action: 'vk', vk: event.keyCode, down: true });
  }, [fire, keyboard, queuePrintable]);

  const onKeyUp = useCallback((event: KeyboardEvent<HTMLDivElement>) => {
    if (!keyboard) return;
    event.preventDefault();
    // Only release keys whose key-down was sent raw. A printable character is already in a TypeText batch.
    if (!event.keyCode || !rawKeys.current.has(event.keyCode)) return;
    rawKeys.current.delete(event.keyCode);
    fire({ action: 'vk', vk: event.keyCode, down: false });
  }, [fire, keyboard]);

  const fullscreen = useCallback(() => {
    const el = containerRef.current;
    if (!el) return;
    if (document.fullscreenElement) void document.exitFullscreen().catch(() => undefined);
    else void el.requestFullscreen().catch(() => undefined);
  }, []);

  useImperativeHandle(ref, () => ({
    ctrlAltDel: () => fire({ action: 'ctrl-alt-del' }),
    typeText: (value: string) => sendText(value),
    fullscreen,
  }), [fire, fullscreen]);

  return (
    <div
      ref={containerRef}
      tabIndex={0}
      className="flex h-full w-full flex-col bg-black outline-none"
      onKeyDown={onKeyDown}
      onKeyUp={onKeyUp}
    >
      <div className="relative flex min-h-0 flex-1 items-center justify-center overflow-hidden">
        {frameUrl ? (
          // eslint-disable-next-line @next/next/no-img-element -- the frame is a blob URL; next/image cannot optimise it.
          <img
            ref={imgRef}
            src={frameUrl}
            alt="Virtual machine screen"
            draggable={false}
            className="max-h-full max-w-full cursor-crosshair select-none object-contain"
            onClick={onClick}
            onDoubleClick={onDoubleClick}
            onWheel={onWheel}
            onDragStart={event => event.preventDefault()}
          />
        ) : (
          <div className="text-sm text-gray-400">Waiting for the first frame…</div>
        )}
      </div>
      <div className="flex flex-wrap items-center gap-2 border-t border-gray-800 bg-gray-950 px-2 py-1.5 text-xs">
        <button
          type="button"
          onClick={() => {
            if (keyboard) {
              for (const code of Array.from(rawKeys.current)) fire({ action: 'vk', vk: code, down: false });
              rawKeys.current.clear();
              flushPrintable();
            }
            setKeyboard(value => !value);
            containerRef.current?.focus();
          }}
          className={`rounded border px-2 py-1 ${keyboard ? 'border-emerald-600 bg-emerald-900/40 text-emerald-200' : 'border-gray-700 hover:bg-gray-800'}`}
        >
          Keyboard capture: {keyboard ? 'on' : 'off'}
        </button>
        <input
          value={text}
          maxLength={4000}
          onChange={event => setText(event.target.value)}
          onKeyDown={event => {
            event.stopPropagation();
            if (event.key === 'Enter') { event.preventDefault(); sendText(text); }
          }}
          onKeyUp={event => event.stopPropagation()}
          placeholder="Text to type into the guest…"
          className="min-w-48 flex-1 rounded border border-gray-700 bg-gray-900 px-2 py-1 font-mono text-xs"
        />
        <button
          type="button"
          onClick={() => sendText(text)}
          disabled={!text}
          className="rounded bg-emerald-700 px-2 py-1 hover:bg-emerald-600 disabled:opacity-40"
        >
          Send text
        </button>
        <span className="text-gray-500">Click the screen for the pointer; turn keyboard capture on to send keys.</span>
      </div>
    </div>
  );
});
