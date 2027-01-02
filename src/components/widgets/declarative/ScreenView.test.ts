import { beforeEach, describe, expect, it, vi } from 'vitest';
import { createElement } from 'react';
import { act, create, type ReactTestRenderer } from 'react-test-renderer';
import type { Block } from '@/lib/widgets/runtime/spec-v2';
import type { ScreenSpec } from '@/lib/widgets/runtime/spec-screens';
import type { ViewContext } from '@/lib/widgets/runtime/layout';
import type { LayoutUi } from './LayoutView';
import { ScreenView } from './ScreenView';
import { EditorBlock } from './EditorBlock';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const h = vi.hoisted(() => ({
  handler: null as null | ((url: string, init?: RequestInit) => Promise<Response>),
}));

vi.mock('@/lib/api/fetchWithAuth', () => ({
  fetchWithAuth: (url: string, init?: RequestInit) => h.handler!(url, init),
}));

vi.mock('next/navigation', () => ({
  useRouter: () => ({ replace: vi.fn(), push: vi.fn() }),
  usePathname: () => '/widgets/1/manage',
  useSearchParams: () => new URLSearchParams(),
}));

const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), {
  status, headers: { 'content-type': 'application/json' },
});
const stored = (datasets: Record<string, unknown>) => json({ data: { datasets } });
const live = (data: unknown) => json({ data: { data } });

const fields = [
  { name: 'name', label: 'Name', input: 'text', value: 'datasets.cur.settings.name', required: true, placeholder: 'my-container' },
  { name: 'image', label: 'Image', input: 'text', value: 'datasets.cur.settings.image', required: true, placeholder: 'nginx:latest' },
] as const;
const editor = { type: 'editor', param: 'settings', fields, submits: [] } as unknown as Block;
const screen = {
  kind: 'dialog', title: 'Edit {context.name}', size: 'lg', keepOpenAfterSubmit: false,
  load: {
    cur: { dataset: 'inspect', args: { name: 'context.name' } },
    networks: { dataset: 'networks', args: {} },
  },
  blocks: [editor],
} as unknown as ScreenSpec;
const context = { context: { name: 'sw-rc1' }, data: {} } as unknown as ViewContext;
const ui = {
  actions: new Map(), allowed: () => true, busy: null, onAction: vi.fn(),
  renderView: () => null, onCancelJob: vi.fn(),
} as unknown as LayoutUi;

const curData = { settings: { name: 'sw-rc1', image: 'alpine:3.20' } };

function flush() {
  return act(async () => {
    await Promise.resolve();
    await Promise.resolve();
    await new Promise(resolve => setTimeout(resolve, 0));
  });
}

function shown(root: ReactTestRenderer, value: string) {
  return root.root.findAll(n => n.children.some(c => typeof c === 'string' && c.trim() === value)).length > 0;
}

function inputWithPlaceholder(root: ReactTestRenderer, placeholder: string) {
  return root.root.findAll(n => n.type === 'input' && n.props.placeholder === placeholder);
}

async function renderScreen() {
  let root!: ReactTestRenderer;
  await act(async () => { root = create(createElement(ScreenView, { screen, context, serverId: 's1', widgetType: 'docker_containers', ui })); });
  return root;
}

describe('ScreenView dataset loading', () => {
  beforeEach(() => { h.handler = null; });

  it('waits for a blocking dataset that is missing from the stored batch before mounting the editor', async () => {
    let releaseCur!: () => void;
    const gate = new Promise<void>(resolve => { releaseCur = resolve; });
    h.handler = async (url) => {
      if (url.endsWith('/stored')) return stored({ networks: { data: [{ name: 'bridge' }], collectedAt: new Date().toISOString() } });
      if (url.endsWith('/inspect')) { await gate; return live(curData); }
      return live([{ name: 'bridge' }]);
    };
    const root = await renderScreen();
    await flush();

    // The stored batch filled `networks`, but `cur` (the dataset the form reads) has no stored copy yet: no editor.
    expect(shown(root, 'Loading from the host…')).toBe(true);
    expect(inputWithPlaceholder(root, 'e.g. my-container')).toHaveLength(0);

    releaseCur();
    await flush();

    expect(shown(root, 'Loading from the host…')).toBe(false);
    const name = inputWithPlaceholder(root, 'e.g. my-container');
    expect(name).toHaveLength(1);
    expect(name[0].props.value).toBe('sw-rc1');
    expect(inputWithPlaceholder(root, 'e.g. nginx:latest')[0].props.value).toBe('alpine:3.20');
    await act(async () => root.unmount());
  });

  it('shows a dataset error and settles instead of waiting forever', async () => {
    h.handler = async (url) => {
      if (url.endsWith('/stored')) return stored({ networks: { data: [{ name: 'bridge' }], collectedAt: new Date().toISOString() } });
      if (url.endsWith('/inspect')) return json({ error: { message: 'inspect failed' } }, 500);
      return live([{ name: 'bridge' }]);
    };
    const root = await renderScreen();
    await flush();

    expect(shown(root, 'inspect failed')).toBe(true);
    expect(shown(root, 'Loading from the host…')).toBe(false);
    expect(inputWithPlaceholder(root, 'e.g. my-container')).toHaveLength(1);
    await act(async () => root.unmount());
  });

  it('shows the stored copy at once when every blocking dataset is stored, then refreshes live', async () => {
    let releaseCur!: () => void;
    const gate = new Promise<void>(resolve => { releaseCur = resolve; });
    h.handler = async (url) => {
      if (url.endsWith('/stored')) {
        return stored({
          cur: { data: curData, collectedAt: new Date().toISOString() },
          networks: { data: [{ name: 'bridge' }], collectedAt: new Date().toISOString() },
        });
      }
      if (url.endsWith('/inspect')) { await gate; return live(curData); }
      return live([{ name: 'bridge' }]);
    };
    const root = await renderScreen();
    await flush();

    expect(inputWithPlaceholder(root, 'e.g. my-container')[0].props.value).toBe('sw-rc1');
    expect(shown(root, 'Refreshing…')).toBe(true);

    releaseCur();
    await flush();
    expect(shown(root, 'Refreshing…')).toBe(false);
    await act(async () => root.unmount());
  });
});

describe('EditorBlock late datasets', () => {
  const editorUi = {
    actions: new Map(), allowed: () => true, busy: null, onAction: vi.fn(),
    renderView: () => null, onCancelJob: vi.fn(),
  } as unknown as LayoutUi;
  const block = editor as unknown as Extract<Block, { type: 'editor' }>;

  it('re-seeds untouched fields when the dataset arrives after mount', async () => {
    const before = { data: {} } as unknown as ViewContext;
    const after = { data: {}, datasets: { cur: curData } } as unknown as ViewContext;
    let root!: ReactTestRenderer;
    await act(async () => { root = create(createElement(EditorBlock, { block, ctx: before, ui: editorUi })); });
    expect(inputWithPlaceholder(root, 'e.g. my-container')[0].props.value).toBe('');

    await act(async () => { root.update(createElement(EditorBlock, { block, ctx: after, ui: editorUi })); });
    expect(inputWithPlaceholder(root, 'e.g. my-container')[0].props.value).toBe('sw-rc1');
    expect(inputWithPlaceholder(root, 'e.g. nginx:latest')[0].props.value).toBe('alpine:3.20');
    await act(async () => root.unmount());
  });

  it('never overwrites a field the person edited', async () => {
    const before = { data: {} } as unknown as ViewContext;
    const after = { data: {}, datasets: { cur: curData } } as unknown as ViewContext;
    let root!: ReactTestRenderer;
    await act(async () => { root = create(createElement(EditorBlock, { block, ctx: before, ui: editorUi })); });
    await act(async () => {
      inputWithPlaceholder(root, 'e.g. nginx:latest')[0].props.onChange({ target: { value: 'nginx:1.27' } });
    });

    await act(async () => { root.update(createElement(EditorBlock, { block, ctx: after, ui: editorUi })); });
    expect(inputWithPlaceholder(root, 'e.g. nginx:latest')[0].props.value).toBe('nginx:1.27');
    expect(inputWithPlaceholder(root, 'e.g. my-container')[0].props.value).toBe('sw-rc1');
    await act(async () => root.unmount());
  });

  it('lets a block ask whether the person may run an action, and hides it when not (level 36)', async () => {
    h.handler = async () => stored({});
    const gated = { kind: 'page', title: 'Control', load: {}, blocks: [
      { type: 'notice', level: 'error', text: 'Stops the printer at once', when: { field: 'can.stop', equals: true } },
      { type: 'notice', level: 'info', text: 'You may only look', when: { field: 'can.stop', equals: false } },
    ] } as unknown as ScreenSpec;
    for (const may of [true, false]) {
      const mine = { ...ui, actions: new Map([['stop', { id: 'stop', label: 'Stop' }]]), allowed: () => may } as unknown as LayoutUi;
      let r!: ReactTestRenderer;
      act(() => { r = create(createElement(ScreenView, { screen: gated, context, serverId: 's1', widgetType: 'docker', ui: mine })); });
      await flush();
      const seen = JSON.stringify(r.toJSON());
      expect(seen.includes('Stops the printer at once'), String(may)).toBe(may);
      expect(seen.includes('You may only look'), String(may)).toBe(!may);
      act(() => r.unmount());
    }
  });
});
