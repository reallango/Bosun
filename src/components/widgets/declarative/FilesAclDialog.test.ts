/** @vitest-environment jsdom */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, createElement } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { FilesAclDialog } from './FilesAclDialog';
import { WINDOWS_ACL } from '../../../../test/fixtures/files-windows';
import { SERVICE_ACCOUNT_HINT, serviceAccountHint } from '@/lib/widgets/runtime/service-hint';

const ETAG_AFTER = 'b'.repeat(64);
const NEW_ACE = {
  principal: 'BOSUN-VM\\auditor', sid: 'S-1-5-21-1111111111-2222222222-3333333333-1003', type: 'allow',
  rights: ['Read'], mask: 1179785, inherited: false, appliesTo: ['ThisFolderOnly'], applies_to: 'ThisFolderOnly',
};

const action = (id: string, label: string) => ({ id, label, permission: 'files.admin', result: 'toast', after: 'refresh', params: {} });
const actions = {
  add: action('acl_add', 'Add permission'), remove: action('acl_remove', 'Remove permission'),
  inheritance: action('acl_inheritance', 'Inheritance'), owner: action('acl_owner', 'Change owner'),
} as never;

let host: HTMLDivElement;
let root: Root | null = null;

async function flush() {
  await act(async () => {
    await Promise.resolve();
    await Promise.resolve();
    await new Promise(resolve => setTimeout(resolve, 0));
  });
}

async function render(props: Record<string, unknown> = {}) {
  if (root) act(() => { root!.unmount(); });
  const r = createRoot(host);
  root = r;
  act(() => {
    r.render(createElement(FilesAclDialog, {
      itemName: 'notes.txt', path: 'C:\\notes.txt', isFolder: false, jail: 'C:\\',
      actions, loadAcl: async () => ({ ok: true as const, data: WINDOWS_ACL }),
      runAction: vi.fn(), onClose: vi.fn(), ...props,
    } as never));
  });
  await flush();
}

async function click(el: Element) {
  await act(async () => {
    el.dispatchEvent(new MouseEvent('click', { bubbles: true }));
    await Promise.resolve();
  });
  await flush();
}

async function setInput(el: HTMLInputElement, value: string) {
  const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')?.set;
  await act(async () => {
    setter?.call(el, value);
    el.dispatchEvent(new Event('input', { bubbles: true }));
    await Promise.resolve();
  });
  await flush();
}

const button = (text: string, scope: ParentNode = document.body) =>
  Array.from(scope.querySelectorAll('button')).find(b => (b.textContent ?? '').includes(text)) as HTMLButtonElement | undefined;

beforeEach(() => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  host = document.createElement('div');
  document.body.append(host);
});

afterEach(() => {
  if (root) act(() => { root!.unmount(); });
  root = null;
  host.remove();
  document.body.innerHTML = '';
});

describe('FilesAclDialog', () => {
  it('shows the owner, inheritance and every rule, with inherited rules greyed', async () => {
    await render();
    const dialog = document.querySelector('[role="dialog"]')!;
    expect(dialog.textContent).toContain('BOSUN-VM\\bosun-user');
    expect(dialog.textContent).toContain('BUILTIN\\Users');
    expect(dialog.textContent).toContain('Inheritance enabled');
    expect(dialog.textContent).toContain('inherited from parent');
    // An inherited rule cannot be removed from this item; its Remove button is disabled.
    const inherited = Array.from(dialog.querySelectorAll('li')).find(li => li.textContent?.includes('BUILTIN\\Users'))!;
    expect(button('Remove', inherited)!.disabled).toBe(true);
  });

  it('reviews an add with preview and applies it with the etag the review started from', async () => {
    const applied: unknown[] = [];
    const runAction = vi.fn(async (_action: unknown, params: Record<string, unknown>) => {
      if (params.preview) return { ...WINDOWS_ACL, preview: true, items: 1, aces: [...WINDOWS_ACL.aces, NEW_ACE] };
      return { ...WINDOWS_ACL, etag: ETAG_AFTER, changed: true, aces: [...WINDOWS_ACL.aces, NEW_ACE], message: 'Added allow Read for BOSUN-VM\\auditor' };
    });
    await render({ runAction, onApplied: (acl: unknown) => applied.push(acl) });
    await click(button('Add rule')!);
    await setInput(document.querySelector('[aria-label="Principal"]') as HTMLInputElement, 'BOSUN-VM\\auditor');
    await click(button('Review')!);
    expect(runAction).toHaveBeenCalledTimes(1);
    expect(runAction.mock.calls[0][1]).toMatchObject({
      preview: true, expected: WINDOWS_ACL.etag, principal: 'BOSUN-VM\\auditor', type: 'allow', rights: 'Read',
      applies_to: 'ThisFolderOnly', recursive: false,
    });
    expect(document.body.textContent).toContain('Review: Add allow Read for BOSUN-VM\\auditor');
    expect(document.body.textContent).toContain('After');
    await click(button('Apply')!);
    expect(runAction).toHaveBeenCalledTimes(2);
    expect(runAction.mock.calls[1][1]).toMatchObject({ preview: false, expected: WINDOWS_ACL.etag });
    expect(applied).toHaveLength(1);
    expect((applied[0] as { etag: string }).etag).toBe(ETAG_AFTER);
    expect(document.body.textContent).toContain('Added allow Read for BOSUN-VM\\auditor');
  });

  it('shows the reload message and a Reload button when the etag is stale', async () => {
    const runAction = vi.fn(async () => { throw new Error('permissions changed since you opened them; reload the permissions and try again'); });
    await render({ runAction });
    await click(button('Add rule')!);
    await setInput(document.querySelector('[aria-label="Principal"]') as HTMLInputElement, 'BOSUN-VM\\auditor');
    await click(button('Review')!);
    const alert = document.querySelector('[role="alert"]')!;
    expect(alert.textContent).toContain('permissions changed since you opened them; reload');
    expect(button('Reload', alert)).toBeTruthy();
    // The review step is gone, so the stale change cannot be applied.
    expect(button('Apply')).toBeUndefined();
  });

  it('shows the service-account hint beside a permission-denied error, but not for a policy refusal', async () => {
    const denied = vi.fn(async () => { throw new Error('permission denied while changing the permissions'); });
    await render({ runAction: denied, serviceHint: (message: string) => serviceAccountHint('shell', true, message) });
    await click(button('Add rule')!);
    await setInput(document.querySelector('[aria-label="Principal"]') as HTMLInputElement, 'BOSUN-VM\auditor');
    await click(button('Review')!);
    const alert = document.querySelector('[role="alert"]')!;
    expect(alert.textContent).toContain('permission denied while changing the permissions');
    expect(alert.textContent).toContain(SERVICE_ACCOUNT_HINT);

    const policy = vi.fn(async () => { throw new Error('refusing to change the allowed folder itself'); });
    await render({ runAction: policy, serviceHint: (message: string) => serviceAccountHint('shell', true, message) });
    await click(button('Add rule')!);
    await setInput(document.querySelector('[aria-label="Principal"]') as HTMLInputElement, 'BOSUN-VM\auditor');
    await click(button('Review')!);
    expect(document.querySelector('[role="alert"]')!.textContent).not.toContain(SERVICE_ACCOUNT_HINT);
  });

  it('shows the hint when the owner change is refused for rights', async () => {
    const runAction = vi.fn(async () => { throw new Error('changing the owner needs the service account: permission denied'); });
    await render({ runAction, serviceHint: (message: string) => serviceAccountHint('shell', true, message) });
    await click(button('Change owner…')!);
    await setInput(document.querySelector('[aria-label="Owner"]') as HTMLInputElement, 'BOSUN-VM\auditor');
    await click(button('Review')!);
    const alert = document.querySelector('[role="alert"]')!;
    expect(alert.textContent).toContain('changing the owner needs the service account');
    expect(alert.textContent).toContain(SERVICE_ACCOUNT_HINT);
  });

  it('asks for the copy-or-remove choice when inheritance is turned off', async () => {
    await render();
    await click(button('Inheritance…')!);
    const toggle = document.querySelector('[aria-label="Inheritance enabled"]') as HTMLInputElement;
    await act(async () => { toggle.click(); await Promise.resolve(); });
    await flush();
    expect(document.querySelector('[aria-label="Inherited rules"]')).toBeTruthy();
    expect(document.body.textContent).toContain('copy them into explicit rules');
  });
});
