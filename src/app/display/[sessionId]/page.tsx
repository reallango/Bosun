'use client';

import { useCallback, useEffect, useRef, useState } from 'react';
import { useParams } from 'next/navigation';
import { fetchWithAuth } from '@/lib/api/fetchWithAuth';
import { readJson } from '@/lib/api/readJson';
import { displayBasePath, displayWsUrl } from '@/lib/display/endpoint';
import { textToKeyEvents } from '@/lib/display/keysym';
import { SnapshotConsole, type SnapshotConsoleHandle } from './SnapshotConsole';

interface SessionInfo {
  id: string;
  server_id: string;
  vm_id: string;
  vm_name: string | null;
  protocol: string;
  provider?: string | null;
  warning: string | null;
  password?: string;
  idle_timeout_sec: number;
  expires_at: string;
}

type Status = 'loading' | 'connecting' | 'connected' | 'disconnected' | 'error';

const STATUS_TEXT: Record<Status, string> = {
  loading: 'Loading…',
  connecting: 'Connecting…',
  connected: 'Connected',
  disconnected: 'Disconnected',
  error: 'Connection failed',
};

export default function DisplayPage() {
  const params = useParams<{ sessionId: string }>();
  const sessionId = typeof params.sessionId === 'string' ? params.sessionId : '';
  const containerRef = useRef<HTMLDivElement | null>(null);
  const rfbRef = useRef<import('@novnc/novnc').default | null>(null);
  const snapshotRef = useRef<SnapshotConsoleHandle | null>(null);
  const [info, setInfo] = useState<SessionInfo | null>(null);
  const [status, setStatus] = useState<Status>('loading');
  const [error, setError] = useState<string | null>(null);
  const [reconnectKey, setReconnectKey] = useState(0);
  const [reconnecting, setReconnecting] = useState(false);
  const [pasteOpen, setPasteOpen] = useState(false);
  const [pasteText, setPasteText] = useState('');

  // Load the session (owner-checked by the route) once.
  useEffect(() => {
    let cancelled = false;
    if (!sessionId) return;
    (async () => {
      try {
        const res = await fetchWithAuth(`/api/display/${encodeURIComponent(sessionId)}`);
        const json = await readJson<{ data?: { session?: SessionInfo }; error?: { message?: string } }>(res);
        if (cancelled) return;
        if (!res.ok || !json.data?.session) throw new Error(json.error?.message || 'Could not open the console.');
        setInfo(json.data.session);
        document.title = `${json.data.session.vm_name || 'Console'} — Bosun`;
      } catch (err) {
        if (!cancelled) { setError(err instanceof Error ? err.message : String(err)); setStatus('error'); }
      }
    })();
    return () => { cancelled = true; };
  }, [sessionId]);

  // Connect noVNC to the Bosun WebSocket (same origin, base path kept). Re-runs on Reconnect.
  useEffect(() => {
    if (!info || !containerRef.current) return;
    // A snapshot provider (Hyper-V screenshots + input scripts) renders its own view; the session and the MCP tools are
    // protocol-agnostic.
    if (info.protocol !== 'vnc') return;
    let disposed = false;
    let rfb: import('@novnc/novnc').default | null = null;
    setStatus('connecting');
    setError(null);
    (async () => {
      try {
        const mod = await import('@novnc/novnc');
        const RFB = mod.default;
        if (disposed || !containerRef.current) return;
        const url = displayWsUrl(window.location, info.id);
        rfb = new RFB(containerRef.current, url, {
          credentials: { password: info.password || '' },
          shared: true,
          wsProtocols: ['binary'],
        });
        rfb.scaleViewport = true;
        rfb.resizeSession = false;
        rfb.focusOnClick = true;
        rfb.clipViewport = false;
        rfb.background = '#000000';
        rfbRef.current = rfb;
        rfb.addEventListener('connect', () => { if (!disposed) setStatus('connected'); });
        rfb.addEventListener('disconnect', (event: Event) => {
          if (disposed) return;
          const detail = (event as Event & { detail?: { clean?: boolean } }).detail;
          setStatus('disconnected');
          if (detail && detail.clean === false) setError('The display connection was closed unexpectedly. Press Reconnect.');
        });
        rfb.addEventListener('securityfailure', (event: Event) => {
          if (disposed) return;
          const reason = (event as Event & { detail?: { reason?: string } }).detail?.reason;
          setStatus('error');
          setError(reason ? `The display refused the connection: ${reason}` : 'The display refused the connection (wrong password?).');
        });
        rfb.addEventListener('credentialsrequired', () => {
          if (!disposed) { setStatus('error'); setError('The display asked for a password that was not accepted.'); }
        });
        rfb.focus();
      } catch (err) {
        if (!disposed) { setStatus('error'); setError(err instanceof Error ? err.message : String(err)); }
      }
    })();
    return () => {
      disposed = true;
      rfbRef.current = null;
      try { rfb?.disconnect(); } catch { /* ignore */ }
    };
  }, [info, reconnectKey]);

  // A session is single-use, so Reconnect asks the server for a fresh one instead of reusing the old id.
  // A VNC session closes when its WebSocket closes. A snapshot page has no WebSocket, so it closes its session when the
  // tab is hidden or the page unmounts; the server also expires it after the idle timeout if the browser goes away.
  const closeSession = useCallback(() => {
    const id = info?.id;
    if (!id) return;
    void fetchWithAuth(`/api/display/${encodeURIComponent(id)}`, { method: 'DELETE', keepalive: true }).catch(() => undefined);
  }, [info?.id]);
  useEffect(() => {
    if (!info?.id) return;
    const onHide = () => closeSession();
    window.addEventListener('pagehide', onHide);
    return () => {
      window.removeEventListener('pagehide', onHide);
      closeSession();
    };
  }, [closeSession, info?.id]);

  const reconnect = useCallback(async () => {
    const current = info?.id || sessionId;
    if (!current || reconnecting) return;
    setReconnecting(true);
    setStatus('connecting');
    setError(null);
    try {
      const res = await fetchWithAuth(`/api/display/${encodeURIComponent(current)}/reconnect`, { method: 'POST' });
      const json = await readJson<{ data?: { session?: SessionInfo; url?: string }; error?: { message?: string } }>(res);
      if (!res.ok || !json.data?.session) throw new Error(json.error?.message || 'Could not open a new console session.');
      setInfo(json.data.session);
      if (json.data.url) window.history.replaceState(null, '', `${displayBasePath(window.location)}${json.data.url}`);
      setReconnectKey(k => k + 1);
    } catch (err) {
      setStatus('error');
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setReconnecting(false);
    }
  }, [info?.id, sessionId, reconnecting]);

  const fullscreen = useCallback(() => {
    if (info?.protocol === 'snapshot') { snapshotRef.current?.fullscreen(); return; }
    const el = containerRef.current;
    if (!el) return;
    if (document.fullscreenElement) void document.exitFullscreen().catch(() => undefined);
    else void el.requestFullscreen().catch(() => undefined);
  }, [info?.protocol]);

  const sendCtrlAltDel = useCallback(() => {
    if (info?.protocol === 'snapshot') { snapshotRef.current?.ctrlAltDel(); return; }
    try { rfbRef.current?.sendCtrlAltDel(); } catch { /* not connected */ }
  }, [info?.protocol]);

  const typePasted = useCallback(() => {
    if (info?.protocol === 'snapshot') {
      snapshotRef.current?.typeText(pasteText);
      setPasteText('');
      setPasteOpen(false);
      return;
    }
    const rfb = rfbRef.current;
    if (!rfb) return;
    try {
      for (const e of textToKeyEvents(pasteText)) rfb.sendKey(e.keysym, undefined, e.down);
    } catch { /* not connected */ }
    setPasteText('');
    setPasteOpen(false);
  }, [info?.protocol, pasteText]);

  const snapshotStatus = useCallback((next: 'connecting' | 'connected' | 'error', message?: string | null) => {
    setStatus(next);
    setError(message ?? null);
  }, []);

  const name = info?.vm_name || 'Console';
  const connected = status === 'connected';

  return (
    <main className="flex h-screen w-screen flex-col bg-gray-950 text-gray-100">
      <header className="flex flex-wrap items-center gap-2 border-b border-gray-800 px-3 py-2">
        <h1 className="mr-auto truncate text-sm font-semibold" title={name}>{name}</h1>
        <span className={`inline-flex items-center gap-1.5 rounded-full px-2 py-0.5 text-xs ${connected ? 'bg-emerald-900/60 text-emerald-200' : status === 'error' ? 'bg-red-900/60 text-red-200' : 'bg-gray-800 text-gray-300'}`}>
          <span className={`h-1.5 w-1.5 rounded-full ${connected ? 'bg-emerald-400' : status === 'error' ? 'bg-red-400' : 'bg-gray-400'}`} />
          {STATUS_TEXT[status]}
        </span>
        <button type="button" onClick={sendCtrlAltDel} disabled={!connected} className="rounded border border-gray-700 px-2 py-1 text-xs hover:bg-gray-800 disabled:opacity-40">Ctrl+Alt+Del</button>
        <button type="button" onClick={() => setPasteOpen(v => !v)} disabled={!connected} className="rounded border border-gray-700 px-2 py-1 text-xs hover:bg-gray-800 disabled:opacity-40">Paste text</button>
        <button type="button" onClick={fullscreen} className="rounded border border-gray-700 px-2 py-1 text-xs hover:bg-gray-800">Fullscreen</button>
        <button type="button" onClick={reconnect} disabled={reconnecting} className="rounded border border-gray-700 px-2 py-1 text-xs hover:bg-gray-800 disabled:opacity-40">Reconnect</button>
      </header>

      {info?.warning ? (
        <div className="border-b border-amber-900/60 bg-amber-950/50 px-3 py-1.5 text-xs text-amber-200">{info.warning}</div>
      ) : null}
      {error ? (
        <div className="border-b border-red-900/60 bg-red-950/50 px-3 py-1.5 text-xs text-red-200">{error}</div>
      ) : null}

      {pasteOpen ? (
        <div className="border-b border-gray-800 bg-gray-900 p-2">
          <textarea
            autoFocus
            value={pasteText}
            onChange={e => setPasteText(e.target.value)}
            maxLength={4000}
            rows={3}
            placeholder="Text to type into the guest…"
            className="w-full rounded border border-gray-700 bg-gray-950 p-2 font-mono text-xs text-gray-100"
          />
          <div className="mt-1 flex justify-end gap-2">
            <button type="button" onClick={() => { setPasteOpen(false); setPasteText(''); }} className="rounded border border-gray-700 px-2 py-1 text-xs hover:bg-gray-800">Cancel</button>
            <button type="button" onClick={typePasted} className="rounded bg-emerald-700 px-2 py-1 text-xs hover:bg-emerald-600">Type it</button>
          </div>
        </div>
      ) : null}

      <div className="relative min-h-0 flex-1 bg-black">
        {info?.protocol === 'snapshot' ? (
          <SnapshotConsole ref={snapshotRef} sessionId={info.id} onStatus={snapshotStatus} />
        ) : (
          <>
            <div ref={containerRef} className="h-full w-full" />
            {status !== 'connected' && !error ? (
              <div className="pointer-events-none absolute inset-0 flex items-center justify-center text-sm text-gray-400">{STATUS_TEXT[status]}</div>
            ) : null}
          </>
        )}
      </div>
    </main>
  );
}
