import { describe, it, expect } from 'vitest';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { GatesTable } from '@/components/widgets/declarative/GatesBlock';
import type { ReachabilityGate } from '@/lib/reachability/dto';

const gate = (name: string, over: Partial<ReachabilityGate> = {}): ReachabilityGate => ({
  id: `g-${name}`, server_id: 's1', server_name: 'edge-host', widget_type: 'edge_widget',
  resource: { kind: 'service', name }, url: `http://${name}:3042/api/health`, options: { network: 'proxy' },
  interval_s: 30, timeout_s: 5, fail_after: 3, recover_after: 2, accept: '200-399', enabled: true,
  consecutive_fail: 3, consecutive_ok: 0, last_checked_at: '2026-11-29T10:00:00.000Z', last_ok_at: null,
  last_result: { kind: 'fail', status: 502, error: null, ms: 12, state: 'down', detail: '10.0.0.4 (proxy)', at: '2026-11-29T10:00:00.000Z' },
  held: true, held_at: '2026-11-29T10:00:00.000Z', paused_reason: null,
  created_by: { type: 'user', id: 'ana', name: 'ana' }, created_at: '2026-11-01T00:00:00.000Z', updated_at: '2026-11-01T00:00:00.000Z',
  can_manage: true, ...over,
});

const noop = () => {};
const html = renderToStaticMarkup(createElement(GatesTable as never, {
  gates: [gate('edge'), gate('proxy')], noun: 'service',
  viewerId: 'me', busy: null, empty: 'nothing', onToggle: noop, onTakeOver: noop, onTakeOverAll: noop, onEdit: noop, onDelete: async () => {},
}));

describe('the gates block', () => {
  it('shows each gate and the person it runs as', () => {
    expect(html).toContain('edge');
    expect(html).toContain('http://edge:3042/api/health');
    expect(html).toContain('runs as ana');
    expect(html).toContain('Stopped by reachability check');
    expect(html).toContain('Edit the gate for edge');
    expect(html).toContain('Edit');
    expect(html).toContain('service');
  });

  it('offers Run as me and Run all as me for gates that run as someone else', () => {
    expect(html).toContain('Run as me');
    expect(html).toContain('Run all as me');
    expect(html).toContain('2 gates run as someone else');
  });
});
