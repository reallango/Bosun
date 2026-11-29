import { describe, it, expect } from 'vitest';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { GatesTable } from '@/components/widgets/declarative/GatesBlock';
import type { ContainerGate } from '@/components/widgets/declarative/ReachabilityGateDialog';

const gate = (name: string, over: Partial<ContainerGate> = {}): ContainerGate => ({
  id: `g-${name}`, server_id: 's1', server_name: 'dock-ubuntu', widget_type: 'docker_containers',
  resource: { kind: 'container', name }, url: `http://${name}:3042/api/health`, network: '', interval_s: 30, timeout_s: 5,
  fail_after: 3, recover_after: 2, accept: '200-399', enabled: true, consecutive_fail: 3, consecutive_ok: 0,
  last_checked_at: '2026-11-29T10:00:00.000Z', last_ok_at: null,
  last_result: { kind: 'fail', status: 502, error: null, ms: 12, container_state: 'running', resolved_via: 'bosun at 10.0.0.4', at: '2026-11-29T10:00:00.000Z' },
  held: true, held_at: '2026-11-29T10:00:00.000Z', paused_reason: null,
  created_by: { type: 'user', id: 'ana', name: 'ana' }, created_at: '2026-11-01T00:00:00.000Z', updated_at: '2026-11-01T00:00:00.000Z',
  can_manage: true, ...over,
});

const noop = () => {};
const html = renderToStaticMarkup(createElement(GatesTable as never, {
  gates: [gate('cloudflared'), gate('tunnel')],
  viewerId: 'me', busy: null, empty: 'nothing', onToggle: noop, onTakeOver: noop, onTakeOverAll: noop, onEdit: noop, onDelete: async () => {},
}));

describe('the gates block', () => {
  it('shows each gate and the person it runs as', () => {
    expect(html).toContain('cloudflared');
    expect(html).toContain('http://cloudflared:3042/api/health');
    expect(html).toContain('runs as ana');
    expect(html).toContain('Stopped by reachability check');
    expect(html).toContain('Edit the gate for cloudflared');
    expect(html).toContain('Edit');
  });

  it('offers Run as me and Run all as me for gates that run as someone else', () => {
    expect(html).toContain('Run as me');
    expect(html).toContain('Run all as me');
    expect(html).toContain('2 gates run as someone else');
  });
});
