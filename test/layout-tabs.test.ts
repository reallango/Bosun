import { describe, it, expect, vi, beforeEach } from 'vitest';
import { createElement } from 'react';
import { act, create, type ReactTestRenderer } from 'react-test-renderer';
import type { Block } from '@/lib/widgets/runtime/spec-v2';
import { LayoutBlocks, type LayoutUi } from '@/components/widgets/declarative/LayoutView';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const h = vi.hoisted(() => ({
  search: new URLSearchParams('tab=networks'),
  replace: vi.fn(),
}));

vi.mock('next/navigation', () => ({
  useRouter: () => ({ replace: h.replace }),
  usePathname: () => '/widgets/1/manage',
  useSearchParams: () => h.search,
}));


const text = (value: string) => ({ type: 'text', text: value }) as unknown as Block;
const tabs = (id: string, label: string, blocks: Block[]) => ({ id, label, blocks }) as unknown as Block;
const nested = {
  type: 'tabs',
  tabs: [
    tabs('networks', 'Networks', [text('INNER NETWORKS')]),
    tabs('bridges', 'Bridges & switches', [text('INNER BRIDGES')]),
    tabs('vlans', 'VLANs', [text('INNER VLANS')]),
  ],
} as unknown as Block;
const outer = {
  type: 'tabs',
  tabs: [
    tabs('overview', 'Overview', [text('OUTER OVERVIEW')]),
    tabs('networks', 'Networks', [text('OUTER NETWORKS'), nested]),
    tabs('backend', 'Backend', [text('OUTER BACKEND')]),
  ],
} as unknown as Block;

const ui = {
  actions: new Map(), allowed: () => true, busy: null, onAction: vi.fn(),
  renderView: () => null, onCancelJob: vi.fn(), page: true,
} as unknown as LayoutUi;

function render() {
  // React 19 defers the first render of a test renderer until act(), so `.root` is only available after it.
  let root!: ReactTestRenderer;
  act(() => { root = create(createElement(LayoutBlocks, { blocks: [outer], ctx: { data: {} }, ui })); });
  return root;
}

function button(root: ReactTestRenderer, label: string) {
  const found = root.root.findAll(n => n.type === 'button' && (n.children as unknown[]).includes(label));
  return found[0];
}

function selected(root: ReactTestRenderer, label: string) {
  return root.root.findAll(n => n.type === 'button' && (n.children as unknown[]).includes(label) && n.props.role === 'tab')
    .map(n => n.props['aria-selected'] as boolean);
}

function shown(root: ReactTestRenderer, value: string) {
  return root.root.findAll(n => typeof n.children[0] === 'string' && n.children[0] === value).length > 0;
}

describe('nested page tabs', () => {
  beforeEach(() => {
    h.search = new URLSearchParams('tab=networks');
    h.replace.mockReset();
    h.replace.mockImplementation((url: string) => {
      h.search = new URLSearchParams(url.split('?')[1] ?? '');
    });
  });

  it('keeps the outer tab selected when the inner tab changes, and clears the inner key on an outer switch', () => {
    let root = render();
    expect(shown(root, 'OUTER NETWORKS')).toBe(true);
    expect(shown(root, 'INNER NETWORKS')).toBe(true);

    act(() => { button(root, 'Bridges & switches').props.onClick(); });
    act(() => { root = render(); });

    expect(h.replace).toHaveBeenLastCalledWith('/widgets/1/manage?tab=networks&tab2=bridges', { scroll: false });
    expect(selected(root, 'Networks')).toEqual([true, false]);
    expect(shown(root, 'OUTER NETWORKS')).toBe(true);
    expect(shown(root, 'INNER BRIDGES')).toBe(true);
    expect(shown(root, 'OUTER OVERVIEW')).toBe(false);

    act(() => { button(root, 'Backend').props.onClick(); });
    act(() => { root = render(); });

    expect(h.replace).toHaveBeenLastCalledWith('/widgets/1/manage?tab=backend', { scroll: false });
    expect(h.search.has('tab2')).toBe(false);
    expect(shown(root, 'OUTER BACKEND')).toBe(true);
    expect(shown(root, 'INNER BRIDGES')).toBe(false);
    act(() => root.unmount());
  });

  it('falls back to the first tab for an unknown ?tab value', () => {
    h.search = new URLSearchParams('tab=not-a-tab');
    const root = render();
    expect(selected(root, 'Overview')).toEqual([true]);
    expect(shown(root, 'OUTER OVERVIEW')).toBe(true);
    expect(shown(root, 'OUTER NETWORKS')).toBe(false);
    act(() => root.unmount());
  });
});
