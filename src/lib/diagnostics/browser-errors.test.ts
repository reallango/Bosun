import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { clearBrowserErrors, firstStackFrame, installBrowserErrorCollector, recentBrowserErrors } from './browser-errors';

type Listener = (event: unknown) => void;
const listeners: Record<string, Listener[]> = {};

function fakeWindow() {
  const target = {
    addEventListener: (type: string, listener: Listener) => {
      (listeners[type] ??= []).push(listener);
    },
  };
  (globalThis as unknown as { window?: unknown }).window = target;
}

function fire(type: string, event: unknown) {
  for (const listener of listeners[type] ?? []) listener(event);
}

beforeEach(() => {
  for (const key of Object.keys(listeners)) delete listeners[key];
  delete (globalThis as unknown as Record<string, unknown>).__bosunBrowserErrors;
  clearBrowserErrors();
  fakeWindow();
  installBrowserErrorCollector();
});

afterEach(() => {
  delete (globalThis as unknown as { window?: unknown }).window;
  clearBrowserErrors();
});

describe('firstStackFrame', () => {
  it('returns file:line for the first real frame, keeping only a URL path', () => {
    const stack = [
      'Error: boom',
      '    at doThing (https://bosun.example.com/_next/static/chunks/main.js:12:34)',
      '    at other (https://bosun.example.com/_next/static/chunks/app.js:99:1)',
    ].join('\n');
    expect(firstStackFrame(stack)).toBe('/_next/static/chunks/main.js:12');
  });

  it('handles frames without parentheses and returns null without a stack', () => {
    expect(firstStackFrame('Error: boom\n    at /app/report-issue.ts:55:3')).toBe('/app/report-issue.ts:55');
    expect(firstStackFrame('Error: boom\n    render@https://bosun.example.com/_next/static/chunks/main.js:12:34')).toBe('/_next/static/chunks/main.js:12');
    expect(firstStackFrame('')).toBeNull();
    expect(firstStackFrame(null)).toBeNull();
  });
});

describe('browser error collector', () => {
  it('records window errors with the first frame', () => {
    const error = new Error('Uncaught failure');
    error.stack = '';
    fire('error', { message: 'Uncaught failure', error });
    expect(recentBrowserErrors()).toEqual(['Uncaught failure']);
  });

  it('records unhandled rejections, including non-Error reasons', () => {
    fire('unhandledrejection', { reason: 'plain text reason' });
    expect(recentBrowserErrors()).toEqual(['plain text reason']);
  });

  it('scrubs messages and keeps at most ten', () => {
    for (let i = 0; i < 12; i += 1) fire('error', { message: `failure ${i} at 10.1.2.3` });
    const errors = recentBrowserErrors();
    expect(errors).toHaveLength(10);
    expect(errors[0]).toBe('failure 2 at <ip>');
    expect(errors[9]).toBe('failure 11 at <ip>');
  });
});
