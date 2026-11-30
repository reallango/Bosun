'use client';

import { useCallback, useEffect, useId, useMemo, useRef, useState } from 'react';
import dynamic from 'next/dynamic';
import { Play, Square, X } from 'lucide-react';
import { apiAction } from '@/components/widgets/shared/ConfirmActionDialog';
import { WidgetLoading } from '@/components/widgets/WidgetLoading';
import { useWidgetSize } from '@/components/dashboard/widget-size';
import { fetchWithAuth } from '@/lib/api/fetchWithAuth';
import { getPath } from '@/lib/widgets/runtime/spec';
import type { Block } from '@/lib/widgets/runtime/spec-v2';
import type { ViewContext } from '@/lib/widgets/runtime/layout';
import {
  pickShellRef, readRememberedShell, readShellTarget, rememberShell, shellChoices, shellLastKey, shellSessionId, withShellTarget,
} from '@/lib/widgets/runtime/shell-session';
import { getTerminalSessionManager } from '@/lib/terminal-session-manager';
import type { LayoutUi } from './LayoutView';
import { useWidgetFill } from './fill';
import { IconBtn } from './parts';
import { buttonClass, NOTICE_CLASS } from './styles';

// xterm loads only when the shell view is opened.
const SSHTerminalWidget = dynamic(
  () => import('@/components/widgets/ssh-terminal').then(m => m.SSHTerminalWidget),
  { ssr: false, loading: () => <WidgetLoading /> },
);

type ConnectionStatus = 'idle' | 'connecting' | 'connected' | 'error' | 'disconnected';

/** A dashboard widget body is short enough that the full login form would clip. */
const COMPACT_LOGIN_HEIGHT = 220;

/** The live shells the session manager knows about (a dot next to their target in the drop-down). */
function useLiveShells(): Set<string> {
  const [ids, setIds] = useState<string[]>([]);
  useEffect(() => {
    const tsm = getTerminalSessionManager();
    const sync = () => setIds(tsm.liveSessionIds());
    sync();
    return tsm.subscribe(sync);
  }, []);
  return useMemo(() => new Set(ids), [ids]);
}

const storage = () => {
  try { return typeof window === 'undefined' ? null : window.localStorage; } catch { return null; }
};

/**
 * A `terminal` block: a shell view for one target of the widget's terminal action. The action's command, target field
 * and `refPattern` are reused (the server signs and checks it exactly as for the action's own button), and the live
 * shell is kept under one id per (server, target), so leaving the page and coming back reattaches to it.
 *
 * Inside a dashboard widget (`useWidgetFill`) it uses a compact toolbar and fills the body. Two widgets showing the
 * same target share one session; the second one shows a take-over button instead of silently stealing the socket.
 */
export function TerminalBlock({ block, ctx, ui }: { block: Extract<Block, { type: 'terminal' }>; ctx: ViewContext; ui: LayoutUi }) {
  const action = ui.actions.get(block.action);
  const terminal = action?.terminal;
  const prefix = terminal?.session || block.action;
  const serverId = ui.serverId ?? '';
  const widgetFill = useWidgetFill();
  const { size, height } = useWidgetSize();
  const widgetId = ui.widgetId;
  const refreshWidget = ui.refresh;
  const compact = widgetFill;
  const tiny = compact && size === 'xs';
  const ownerId = useId();

  const rows = block.path ? getPath(ctx, block.path) : ctx.data;
  const choices = useMemo(
    () => (terminal ? shellChoices(rows, { ref: terminal.ref, session: prefix, refPattern: terminal.refPattern, label: block.label, detail: block.detail, only: block.only }) : []),
    [rows, terminal, prefix, block.label, block.detail, block.only],
  );

  const storageKey = serverId ? shellLastKey(prefix, serverId) : '';
  // The widget's own config wins (it follows the widget on every device); the server-local choice is the fallback.
  const configured = readShellTarget(ctx.config);
  // Until the person picks a container, follow the one remembered for this widget/server (the first render has no memory yet).
  const picked = useRef(false);
  const [remembered, setRemembered] = useState<string | null>(null);
  useEffect(() => { picked.current = false; }, [storageKey]);
  useEffect(() => { setRemembered(readRememberedShell(storageKey, storage())); }, [storageKey]);

  const [selected, setSelected] = useState<string | null>(null);
  useEffect(() => { setSelected(prev => pickShellRef(choices, picked.current ? prev : (configured ?? remembered))); }, [choices, remembered, configured]);

  const sessionId = selected && serverId ? shellSessionId(prefix, serverId, selected) : null;
  const live = useLiveShells();
  const isLive = !!sessionId && live.has(sessionId);

  const [status, setStatus] = useState<ConnectionStatus>('idle');
  const [canConnect, setCanConnect] = useState(false);
  const [connectSignal, setConnectSignal] = useState(0);
  const [disconnectSignal, setDisconnectSignal] = useState(0);
  const [ownedByOther, setOwnedByOther] = useState(false);

  const onStatus = useCallback((s: ConnectionStatus) => setStatus(s), []);
  const onCanConnect = useCallback((v: boolean) => setCanConnect(v), []);

  // Another mounted view may own the same deterministic session. Watch that so this view never steals its socket.
  useEffect(() => {
    const tsm = getTerminalSessionManager();
    const sync = () => setOwnedByOther(!!sessionId && tsm.isOwnedByOther(sessionId, ownerId));
    sync();
    return tsm.subscribe(sync);
  }, [sessionId, ownerId]);

  // Save the choice in the widget's own config (the hidden key) so another device opens the same container. The normal
  // widget settings path merges it with the rest; localStorage still remembers it if that request is refused.
  const saveTarget = useCallback((ref: string) => {
    if (!widgetId) return;
    void (async () => {
      try {
        const res = await fetchWithAuth(`/api/widgets/${encodeURIComponent(widgetId)}/settings`, {
          method: 'PUT', headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ config: withShellTarget(undefined, ref) }),
        });
        if (res.ok) refreshWidget?.();
      } catch { /* remembered locally */ }
    })();
  }, [widgetId, refreshWidget]);

  const choose = (ref: string) => {
    picked.current = true;
    setSelected(ref);
    setStatus('idle');
    if (storageKey) rememberShell(storageKey, ref, storage());
    saveTarget(ref);
  };

  // The same call the action's own button makes: the server checks the permission, the target and the action's check,
  // then signs the command the package declared. The terminal asks for a fresh token on every connect.
  const resolveCmd = useCallback(async () => {
    if (!action || !selected) throw new Error('No container is selected');
    const url = `/api/servers/${encodeURIComponent(serverId)}/widget-actions/${encodeURIComponent(ui.widgetType ?? '')}/${encodeURIComponent(action.id)}`;
    const d = await apiAction(fetchWithAuth, url, 'POST', { ref: selected }) as { token?: string; label?: string } | undefined;
    if (!d?.token) throw new Error('No terminal token was returned');
    return { token: d.token, label: d.label || `${action.label}: ${selected}` };
  }, [action, selected, serverId, ui.widgetType]);

  const connect = () => { setConnectSignal(n => n + 1); };
  const disconnect = () => { setDisconnectSignal(n => n + 1); };

  const closeSession = () => {
    if (!sessionId) return;
    getTerminalSessionManager().closeSession(sessionId, ownerId);
    setStatus('idle');
  };

  const takeOver = () => {
    if (!sessionId) return;
    if (getTerminalSessionManager().claimSession(sessionId, ownerId)) setOwnedByOther(false);
  };

  if (!action || !terminal) {
    return <div className={`rounded-md border px-3 py-2 text-sm ${NOTICE_CLASS.warning}`}>This shell view names an action that is not a terminal action of this widget.</div>;
  }
  if (!ui.allowed(action)) {
    return <div className={`rounded-md border px-3 py-2 text-sm ${NOTICE_CLASS.warning}`}>You do not have permission to open a shell in a container on this server.</div>;
  }
  if (!choices.length) {
    return <div className="rounded-md border border-border px-3 py-2 text-sm text-muted-foreground">{block.empty || 'Nothing to open a shell in.'}</div>;
  }

  const connected = !ownedByOther && (status === 'connected' || status === 'connecting');
  const canOpen = canConnect && !connected && !isLive && !ownedByOther;
  const statusText = ownedByOther ? 'In another widget' : status === 'connected' ? 'Connected' : status === 'connecting' ? 'Connecting…' : status === 'error' ? 'Error' : 'Not connected';
  const statusDot = ownedByOther ? 'bg-muted-foreground/40' : status === 'connected' ? 'bg-green-500' : status === 'connecting' ? 'bg-amber-500' : status === 'error' ? 'bg-destructive' : 'bg-muted-foreground/40';
  const compactLogin = compact && height > 0 && height < COMPACT_LOGIN_HEIGHT;

  return (
    <div className={`no-drag flex ${widgetFill ? 'min-h-0 flex-1' : ui.fillHeight ? 'min-h-[320px] flex-1' : 'min-h-[360px]'} flex-col overflow-hidden ${widgetFill ? 'rounded-md' : 'rounded-lg'} border border-border`}>
      {widgetFill ? (
        <div className="no-drag flex shrink-0 flex-nowrap items-center gap-1.5 border-b border-border bg-muted/40 px-1.5 py-1">
          <label htmlFor={`shell-${block.action}`} className="sr-only">Container</label>
          <select
            id={`shell-${block.action}`}
            className="no-drag min-w-0 flex-1 rounded-md border border-input bg-transparent px-2 py-1 text-xs outline-none focus:border-ring focus:ring-2 focus:ring-ring/40 disabled:opacity-40"
            value={selected ?? ''}
            onChange={e => choose(e.target.value)}
          >
            {choices.map(c => {
              const liveHere = live.has(shellSessionId(prefix, serverId, c.ref));
              return <option key={c.ref} value={c.ref}>{liveHere ? '● ' : ''}{c.label}{c.detail ? ` — ${c.detail}` : ''}</option>;
            })}
          </select>

          <span className={`size-2 shrink-0 rounded-full ${statusDot}`} title={statusText} />
          {!tiny && <span className="shrink-0 text-xs text-muted-foreground">{statusText}</span>}

          <div className="ml-auto flex shrink-0 items-center gap-1">
            {isLive && !ownedByOther && <IconBtn label="Close session" className="no-drag" onClick={closeSession}><X className="size-3" aria-hidden /></IconBtn>}
            {connected || (isLive && !ownedByOther)
              ? <button type="button" className={`${buttonClass} no-drag`} onClick={disconnect} title="Disconnect">
                  <Square className="size-3" aria-hidden /> {!tiny && 'Disconnect'}
                </button>
              : <button type="button" className={`${buttonClass} no-drag`} onClick={connect} disabled={!canOpen} title={ownedByOther ? 'Open in another widget first' : canConnect ? 'Open a shell in this container' : 'Sign in below first'}>
                  <Play className="size-3" aria-hidden /> {!tiny && 'Connect'}
                </button>}
          </div>
        </div>
      ) : (
        <div className="flex shrink-0 flex-wrap items-center gap-2 border-b border-border bg-muted/40 px-2 py-1.5">
          <label htmlFor={`shell-${block.action}`} className="sr-only">Container</label>
          <select
            id={`shell-${block.action}`}
            className="min-w-40 max-w-full rounded-md border border-input bg-transparent px-2 py-1 text-xs outline-none focus:border-ring focus:ring-2 focus:ring-ring/40 disabled:opacity-40 sm:max-w-xs"
            value={selected ?? ''}
            onChange={e => choose(e.target.value)}
          >
            {choices.map(c => {
              const liveHere = live.has(shellSessionId(prefix, serverId, c.ref));
              return <option key={c.ref} value={c.ref}>{liveHere ? '● ' : ''}{c.label}{c.detail ? ` — ${c.detail}` : ''}</option>;
            })}
          </select>

          <span className="flex items-center gap-1.5 text-xs text-muted-foreground">
            <span className={`size-2 rounded-full ${statusDot}`} />
            {statusText}
          </span>

          <div className="ml-auto flex flex-wrap items-center gap-1.5">
            {isLive && !ownedByOther && <button type="button" className={buttonClass} onClick={closeSession} title="Close this shell on the server">
              <X className="size-3" aria-hidden /> Close session
            </button>}
            {connected || (isLive && !ownedByOther)
              ? <button type="button" className={buttonClass} onClick={disconnect}>
                  <Square className="size-3" aria-hidden /> Disconnect
                </button>
              : <button type="button" className={buttonClass} onClick={connect} disabled={!canOpen} title={ownedByOther ? 'Open in another widget first' : canConnect ? 'Open a shell in this container' : 'Sign in below first'}>
                  <Play className="size-3" aria-hidden /> Connect
                </button>}
          </div>
        </div>
      )}

      <div className="flex min-h-0 flex-1 flex-col">
        {ownedByOther ? (
          <div className="no-drag flex min-h-0 flex-1 flex-col items-center justify-center gap-2 p-3 text-center">
            <p className="text-xs text-muted-foreground">Open in another widget</p>
            <button type="button" className={`${buttonClass} no-drag`} onClick={takeOver}>Take over</button>
          </div>
        ) : sessionId && (
          <SSHTerminalWidget
            key={sessionId}
            widgetId={sessionId}
            sessionId={sessionId}
            serverId={serverId}
            ownerId={ownerId}
            compact={compact}
            compactLogin={compactLogin}
            resolveCmd={resolveCmd}
            connectSignal={connectSignal}
            disconnectSignal={disconnectSignal}
            hideControlBar
            onStatus={onStatus}
            onCanConnect={onCanConnect}
          />
        )}
      </div>
    </div>
  );
}
