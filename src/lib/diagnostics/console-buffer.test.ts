import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { clearConsoleErrors, installConsoleErrorBuffer, recentConsoleErrors } from './console-buffer';

const original = console.error;
let calls: unknown[][];

/** A recorder under the patched console.error, so the buffer captures while the test still sees the calls. */
function recorder() {
  calls = [];
  console.error = (...args: unknown[]) => { calls.push(args); };
  delete (globalThis as unknown as Record<string, unknown>).__bosunConsoleErrors;
  installConsoleErrorBuffer();
}

beforeEach(recorder);

afterEach(() => {
  console.error = original;
  delete (globalThis as unknown as Record<string, unknown>).__bosunConsoleErrors;
});

describe('console error buffer', () => {
  it('keeps the last error lines and still writes them to the console', () => {
    console.error('first failure');
    console.error('second', 'failure');
    expect(recentConsoleErrors()).toEqual(['first failure', 'second failure']);
    expect(calls).toEqual([['first failure'], ['second', 'failure']]);
  });

  it('formats errors, objects and extra arguments on one line', () => {
    console.error('request failed:', new Error('boom'), { status: 500 });
    expect(recentConsoleErrors()).toEqual(['request failed: Error: boom {"status":500}']);
  });

  it('is bounded and returns only the newest lines', () => {
    for (let i = 0; i < 60; i += 1) console.error(`line ${i}`);
    const lines = recentConsoleErrors(10);
    expect(lines).toHaveLength(10);
    expect(lines[0]).toBe('line 50');
    expect(lines[9]).toBe('line 59');
    expect(recentConsoleErrors(50)).toHaveLength(50);
  });

  it('installs only once', () => {
    const patched = console.error;
    installConsoleErrorBuffer();
    expect(console.error).toBe(patched);
  });

  it('clears the captured lines', () => {
    console.error('gone');
    clearConsoleErrors();
    expect(recentConsoleErrors()).toEqual([]);
  });
});
