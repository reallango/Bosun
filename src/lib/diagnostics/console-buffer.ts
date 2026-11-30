/**
 * A small ring buffer of the server's `console.error` output, for the bug report. There is no logging framework here:
 * the process writes errors with `console.error`, so the buffer wraps that once and keeps the last few lines. It is
 * bounded (50 lines by default) and only kept in memory.
 */
export const DEFAULT_CONSOLE_ERROR_LINES = 50;
const MAX_LINE_LENGTH = 600;

interface ConsoleErrorState {
  installed: boolean;
  original: typeof console.error | null;
  lines: string[];
}

const STATE_KEY = '__bosunConsoleErrors';

function state(): ConsoleErrorState {
  const g = globalThis as unknown as Record<string, ConsoleErrorState | undefined>;
  if (!g[STATE_KEY]) g[STATE_KEY] = { installed: false, original: null, lines: [] };
  return g[STATE_KEY] as ConsoleErrorState;
}

function formatArg(arg: unknown): string {
  if (arg instanceof Error) return `${arg.name}: ${arg.message}`;
  if (typeof arg === 'string') return arg;
  if (arg === null || arg === undefined) return String(arg);
  if (typeof arg === 'object') {
    try { return JSON.stringify(arg); } catch { return '[unserialisable object]'; }
  }
  return String(arg);
}

function formatLine(args: unknown[]): string {
  return args.map(formatArg).join(' ').replace(/\s+/g, ' ').trim().slice(0, MAX_LINE_LENGTH);
}

/** Capture `console.error` from now on. Idempotent: a second call (another import, a hot reload) does nothing. */
export function installConsoleErrorBuffer(maxLines = DEFAULT_CONSOLE_ERROR_LINES): void {
  const s = state();
  if (s.installed) return;
  s.installed = true;
  s.original = console.error.bind(console);
  console.error = (...args: unknown[]) => {
    try {
      s.lines.push(formatLine(args));
      if (s.lines.length > maxLines) s.lines.splice(0, s.lines.length - maxLines);
    } catch { /* never let the buffer break logging */ }
    s.original?.(...args);
  };
}

/** The last `limit` error lines, oldest first. */
export function recentConsoleErrors(limit = 10): string[] {
  const s = state();
  const count = Math.max(0, Math.floor(limit));
  return count === 0 ? [] : s.lines.slice(-count);
}

/** Forget every captured line (tests, or after a report is built). */
export function clearConsoleErrors(): void {
  state().lines = [];
}
