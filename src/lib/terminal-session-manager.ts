/**
 * Terminal Session Manager - maintains persistent SSH sessions across dashboard switches
 * 
 * This module provides a singleton that manages terminal sessions on the client side.
 * Sessions are keyed by widgetId and persist even when the component unmounts.
 */

import { Terminal } from '@xterm/xterm';
import { shellOwnership } from '@/lib/widgets/runtime/shell-session';

export interface TerminalSessionConfig {
  serverId: string;
  username: string;
}

export interface TerminalSessionState {
  widgetId: string;
  serverId: string;
  username: string;
  status: 'connecting' | 'authenticating' | 'connected' | 'idle' | 'error' | 'disconnected';
  /** The view currently allowed to write to the terminal (another view must take over). */
  ownerId: string | null;
  ws: WebSocket | null;
  term: Terminal | null;
  scrollbackBuffer: string[];
  maxBufferLines: number;
  createdAt: number;
  lastActivity: number;
}

// Singleton instance
let sessionManagerInstance: TerminalSessionManager | null = null;

class TerminalSessionManager {
  private sessions: Map<string, TerminalSessionState> = new Map();
  private listeners = new Set<() => void>();
  
  private constructor() {
    // Clean up all sessions on page unload
    if (typeof window !== 'undefined') {
      window.addEventListener('beforeunload', () => {
        this.destroyAll();
      });
    }
  }
  
  static getInstance(): TerminalSessionManager {
    if (!sessionManagerInstance) {
      sessionManagerInstance = new TerminalSessionManager();
    }
    return sessionManagerInstance;
  }

  /** Watch the set of live sessions (a shell view shows a dot next to the targets that have one). */
  subscribe(listener: () => void): () => void {
    this.listeners.add(listener);
    return () => { this.listeners.delete(listener); };
  }

  private notify(): void {
    for (const listener of Array.from(this.listeners)) {
      try { listener(); } catch { /* one view failing must not stop the others */ }
    }
  }

  /** The ids of the sessions whose WebSocket is still open (attached or detached). */
  liveSessionIds(): string[] {
    const open = typeof WebSocket !== 'undefined' ? WebSocket.OPEN : 1;
    return Array.from(this.sessions.values()).filter(s => s.ws && s.ws.readyState === open).map(s => s.widgetId);
  }

  hasLiveSession(widgetId: string): boolean {
    const session = this.sessions.get(widgetId);
    const open = typeof WebSocket !== 'undefined' ? WebSocket.OPEN : 1;
    return !!session?.ws && session.ws.readyState === open;
  }
  
  /**
   * Get or create a session entry for a widget
   */
  getOrCreateSession(widgetId: string): TerminalSessionState | null {
    return this.sessions.get(widgetId) || null;
  }
  
  /**
   * Get an existing session (does NOT create)
   */
  getSession(widgetId: string): TerminalSessionState | null {
    return this.sessions.get(widgetId) || null;
  }
  
  /**
   * Register a new session
   */
  registerSession(widgetId: string, serverId: string, username: string): TerminalSessionState {
    // Check if session already exists
    const existing = this.sessions.get(widgetId);
    if (existing) {
      return existing;
    }
    
    const session: TerminalSessionState = {
      widgetId,
      serverId,
      username,
      status: 'idle',
      ownerId: null,
      ws: null,
      term: null,
      scrollbackBuffer: [],
      maxBufferLines: 10000,
      createdAt: Date.now(),
      lastActivity: Date.now(),
    };
    
    this.sessions.set(widgetId, session);
    console.log('[TSM] Created session:', widgetId);
    this.notify();
    return session;
  }
  
  /** The view that currently owns the session, or null when nobody is attached. */
  ownerOf(widgetId: string): string | null {
    return this.sessions.get(widgetId)?.ownerId ?? null;
  }

  /** Make this view the one allowed to write to the session. */
  claimSession(widgetId: string, ownerId: string): boolean {
    const session = this.sessions.get(widgetId);
    if (!session) return false;
    if (session.ownerId !== ownerId) {
      session.ownerId = ownerId;
      this.notify();
    }
    return true;
  }

  /** Release the session if this view owns it; false means another view owns it (leave it alone). */
  releaseSession(widgetId: string, ownerId: string): boolean {
    const session = this.sessions.get(widgetId);
    if (!session) return true;
    if (session.ownerId && session.ownerId !== ownerId) return false;
    if (session.ownerId !== null) {
      session.ownerId = null;
      this.notify();
    }
    return true;
  }

  /** True when another live view owns this session, so this one must show a take-over instead of attaching. */
  isOwnedByOther(widgetId: string, ownerId: string): boolean {
    const session = this.sessions.get(widgetId);
    const closed = typeof WebSocket !== 'undefined' ? WebSocket.CLOSED : 3;
    // A socket that is still handshaking already has an owner; only a closed one is free again.
    const live = !!session?.ws && session.ws.readyState !== closed;
    return shellOwnership(session?.ownerId, ownerId, live) === 'other';
  }

  /**
   * Add data to scrollback buffer
   */
  appendToBuffer(widgetId: string, data: string): void {
    const session = this.sessions.get(widgetId);
    if (!session) return;
    session.scrollbackBuffer.push(data);
    // Trim if over limit
    if (session.scrollbackBuffer.length > session.maxBufferLines) {
      session.scrollbackBuffer.splice(0, session.scrollbackBuffer.length - session.maxBufferLines);
    }
    session.lastActivity = Date.now();
  }
  
  /**
   * Get scrollback buffer
   */
  getBuffer(widgetId: string): string[] {
    return this.sessions.get(widgetId)?.scrollbackBuffer || [];
  }
  
  /**
   * Update session status
   */
  setSessionStatus(widgetId: string, status: TerminalSessionState['status']): void {
    const session = this.sessions.get(widgetId);
    if (session) {
      session.status = status;
      session.lastActivity = Date.now();
      this.notify();
    }
  }
  
  /**
   * Update session WebSocket
   */
  setSessionWebSocket(widgetId: string, ws: WebSocket | null): void {
    const session = this.sessions.get(widgetId);
    if (session) {
      session.ws = ws;
      session.lastActivity = Date.now();
      this.notify();
    }
  }
  
  /**
   * Update session terminal
   */
  setSessionTerminal(widgetId: string, term: Terminal | null): void {
    const session = this.sessions.get(widgetId);
    if (session) {
      session.term = term;
      session.lastActivity = Date.now();
      this.notify();
    }
  }
  
  /**
   * Check if a session exists and is connected
   */
  hasActiveSession(widgetId: string): boolean {
    const session = this.sessions.get(widgetId);
    return session !== undefined && session.status === 'connected';
  }
  
  /**
   * Detach from session (keep alive but release terminal)
   */
  detachFromSession(widgetId: string): void {
    const session = this.sessions.get(widgetId);
    if (session) {
      session.term = null;
      session.lastActivity = Date.now();
      console.log('[TSM] Detached from session:', widgetId);
      this.notify();
    }
  }
  
  /**
   * Close a session on the server too (the person pressed Close), not just release it locally.
   */
  closeSession(widgetId: string, ownerId?: string): boolean {
    const session = this.sessions.get(widgetId);
    if (!session) return false;
    if (ownerId && this.isOwnedByOther(widgetId, ownerId)) return false;
    const open = typeof WebSocket !== 'undefined' ? WebSocket.OPEN : 1;
    try {
      if (session?.ws && session.ws.readyState === open) session.ws.send(JSON.stringify({ type: 'close' }));
    } catch { /* the socket may already be gone; closing it below is what matters */ }
    this.destroySession(widgetId);
    return true;
  }

  /**
   * Destroy a specific session
   */
  destroySession(widgetId: string): void {
    const session = this.sessions.get(widgetId);
    if (session) {
      // Clear scrollback buffer
      session.scrollbackBuffer = [];
      // Close WebSocket if exists
      if (session.ws) {
        session.ws.close();
        session.ws = null;
      }
      // Dispose terminal if exists
      if (session.term) {
        session.term.dispose();
        session.term = null;
      }
      this.sessions.delete(widgetId);
      console.log('[TSM] Destroyed session:', widgetId);
      this.notify();
    }
  }
  
  /**
   * Destroy all sessions (cleanup on tab close)
   */
  destroyAll(): void {
    console.log('[TSM] Destroying all sessions, count:', this.sessions.size);
    // Iterate over all widget IDs
    const widgetIds = Array.from(this.sessions.keys());
    for (const widgetId of widgetIds) {
      this.destroySession(widgetId);
    }
  }
  
  /**
   * Get all active sessions
   */
  getAllSessions(): TerminalSessionState[] {
    return Array.from(this.sessions.values());
  }
  
  /**
   * Get session count
   */
  getSessionCount(): number {
    return this.sessions.size;
  }
}

/**
 * Get singleton instance of TerminalSessionManager
 */
export function getTerminalSessionManager(): TerminalSessionManager {
  return TerminalSessionManager.getInstance();
}