import { describe, it, expect, vi, afterEach } from 'vitest';
import { create, act, type ReactTestRenderer } from 'react-test-renderer';
import { createElement } from 'react';
import { FilesContextMenu } from './FilesContextMenu';

const entries = [
  { label: 'Open', icon: null, run: () => undefined },
  { label: 'Copy to', icon: null, run: () => undefined },
  { label: 'Move to', icon: null, run: () => undefined },
  { label: 'Archive', icon: null, run: () => undefined },
  { label: 'Delete', icon: null, run: () => undefined },
];

afterEach(() => { vi.unstubAllGlobals(); });

describe('FilesContextMenu', () => {
  it('flips above the pointer and stays inside a small viewport', () => {
    vi.stubGlobal('window', {
      innerWidth: 800, innerHeight: 720,
      addEventListener: vi.fn(), removeEventListener: vi.fn(),
    });
    let renderer!: ReactTestRenderer;
    act(() => {
      renderer = create(
        createElement(FilesContextMenu, { x: 100, y: 598, entries, onClose: () => undefined }),
        { createNodeMock: () => ({ getBoundingClientRect: () => ({ width: 180, height: 322 }) }) },
      );
    });
    const menu = renderer.root.findByProps({ role: 'menu' });
    expect(menu.props.style).toMatchObject({ left: 100, top: 276, maxHeight: 'calc(100dvh - 16px)' });
  });

  it('clamps the menu to the left and top margins', () => {
    vi.stubGlobal('window', {
      innerWidth: 800, innerHeight: 720,
      addEventListener: vi.fn(), removeEventListener: vi.fn(),
    });
    let renderer!: ReactTestRenderer;
    act(() => {
      renderer = create(
        createElement(FilesContextMenu, { x: 790, y: 700, entries, onClose: () => undefined }),
        { createNodeMock: () => ({ getBoundingClientRect: () => ({ width: 180, height: 322 }) }) },
      );
    });
    const menu = renderer.root.findByProps({ role: 'menu' });
    expect(menu.props.style).toMatchObject({ left: 612, top: 378 });
  });
});
