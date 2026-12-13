/** @vitest-environment jsdom */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, createElement, type ReactNode } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { FilesContextMenu } from './FilesContextMenu';
import { FilesToolbarMenu } from './FilesToolbarMenu';

const entries = [
  { label: 'Open', icon: null, run: () => undefined },
  { label: 'Copy to', icon: null, run: () => undefined },
  { label: 'Move to', icon: null, run: () => undefined },
  { label: 'Archive', icon: null, run: () => undefined },
  { label: 'Delete', icon: null, run: () => undefined },
];

let host: HTMLDivElement;
let root: Root;
let rectSpy: ReturnType<typeof vi.spyOn>;

function render(node: ReactNode) {
  act(() => { root.render(createElement('div', { style: { transform: 'translate(88px, 76px)' } }, node)); });
}

beforeEach(() => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  Object.defineProperty(window, 'innerWidth', { configurable: true, value: 800 });
  Object.defineProperty(window, 'innerHeight', { configurable: true, value: 720 });
  rectSpy = vi.spyOn(Element.prototype, 'getBoundingClientRect').mockReturnValue({
    width: 180, height: 322, top: 0, left: 0, right: 180, bottom: 322, x: 0, y: 0,
    toJSON: () => ({}),
  });
  host = document.createElement('div');
  document.body.appendChild(host);
  root = createRoot(host);
});

afterEach(() => {
  act(() => { root.unmount(); });
  host.remove();
  rectSpy.mockRestore();
});

describe('FilesContextMenu', () => {
  it('portals outside the transformed card and uses placeMenu for left/top', () => {
    render(createElement(FilesContextMenu, { x: 100, y: 598, entries, onClose: () => undefined }));
    const menu = document.querySelector('[role="menu"]') as HTMLElement;
    expect(menu.parentElement).toBe(document.body);
    expect(host.contains(menu)).toBe(false);
    expect(menu.style.left).toBe('100px');
    expect(menu.style.top).toBe('276px');
  });

  it('closes on an outside mousedown, ignores an inside mousedown, and closes on Escape', () => {
    const onClose = vi.fn();
    render(createElement(FilesContextMenu, { x: 100, y: 100, entries, onClose }));
    const menu = document.querySelector('[role="menu"]') as HTMLElement;
    act(() => { menu.dispatchEvent(new MouseEvent('mousedown', { bubbles: true })); });
    expect(onClose).not.toHaveBeenCalled();
    act(() => { document.body.dispatchEvent(new MouseEvent('mousedown', { bubbles: true })); });
    expect(onClose).toHaveBeenCalledTimes(1);
    act(() => { document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true })); });
    expect(onClose).toHaveBeenCalledTimes(2);
  });

  it('renders the toolbar menu through the same portalled component', () => {
    const onFolderSize = vi.fn();
    const cardClick = vi.fn();
    render(createElement('div', { onClick: cardClick }, createElement(FilesToolbarMenu, { x: 700, y: 700, onClose: () => undefined, onFolderSize })));
    const menu = document.querySelector('[role="menu"]') as HTMLElement;
    expect(menu.parentElement).toBe(document.body);
    expect(menu.style.left).toBe('612px');
    expect(menu.style.top).toBe('378px');
    const item = menu.querySelector('[role="menuitem"]') as HTMLButtonElement;
    expect(item.textContent).toContain('Folder size');
    act(() => { item.dispatchEvent(new MouseEvent('click', { bubbles: true })); });
    expect(onFolderSize).toHaveBeenCalledTimes(1);
    expect(cardClick).not.toHaveBeenCalled();
  });
});
