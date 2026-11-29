import { describe, it, expect } from 'vitest';
import fs from 'fs';
import path from 'path';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { validateManifest } from '@/lib/widgets/package-manifest';
import { EditorBlock } from '@/components/widgets/declarative/EditorBlock';
import { previewCommand } from '@/lib/widgets/runtime/preview';
import { editorInitial, serializeEditor } from '@/lib/widgets/runtime/layout';
import { elevatedSet } from '@/lib/widgets/runtime/editor-tabs';
import type { LayoutUi } from '@/components/widgets/declarative/LayoutView';
import type { Block } from '@/lib/widgets/runtime/spec-v2';

const raw = JSON.parse(fs.readFileSync(path.join(process.cwd(), 'widgets', 'docker', 'manifest.json'), 'utf8'));
const parsed = validateManifest(raw);
if (!parsed.ok) throw new Error(parsed.error);
const spec = parsed.value.widgets[0].spec!;
const editor = (screen: string) => spec.screens![screen].blocks.find(b => b.type === 'editor') as Extract<Block, { type: 'editor' }>;

const ui = (): LayoutUi => {
  const actions = new Map(spec.actions.map(a => [a.id, { id: a.id, label: a.label, permission: a.permission, kind: 'script' as const, params: {}, result: 'none' as const, after: 'none' as const }]));
  return { actions, allowed: () => true, busy: null, onAction: () => {}, renderView: () => null, onCancelJob: () => {} };
};

const render = (screen: string, ctx: Record<string, unknown> = {}, allowed: LayoutUi['allowed'] = () => true) =>
  renderToStaticMarkup(createElement(EditorBlock as never, { block: editor(screen), ctx: { datasets: { images: [{ ref: 'nginx:latest' }], networks: [{ name: 'bridge' }], volumes: [{ name: 'data' }] }, ...ctx }, ui: { ...ui(), allowed }, dialog: true }));

describe('the Docker create dialog renders its tabs', () => {
  it('shows the sections, the badges, the example placeholders and one submit', () => {
    const html = render('create');
    for (const label of ['Basics', 'Storage', 'Environment', 'Resources', 'Advanced', 'Elevated', 'Command']) expect(html).toContain(label);
    expect(html).toContain('e.g. nginx:latest');
    expect(html).toContain('Create and start');
    expect(html).not.toContain('Create with elevated options');
    expect(html).toContain('role="tablist"');
  });

  it('adds the danger submit to the plain one when an elevated option is set', () => {
    const html = render('create', { restore: { savedFrom: 'x', values: { name: 'web', image: 'nginx:latest', privileged: true } } });
    expect(html).toContain('Create with elevated options');
    expect(html).toContain('Create and start');
    expect(html).toContain('Elevated options are set');
  });

  it('still offers the plain submit to a person who may not run the danger action', () => {
    const html = render('create', { restore: { savedFrom: 'x', values: { name: 'web', image: 'nginx:latest', privileged: true } } }, a => a.id !== 'create_privileged');
    expect(html).toContain('Create and start');
    expect(html).not.toContain('Create with elevated options');
  });

  it('keeps the plain submit in the manifest, so a person may always submit', () => {
    const plain = editor('create').submits.find(s => s.action === 'create')!;
    const danger = editor('create').submits.find(s => s.action === 'create_privileged')!;
    expect(plain.onlyWhenElevated).toBeUndefined();
    expect(danger.onlyWhenElevated).toBe(true);
    expect(editor('edit').submits.find(s => s.action === 'recreate')!.onlyWhenElevated).toBeUndefined();
    expect(editor('edit').submits.find(s => s.action === 'recreate_privileged')!.onlyWhenElevated).toBe(true);
  });

  it('guesses elevation the way the scripts classify it', () => {
    const fields = editor('create').fields;
    const elevated = (values: Record<string, unknown>) => elevatedSet(fields, { name: 'web', image: 'nginx:latest', ...values } as never);
    expect(elevated({})).toBe(false);
    expect(elevated({ network: 'bridge' })).toBe(false);
    expect(elevated({ network: 'host' })).toBe(true);
    expect(elevated({ cap_add: ['NET_BIND_SERVICE'] })).toBe(false);
    expect(elevated({ cap_add: ['SYS_ADMIN'] })).toBe(true);
    expect(elevated({ security_opt: ['no-new-privileges:true'] })).toBe(false);
    expect(elevated({ security_opt: ['seccomp=unconfined'] })).toBe(true);
    expect(elevated({ volume: [{ type: 'bind', source: '/srv/www', target: '/www', mode: 'ro' }] })).toBe(false);
    expect(elevated({ volume: [{ type: 'bind', source: '/var/run/docker.sock', target: '/s.sock', mode: 'rw' }] })).toBe(true);
    expect(elevated({ privileged: true })).toBe(true);
  });

  it('starts the new container on the "Unless stopped" restart policy', () => {
    const create = editor('create');
    const values = editorInitial(create.fields, { datasets: { images: [{ ref: 'nginx:latest' }], networks: [{ name: 'bridge' }], volumes: [] } } as never);
    expect(values.restart).toBe('unless-stopped');
    expect(serializeEditor(create.fields, values).split('\n')).toContain('restart=unless-stopped');
  });

  it('turns the filled create form into a docker run command for the Review tab', () => {
    const create = editor('create');
    const command = previewCommand(create.review!.preview!, create.fields, {
      name: 'web', image: 'nginx:latest', restart: 'unless-stopped', network: 'bridge', tty: true,
      port: [{ host_ip: '', host_port: '8080', container_port: '80', protocol: 'tcp' }],
      volume: [{ type: 'volume', source: 'data', target: '/data', mode: 'rw' }, { type: 'bind', source: '/srv/www', target: '/usr/share/nginx/html', mode: 'ro' }],
      env: ['PORT=8080', 'PASSWORD=hunter2'],
    } as never);
    expect(command).toContain('docker run -d');
    expect(command).toContain('--name=web');
    expect(command).toContain('--restart=unless-stopped');
    expect(command).toContain('--publish=8080:80/tcp');
    expect(command).toContain('--volume=data:/data');
    expect(command).toContain('--volume=/srv/www:/usr/share/nginx/html:ro');
    expect(command).toContain('--env=PORT=8080');
    expect(command).toContain('nginx:latest');
    expect(command).not.toContain('hunter2');
    expect(command).not.toContain('volume:data');
  });

  it('renders the stack tabs with the template picker', () => {
    const html = render('stack_new');
    for (const label of ['Compose file', 'Git repository', 'Environment', 'Options', 'Review', 'Web + database']) expect(html).toContain(label);
  });
});
