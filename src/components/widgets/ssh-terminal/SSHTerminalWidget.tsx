'use client';

import { useEffect, useId, useRef, useState, useCallback, type MutableRefObject } from 'react';
import { Terminal } from '@xterm/xterm';
import { FitAddon } from '@xterm/addon-fit';
import { fetchWithAuth } from '@/lib/api/fetchWithAuth';
import { getTerminalSessionManager } from '@/lib/terminal-session-manager';

interface SSHTerminalWidgetProps {
  widgetId: string;
  serverId: string;
  /**
   * The id the live shell is kept under (default: widgetId). A package's shell view passes one deterministic id per
   * (server, container), so its own Connect button, the container's Shell action and a reloaded screen all reattach
   * to the same session.
   */
  sessionId?: string;
  /** When set, run the command of a widget package's terminal action instead of a login shell (admin only): the signed token and a name for it. */
  cmdToken?: string;
  cmdLabel?: string;
  /** A shell view fetches a fresh command token here on every connect (a token is single use and expires quickly). */
  resolveCmd?: () => Promise<{ token: string; label: string }>;
  /** Bump to connect with the current login fields (the shell view's Connect button). */
  connectSignal?: number;
  /** Bump to close the session completely (the shell view's Disconnect button). */
  disconnectSignal?: number;
  /** Leave out the built-in status and Disconnect bar (the shell view has its own toolbar). */
  hideControlBar?: boolean;
  /** Reports the connection status to a toolbar above the terminal. */
  onStatus?: (status: ConnectionStatus) => void;
  /** Reports whether the login fields are filled in, so a Connect button can stay disabled until they are. */
  onCanConnect?: (can: boolean) => void;
  /** Unique id of this view; two views of one session never write at once (a view that omits it gets its own). */
  ownerId?: string;
  /** Smaller login form for a dashboard widget body. */
  compact?: boolean;
  /** Too little room for the form: show a Sign in button that opens the form as a scrollable overlay. */
  compactLogin?: boolean;
  /** An explicit Shell action takes over a live session another widget holds (a dashboard shows the take-over instead). */
  takeOverOnMount?: boolean;
}

type ConnectionStatus = 'idle' | 'connecting' | 'connected' | 'error' | 'disconnected';

function createTerminal(fontSize = 13): Terminal {
  return new Terminal({
    cursorBlink: true,
    fontFamily: 'ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, "Liberation Mono", "Courier New", monospace',
    fontSize,
    theme: {
      background: '#0b1020',
      foreground: '#e0e0e0',
      cursor: '#00ff00',
      cursorAccent: '#0b1020',
      selectionBackground: 'rgba(0, 255, 0, 0.3)',
      black: '#000000',
      red: '#ff5555',
      green: '#50fa7b',
      yellow: '#f1fa8c',
      blue: '#bd93f9',
      magenta: '#ff79c6',
      cyan: '#8be9fd',
      white: '#bfbfbf',
      brightBlack: '#4f4f4f',
      brightRed: '#ff6e67',
      brightGreen: '#5af78e',
      brightYellow: '#f4f99c',
      brightBlue: '#caa9fa',
      brightMagenta: '#ff92d0',
      brightCyan: '#9aedfe',
      brightWhite: '#e6e6e6'
    },
    allowProposedApi: true
  });
}

/** Smaller font on narrow containers so phones still get ~40+ columns. */
function fontSizeFor(width: number): number {
  if (width > 0 && width < 360) return 11;
  if (width > 0 && width < 560) return 12;
  return 13;
}

/**
 * ResizeObserver callback: adapts the font size to the container, re-fits on
 * the next animation frame (avoids ResizeObserver loop warnings) and tells the
 * server about new dimensions only when cols/rows actually changed.
 */
function createResizeHandler(
  termRef: MutableRefObject<Terminal | null>,
  fitAddonRef: MutableRefObject<FitAddon | null>,
  wsRef: MutableRefObject<WebSocket | null>
) {
  let frame = 0;
  let last = '';
  return () => {
    if (frame) cancelAnimationFrame(frame);
    frame = requestAnimationFrame(() => {
      frame = 0;
      const term = termRef.current;
      const fit = fitAddonRef.current;
      if (!term || !fit) return;
      const host = term.element?.parentElement;
      if (host && host.clientWidth > 0) {
        const size = fontSizeFor(host.clientWidth);
        if (term.options.fontSize !== size) term.options.fontSize = size;
      }
      if (!host || host.clientWidth === 0 || host.clientHeight === 0) return;
      try { fit.fit(); } catch {}
      const key = `${term.cols}x${term.rows}`;
      if (key !== last && wsRef.current?.readyState === WebSocket.OPEN) {
        last = key;
        wsRef.current.send(JSON.stringify({ type: 'resize', cols: term.cols, rows: term.rows }));
      }
    });
  };
}

function ensureXtermCss() {
  if (!document.getElementById('xterm-css')) {
    const link = document.createElement('link');
    link.id = 'xterm-css';
    link.rel = 'stylesheet';
    link.href = '/xterm.css';
    document.head.appendChild(link);
  }
}

export function SSHTerminalWidget({ widgetId, serverId, sessionId, cmdToken, cmdLabel, resolveCmd, connectSignal, disconnectSignal, hideControlBar, onStatus, onCanConnect, ownerId, compact, compactLogin, takeOverOnMount }: SSHTerminalWidgetProps) {
  const sid = sessionId || widgetId;
  const generatedOwner = useId();
  const owner = ownerId ?? generatedOwner;
  const terminalRef = useRef<HTMLDivElement>(null);
  const termRef = useRef<Terminal | null>(null);
  const wsRef = useRef<WebSocket | null>(null);
  const fitAddonRef = useRef<FitAddon | null>(null);
  const resizeObserverRef = useRef<ResizeObserver | null>(null);
  const statusRef = useRef<ConnectionStatus>('idle');
  const detachedRef = useRef(false); // true when terminal disposed but WS kept alive
  const passwordRef = useRef('');

  const [status, setStatus] = useState<ConnectionStatus>('idle');
  const [error, setError] = useState<string | null>(null);
  const [username, setUsername] = useState<string>(() =>
    localStorage.getItem(`bosun-terminal-user-${serverId}`) || ''
  );
  const [password, setPassword] = useState<string>('');
  const [loginOpen, setLoginOpen] = useState(false);
  useEffect(() => { setLoginOpen(!compactLogin); }, [compactLogin]);

  useEffect(() => { passwordRef.current = password; }, [password]);

  // Save username to localStorage when changed (the password is never stored)
  const handleUsernameChange = (value: string) => {
    setUsername(value);
    if (value) {
      localStorage.setItem(`bosun-terminal-user-${serverId}`, value);
    }
  };

  // Derive WebSocket URL from current page origin (works with Cloudflare)
  const getWsUrl = () => {
    const proto = window.location.protocol === 'https:' ? 'wss' : 'ws';
    return `${proto}://${window.location.host}/ws/terminal`;
  };

  // keepAlive: if true, keep the WebSocket session on the server but release
  // the local terminal (used when the widget unmounts on a dashboard switch).
  const cleanup = useCallback((keepAlive = false) => {
    const tsm = getTerminalSessionManager();
    const ownedElsewhere = tsm.isOwnedByOther(sid, owner);

    if (keepAlive) {
      detachedRef.current = true;
      // Only the owner may mark the shared session detached; a view that was taken over must leave it alone.
      if (!ownedElsewhere) {
        tsm.releaseSession(sid, owner);
        tsm.detachFromSession(sid);
        tsm.setSessionStatus(sid, 'disconnected');
      }
      if (termRef.current) {
        termRef.current.dispose();
        termRef.current = null;
      }
      fitAddonRef.current = null;
      if (resizeObserverRef.current) {
        resizeObserverRef.current.disconnect();
        resizeObserverRef.current = null;
      }
      return;
    }

    // Full destroy - close WebSocket and clean up completely, but never close a socket another view owns.
    if (!ownedElsewhere) {
      tsm.releaseSession(sid, owner);
      tsm.destroySession(sid);
      if (wsRef.current) {
        wsRef.current.onopen = null;
        wsRef.current.onmessage = null;
        wsRef.current.onclose = null;
        wsRef.current.onerror = null;
        wsRef.current.close();
      }
    }
    wsRef.current = null;
    if (termRef.current) {
      termRef.current.dispose();
      termRef.current = null;
    }
    fitAddonRef.current = null;
    if (resizeObserverRef.current) {
      resizeObserverRef.current.disconnect();
      resizeObserverRef.current = null;
    }
    detachedRef.current = false;
  }, [sid, owner]);

  // The remote shell ended (e.g. the user typed `exit` or the session was
  // closed). Tear down the dead session and return to the login prompt rather
  // than leaving a stale terminal behind.
  const resetToLogin = useCallback(() => {
    cleanup(false);
    setError(null);
    setPassword('');
    passwordRef.current = '';
    setLoginOpen(false);
    setStatus('idle');
    statusRef.current = 'idle';
  }, [cleanup]);

  const connect = useCallback(async (targetUsername?: string, targetPassword?: string) => {
    const userToUse = (targetUsername ?? username).trim();
    const passToUse = targetPassword ?? passwordRef.current;

    if (!userToUse) {
      setError('Username required');
      return;
    }
    if (!passToUse) {
      setError('Password required');
      return;
    }

    // Prevent multiple concurrent connections
    if (wsRef.current?.readyState === WebSocket.OPEN) return;
    if (statusRef.current === 'connecting') return;

    // Close any orphaned WebSocket from a previous session
    const tsm = getTerminalSessionManager();
    if (wsRef.current && wsRef.current.readyState !== WebSocket.CLOSED) {
      wsRef.current.onclose = null;
      wsRef.current.onerror = null;
      wsRef.current.onmessage = null;
      wsRef.current.close();
      wsRef.current = null;
    }
    const existingSession = tsm.getSession(sid);
    if (existingSession?.ws && existingSession.ws.readyState === WebSocket.OPEN) {
      existingSession.ws.close();
      tsm.setSessionWebSocket(sid, null);
    }

    console.log('[WS] Connecting to:', getWsUrl(), 'serverId:', serverId, 'user:', userToUse);

    // Clean slate - destroy previous terminal + ws
    cleanup();
    ensureXtermCss();

    const term = createTerminal(fontSizeFor(terminalRef.current?.clientWidth ?? 0));
    const fitAddon = new FitAddon();
    term.loadAddon(fitAddon);
    term.open(terminalRef.current!);
    fitAddon.fit();

    termRef.current = term;
    fitAddonRef.current = fitAddon;
    tsm.setSessionTerminal(sid, term);

    const handleResize = createResizeHandler(termRef, fitAddonRef, wsRef);
    resizeObserverRef.current = new ResizeObserver(handleResize);
    if (terminalRef.current?.parentElement) {
      resizeObserverRef.current.observe(terminalRef.current.parentElement);
      handleResize();
    }

    term.onData((data) => {
      if (wsRef.current?.readyState === WebSocket.OPEN) {
        wsRef.current.send(data);
      }
    });

    setStatus('connecting');
    statusRef.current = 'connecting';
    setError(null);

    try {
      // A package's terminal command needs a fresh signed token for this attempt (a token is single use).
      let commandToken = cmdToken;
      let commandLabel = cmdLabel;
      if (resolveCmd) {
        const r = await resolveCmd();
        if (!r.token || !r.label) throw new Error('The server did not return a terminal token');
        commandToken = r.token;
        commandLabel = r.label;
      }
      if (commandToken && !commandLabel) throw new Error('A terminal command needs its label');
      if (commandLabel && !commandToken) throw new Error('A terminal command needs its token');

      // Get a short-lived WebSocket token
      const tokenRes = await fetchWithAuth('/api/ws-token', { method: 'POST' });
      const tokenJson = await tokenRes.json();

      if (!tokenJson.data?.token) {
        throw new Error(tokenJson.error?.message || 'Failed to get WebSocket token');
      }

      const url = new URL(getWsUrl());
      url.searchParams.set('sessionId', sid);
      url.searchParams.set('serverId', serverId);
      if (commandLabel) { url.searchParams.set('cmdLabel', commandLabel); if (commandToken) url.searchParams.set('cmdToken', commandToken); }
      url.searchParams.set('token', tokenJson.data.token);
      // Username is needed to match reattached sessions; the password is sent
      // as the first WebSocket frame so it never lands in URLs or access logs.
      url.searchParams.set('sshUser', userToUse);

      const ws = new WebSocket(url.toString());
      wsRef.current = ws;

      tsm.registerSession(sid, serverId, userToUse);
      tsm.claimSession(sid, owner);
      tsm.setSessionWebSocket(sid, ws);
      tsm.setSessionStatus(sid, 'connecting');

      ws.onopen = () => {
        console.log('[WS] Connected, authenticating as', userToUse);
        // Credentials frame for this connection only - never persisted.
        ws.send(JSON.stringify({ type: 'auth', password: passToUse }));
        // Send initial terminal dimensions
        setTimeout(() => {
          if (termRef.current && ws.readyState === WebSocket.OPEN) {
            ws.send(JSON.stringify({
              type: 'resize',
              cols: termRef.current.cols,
              rows: termRef.current.rows
            }));
          }
        }, 200);
      };

      ws.onmessage = (event) => {
        const data = typeof event.data === 'string' ? event.data : new TextDecoder().decode(event.data);

        // If detached (terminal disposed but WS kept alive), only buffer data
        if (detachedRef.current) {
          tsm.appendToBuffer(sid, data);
          return;
        }

        // The server sends this before closing when SSH auth/shell setup fails.
        const failure = data.match(/\*\*\* SSH (?:connection|shell) failed: (.*?) \*\*\*/);
        if (failure) {
          setError(failure[1] || 'Connection failed');
          setStatus('error');
          statusRef.current = 'error';
          tsm.setSessionStatus(sid, 'error');
          if (termRef.current) termRef.current.write(data);
          return;
        }

        // First output means the SSH session is up (auth happens during the
        // WebSocket handshake), so flip to connected and re-fit.
        if (statusRef.current !== 'connected') {
          setStatus('connected');
          statusRef.current = 'connected';
          tsm.setSessionStatus(sid, 'connected');
          setTimeout(() => {
            if (fitAddonRef.current && termRef.current) {
              try { fitAddonRef.current.fit(); } catch {}
              if (wsRef.current?.readyState === WebSocket.OPEN) {
                wsRef.current.send(JSON.stringify({
                  type: 'resize',
                  cols: termRef.current.cols,
                  rows: termRef.current.rows
                }));
              }
            }
          }, 100);
        }

        if (termRef.current) {
          termRef.current.write(data);
          tsm.appendToBuffer(sid, data);
        }
      };

      ws.onclose = (event) => {
        console.log('[WS] Disconnected:', event.code, event.reason);
        // A close while still connecting means the SSH login failed; surface
        // the reason (ssh2 puts e.g. "All configured authentication methods
        // failed" here). Otherwise the shell ended - drop back to the login
        // prompt so the user can sign in again.
        if (statusRef.current === 'connecting') {
          setError(event.reason || 'Connection failed');
          setStatus('error');
          statusRef.current = 'error';
          tsm.setSessionStatus(sid, 'error');
        } else if (statusRef.current === 'connected') {
          resetToLogin();
        }
      };

      ws.onerror = () => {
        console.error('[WS] WebSocket error');
      };

    } catch (err: any) {
      console.error('[WS] Connection error:', err);
      setError(err.message || 'Failed to connect');
      setStatus('error');
      statusRef.current = 'error';
    }
  }, [username, sid, serverId, cmdToken, cmdLabel, resolveCmd, cleanup, resetToLogin, owner]);

  // Disconnect from WebSocket server - FULL destroy (user clicked disconnect)
  const disconnect = useCallback(() => {
    cleanup(false);
    setLoginOpen(false);
    setStatus('idle');
    statusRef.current = 'idle';
  }, [cleanup]);

  // Report what a toolbar above the terminal shows, and keep its Connect button disabled until the login is filled in.
  useEffect(() => { onStatus?.(status); }, [status, onStatus]);
  useEffect(() => { onCanConnect?.(!!username.trim() && !!password); }, [username, password, onCanConnect]);

  // A shell view's Connect button bumps this after it fetched a fresh token; the props are already in place here.
  // Start from the value at mount: a remount (another container) must not replay an earlier Connect.
  const lastConnect = useRef(connectSignal ?? 0);
  useEffect(() => {
    if (!connectSignal || connectSignal === lastConnect.current) return;
    lastConnect.current = connectSignal;
    if (username.trim() && password) void connect(username, password);
  }, [connectSignal, username, password, connect]);

  const lastDisconnect = useRef(disconnectSignal ?? 0);
  useEffect(() => {
    if (!disconnectSignal || disconnectSignal === lastDisconnect.current) return;
    lastDisconnect.current = disconnectSignal;
    disconnect();
  }, [disconnectSignal, disconnect]);

  // Cleanup on unmount - detach but KEEP session alive on server so it persists
  // across dashboard switches.
  useEffect(() => {
    ensureXtermCss();
    return () => {
      cleanup(true);
    };
  }, [cleanup]);

  // Reattach to a live session after a dashboard switch.
  useEffect(() => {
    const tsm = getTerminalSessionManager();
    const existingSession = tsm.getSession(sid);

    if (existingSession?.ws && existingSession.ws.readyState === WebSocket.OPEN) {
      // Another view is already writing to this session. A shell view shows a take-over button; an explicit
      // Shell action (the container's button) is allowed to take it over immediately.
      if (tsm.isOwnedByOther(sid, owner)) {
        if (!takeOverOnMount) return;
      }
      tsm.claimSession(sid, owner);
      // A session that was still handshaking can never finish now that its
      // owning component unmounted, and the password isn't retained, so drop it
      // and let the user reconnect rather than fake a connected state.
      if (existingSession.status === 'connecting') {
        cleanup(false);
        return;
      }

      console.log('[TSM] Found existing session, reattaching:', sid);
      ensureXtermCss();

      const term = createTerminal(fontSizeFor(terminalRef.current?.clientWidth ?? 0));
      const fitAddon = new FitAddon();
      term.loadAddon(fitAddon);
      term.open(terminalRef.current!);
      fitAddon.fit();

      termRef.current = term;
      fitAddonRef.current = fitAddon;

      // Replay scrollback buffer
      for (const chunk of tsm.getBuffer(sid)) {
        term.write(chunk);
      }

      const ws = existingSession.ws;
      detachedRef.current = false;
      wsRef.current = ws;

      setStatus('connected');
      statusRef.current = 'connected';
      tsm.setSessionStatus(sid, 'connected');
      tsm.setSessionTerminal(sid, term);

      term.onData((data) => {
        if (wsRef.current?.readyState === WebSocket.OPEN) {
          wsRef.current.send(data);
        }
      });

      const handleResize = createResizeHandler(termRef, fitAddonRef, wsRef);
      resizeObserverRef.current = new ResizeObserver(handleResize);
      if (terminalRef.current?.parentElement) {
        resizeObserverRef.current.observe(terminalRef.current.parentElement);
      handleResize();
      }

      // Re-wire handlers to THIS component's refs (React creates new refs on
      // every mount, so the old closures point at dead refs).
      ws.onmessage = (event) => {
        const data = typeof event.data === 'string' ? event.data : new TextDecoder().decode(event.data);
        if (detachedRef.current) {
          tsm.appendToBuffer(sid, data);
          return;
        }
        if (termRef.current) termRef.current.write(data);
        tsm.appendToBuffer(sid, data);
      };
      ws.onclose = () => {
        // Shell ended - return to the login prompt.
        resetToLogin();
      };
      ws.onerror = () => {
        setStatus('error');
        statusRef.current = 'error';
        tsm.setSessionStatus(sid, 'error');
      };

      tsm.setSessionWebSocket(sid, ws);
      console.log('[TSM] Reattached to session:', sid);
      return;
    }

    // No auto-connect when no existing session - let the user sign in.
  }, [cleanup, resetToLogin, sid, owner, takeOverOnMount]);

  const handleConnect = () => {
    if (status === 'idle' || status === 'disconnected' || status === 'error') {
      if (username) {
        connect(username, password);
      }
    }
  };

  const handleDisconnect = () => {
    disconnect();
  };

  const handleReconnect = () => {
    if (username) {
      connect(username, password);
    }
  };

  return (
    <div className="no-drag flex h-full min-h-0 flex-1 flex-col overflow-hidden bg-[#0b1020]">
      {/* Terminal container */}
      <div className="relative min-h-[120px] flex-1">
        <div
          ref={terminalRef}
          className="no-drag absolute inset-0 p-1"
        />

        {/* Idle state - login form, or a Sign in button when a widget body is too short for it */}
        {status === 'idle' && compactLogin && !loginOpen && (
          <div className="absolute inset-0 flex flex-col items-center justify-center gap-2 bg-gray-900/90 p-2 text-center">
            <p className="text-xs text-gray-400">Sign in to open a shell</p>
            <button
              type="button"
              onClick={() => setLoginOpen(true)}
              className="no-drag rounded bg-blue-600 px-3 py-1.5 text-xs text-white hover:bg-blue-500"
            >
              Sign in
            </button>
          </div>
        )}
        {status === 'idle' && (!compactLogin || loginOpen) && (
          <div className={`absolute inset-0 flex ${compactLogin ? 'items-start' : 'items-center'} justify-center overflow-auto bg-gray-900/90 ${compact ? 'p-2' : 'p-3'}`}>
            <form className={`w-full ${compact ? 'max-w-[17rem]' : 'max-w-xs'} text-center`} onSubmit={(e) => { e.preventDefault(); handleConnect(); }}>
              <p className={`${compact ? 'mb-1.5 text-xs' : 'mb-3 text-sm'} text-gray-300`}>{compact ? 'Sign in' : 'Sign in to this server'}</p>
              <input
                type="text"
                value={username}
                onChange={(e) => handleUsernameChange(e.target.value)}
                placeholder="Username"
                aria-label="SSH username"
                autoComplete="username"
                autoCapitalize="off"
                autoCorrect="off"
                spellCheck={false}
                className={`no-drag w-full rounded border border-gray-600 bg-gray-800 text-gray-200 ${compact ? 'mb-1 px-2 py-1 text-xs' : 'mb-2 px-3 py-2 text-base sm:text-sm'}`}
              />
              <input
                type="password"
                value={password}
                onChange={(e) => setPassword(e.target.value)}
                placeholder="Password"
                aria-label="SSH password"
                autoComplete="current-password"
                className={`no-drag w-full rounded border border-gray-600 bg-gray-800 text-gray-200 ${compact ? 'mb-1.5 px-2 py-1 text-xs' : 'mb-3 px-3 py-2 text-base sm:text-sm'}`}
              />
              <button
                type="submit"
                disabled={!username || !password}
                className={`no-drag w-full rounded bg-blue-600 text-white hover:bg-blue-500 disabled:cursor-not-allowed disabled:opacity-50 ${compact ? 'px-2 py-1 text-xs' : 'px-4 py-2 text-sm'}`}
              >
                Connect
              </button>
              {compactLogin && (
                <button
                  type="button"
                  onClick={() => setLoginOpen(false)}
                  className="no-drag mt-1 w-full rounded px-2 py-1 text-xs text-gray-400 hover:text-gray-200"
                >
                  Cancel
                </button>
              )}
            </form>
          </div>
        )}

        {/* Error overlay */}
        {error && status !== 'idle' && (
          <div className="absolute inset-0 flex items-center justify-center overflow-auto bg-red-900/80 p-3">
            <div className="max-w-full text-center">
              <p className="text-red-200 text-sm mb-2">Connection Error</p>
              <p className="mb-3 break-words text-xs text-red-100">{error}</p>
              <button
                onClick={handleReconnect}
                className="px-3 py-1 bg-red-700 hover:bg-red-600 text-white text-xs rounded"
              >
                Retry
              </button>
            </div>
          </div>
        )}

        {/* Connecting overlay */}
        {status === 'connecting' && (
          <div className="absolute inset-0 bg-gray-900/80 flex items-center justify-center">
            <p className="text-gray-300 text-sm">Connecting...</p>
          </div>
        )}
      </div>

      {/* Control bar (a shell view above it has its own toolbar) */}
      {!hideControlBar && <div className="flex shrink-0 items-center justify-between gap-2 border-t border-gray-700 bg-gray-900 px-2 py-1">
        {/* Status indicator */}
        <div className="flex items-center gap-2">
          <span
            className={`w-2 h-2 rounded-full ${
              status === 'connected'
                ? 'bg-green-500'
                : status === 'connecting'
                ? 'bg-yellow-500 animate-pulse'
                : status === 'error'
                ? 'bg-red-500'
                : status === 'idle'
                ? 'bg-blue-500'
                : 'bg-gray-500'
            }`}
          />
          <span className="text-xs text-gray-400">
            {status === 'connected'
              ? 'Connected'
              : status === 'connecting'
              ? 'Connecting...'
              : status === 'error'
              ? 'Error'
              : status === 'idle'
              ? 'Idle'
              : 'Disconnected'}
          </span>
        </div>

        {/* Control buttons */}
        <div className="flex gap-2">
          {status === 'connected' ? (
            <button
              onClick={handleDisconnect}
              className="px-2 py-0.5 text-xs bg-gray-700 hover:bg-gray-600 text-gray-200 rounded"
            >
              Disconnect
            </button>
          ) : status !== 'idle' && (
            <button
              onClick={handleReconnect}
              disabled={status === 'connecting'}
              className="px-2 py-0.5 text-xs bg-blue-700 hover:bg-blue-600 text-white rounded disabled:opacity-50"
            >
              Retry
            </button>
          )}
        </div>
      </div>}
    </div>
  );
}
