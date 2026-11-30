/**
 * Browser error collector for the bug report: the last few uncaught errors and unhandled promise rejections since the
 * page loaded. Installed once in the app shell; keeps only the first stack frame as `file:line` and scrubs everything
 * (GitHub issues are public).
 */
import { scrub } from './scrub';

export const MAX_BROWSER_ERRORS = 10;

export interface BrowserErrorEntry {
  message: string;
  /** `file:line` of the first stack frame, or null when there was no stack. */
  frame: string | null;
}

interface BrowserErrorState {
  installed: boolean;
  entries: BrowserErrorEntry[];
}

const STATE_KEY = '__bosunBrowserErrors';
const MAX_MESSAGE_LENGTH = 400;

function state(): BrowserErrorState {
  const g = globalThis as unknown as Record<string, BrowserErrorState | undefined>;
  if (!g[STATE_KEY]) g[STATE_KEY] = { installed: false, entries: [] };
  return g[STATE_KEY] as BrowserErrorState;
}

/** The first stack frame as `file:line`, without the origin: a URL keeps only its path. */
export function firstStackFrame(stack: string | null | undefined): string | null {
  for (const raw of String(stack ?? '').split('\n')) {
    const line = raw.trim();
    if (!line || /^[A-Za-z]*Error\b/.test(line)) continue;
    const match = /([^\s()]+):(\d+):\d+\)?$/.exec(line);
    if (!match) continue;
    let file = match[1];
    // Firefox writes `function@url:line:col`; drop the function name.
    const at = file.indexOf('@');
    if (at > 0 && !file.slice(0, at).includes('/')) file = file.slice(at + 1);
    if (/^https?:\/\//i.test(file)) {
      try { file = new URL(file).pathname; } catch { /* keep the raw value */ }
    } else {
      file = file.replace(/^[a-z][a-z0-9+.-]*:\/\/+/, '');
    }
    return `${file}:${match[2]}`;
  }
  return null;
}

function add(message: unknown, stack: string | null | undefined): void {
  const s = state();
  const text = String(message ?? '').replace(/\s+/g, ' ').trim().slice(0, MAX_MESSAGE_LENGTH) || 'Unknown error';
  s.entries.push({ message: text, frame: firstStackFrame(stack) });
  if (s.entries.length > MAX_BROWSER_ERRORS) s.entries.splice(0, s.entries.length - MAX_BROWSER_ERRORS);
}

/** Start listening for window errors and unhandled rejections. Idempotent. */
export function installBrowserErrorCollector(): void {
  if (typeof window === 'undefined') return;
  const s = state();
  if (s.installed) return;
  s.installed = true;
  window.addEventListener('error', event => {
    const error = event.error instanceof Error ? event.error : null;
    add(error?.message || event.message, error?.stack);
  });
  window.addEventListener('unhandledrejection', event => {
    const reason = event.reason;
    const error = reason instanceof Error ? reason : null;
    add(error?.message || (typeof reason === 'string' ? reason : 'Unhandled promise rejection'), error?.stack);
  });
}

/** The collected errors, scrubbed and ready to show, oldest first. */
export function recentBrowserErrors(limit = MAX_BROWSER_ERRORS): string[] {
  const count = Math.max(0, Math.floor(limit));
  if (count === 0) return [];
  return state().entries.slice(-count).map(({ message, frame }) => {
    const text = scrub(message);
    return frame ? `${text} (${scrub(frame)})` : text;
  });
}

/** Forget every collected error (tests). */
export function clearBrowserErrors(): void {
  state().entries = [];
}
