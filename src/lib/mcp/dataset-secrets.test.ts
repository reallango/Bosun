import { describe, expect, it, vi } from 'vitest';
import { NextResponse } from 'next/server';
import type { WidgetSpec } from '@/lib/widgets/runtime/spec';
import { callWidgetDataset } from './actions';
import type { CatalogTool } from './types';
import { sampleSource } from '../../../test/mcp-fixtures';

const ctx = { auth: { userId: 'u1', username: 'uma', role: 'user' }, ip: '127.0.0.1' };

function deps(overrides: Partial<Record<string, unknown>> = {}): any {
  return {
    loadWidgetSpec: vi.fn(async () => ({
      type: 'sample_widget',
      packageId: 'sample',
      spec: sampleSource.spec,
      network: [],
      credentials: [],
    })),
    serverVisible: vi.fn(async () => true),
    requirePermission: vi.fn(async () => null),
    viewFilter: vi.fn(async () => 'all'),
    loadDataset: vi.fn(async () => ({ data: { Env: ['API_TOKEN=abc'] }, collectedAt: 'now' })),
    filterRows: vi.fn(data => data),
    sealForViewer: vi.fn((data) => ({ sealed: data })),
    auditReveal: vi.fn(async () => undefined),
    resolveTarget: vi.fn(async () => ({ kind: 'container', name: 'web' })),
    ...overrides,
  };
}

describe('MCP dataset secrets', () => {
  it('inspect with server_id and name: sealForViewer called once with (data, { serverId: "s1", target: "web" }); auditReveal not called; loadDataset args do not contain reveal_secrets', async () => {
    const spec = JSON.parse(JSON.stringify(sampleSource.spec)) as WidgetSpec;
    spec.datasets = {
      inspect: { script: 'inspect', cacheSec: 0, permission: 'docker.manage', target: { kind: 'container', param: 'name' } },
      stacks: { script: 'stacks', cacheSec: 0, permission: 'docker.view' },
      convert: { script: 'convert', cacheSec: 0, permission: 'docker.manage' },
    };
    spec.scripts = {
      inspect: { as: 'service', timeoutSec: 10, params: { name: { type: 'string', maxLength: 64 } } } as WidgetSpec['scripts'] extends Record<string, infer S> | undefined ? S : never,
      stacks: { as: 'service', timeoutSec: 10, params: { name: { type: 'string', maxLength: 64 } } } as WidgetSpec['scripts'] extends Record<string, infer S> | undefined ? S : never,
      convert: { as: 'service', timeoutSec: 10, params: { name: { type: 'string', maxLength: 64 } } } as WidgetSpec['scripts'] extends Record<string, infer S> | undefined ? S : never,
    };
    
    const d = deps({ loadWidgetSpec: vi.fn(async () => ({ type: 'sample_widget', packageId: 'sample', spec, network: [], credentials: [] })) });
    const tool = <CatalogTool>{ kind: 'dataset', name: 'sample_widget__x', description: '', inputSchema: { type: 'object', properties: {} },
      widgetType: 'sample_widget',
      datasetId: 'inspect',
      widgetDisplayName: 'Sample Widget'
    };

    const result = await callWidgetDataset(ctx, tool, { server_id: 's1', name: 'web' }, d);
    
    expect(d.loadDataset).toHaveBeenCalledOnce();
    expect(d.loadDataset).toHaveBeenCalledWith('s1', expect.anything(), 'inspect', { name: 'web' });
    expect(d.sealForViewer).toHaveBeenCalledOnce();
    expect(d.sealForViewer).toHaveBeenCalledWith({ Env: ['API_TOKEN=abc'] }, { serverId: 's1', target: 'web' });
    expect(d.auditReveal).not.toHaveBeenCalled();
  });

  it('inspect with reveal_secrets: true: auditReveal called once with (userId, s1, widget type, inspect, web, ip); sealForViewer not called; loadDataset args do not contain reveal_secrets', async () => {
    const spec = JSON.parse(JSON.stringify(sampleSource.spec)) as WidgetSpec;
    spec.datasets = {
      inspect: { script: 'inspect', cacheSec: 0, permission: 'docker.manage', target: { kind: 'container', param: 'name' } },
      stacks: { script: 'stacks', cacheSec: 0, permission: 'docker.view' },
      convert: { script: 'convert', cacheSec: 0, permission: 'docker.manage' },
    };
    spec.scripts = {
      inspect: { as: 'service', timeoutSec: 10, params: { name: { type: 'string', maxLength: 64 } } } as WidgetSpec['scripts'] extends Record<string, infer S> | undefined ? S : never,
      stacks: { as: 'service', timeoutSec: 10, params: { name: { type: 'string', maxLength: 64 } } } as WidgetSpec['scripts'] extends Record<string, infer S> | undefined ? S : never,
      convert: { as: 'service', timeoutSec: 10, params: { name: { type: 'string', maxLength: 64 } } } as WidgetSpec['scripts'] extends Record<string, infer S> | undefined ? S : never,
    };
    
    const d = deps({ loadWidgetSpec: vi.fn(async () => ({ type: 'sample_widget', packageId: 'sample', spec, network: [], credentials: [] })) });
    const tool = <CatalogTool>{ kind: 'dataset', name: 'sample_widget__x', description: '', inputSchema: { type: 'object', properties: {} },
      widgetType: 'sample_widget',
      datasetId: 'inspect',
      widgetDisplayName: 'Sample Widget'
    };

    const result = await callWidgetDataset(ctx, tool, { server_id: 's1', name: 'web', reveal_secrets: true }, d);
    
    expect(d.loadDataset).toHaveBeenCalledOnce();
    expect(d.loadDataset).toHaveBeenCalledWith('s1', expect.anything(), 'inspect', { name: 'web' });
    expect(d.auditReveal).toHaveBeenCalledOnce();
    expect(d.auditReveal).toHaveBeenCalledWith('u1', 's1', 'sample_widget', 'inspect', 'web', '127.0.0.1');
    expect(d.sealForViewer).not.toHaveBeenCalled();
  });

  it('stacks with reveal_secrets: true: result is an error (isError true) and loadDataset is not called', async () => {
    const spec = JSON.parse(JSON.stringify(sampleSource.spec)) as WidgetSpec;
    spec.datasets = {
      inspect: { script: 'inspect', cacheSec: 0, permission: 'docker.manage', target: { kind: 'container', param: 'name' } },
      stacks: { script: 'stacks', cacheSec: 0, permission: 'docker.view' },
      convert: { script: 'convert', cacheSec: 0, permission: 'docker.manage' },
    };
    spec.scripts = {
      inspect: { as: 'service', timeoutSec: 10, params: { name: { type: 'string', maxLength: 64 } } } as WidgetSpec['scripts'] extends Record<string, infer S> | undefined ? S : never,
      stacks: { as: 'service', timeoutSec: 10, params: { name: { type: 'string', maxLength: 64 } } } as WidgetSpec['scripts'] extends Record<string, infer S> | undefined ? S : never,
      convert: { as: 'service', timeoutSec: 10, params: { name: { type: 'string', maxLength: 64 } } } as WidgetSpec['scripts'] extends Record<string, infer S> | undefined ? S : never,
    };
    
    const d = deps({ loadWidgetSpec: vi.fn(async () => ({ type: 'sample_widget', packageId: 'sample', spec, network: [], credentials: [] })) });
    const tool = <CatalogTool>{ kind: 'dataset', name: 'sample_widget__x', description: '', inputSchema: { type: 'object', properties: {} },
      widgetType: 'sample_widget',
      datasetId: 'stacks',
      widgetDisplayName: 'Sample Widget'
    };

    const result = await callWidgetDataset(ctx, tool, { server_id: 's1', reveal_secrets: true }, d);
    
    expect(d.loadDataset).not.toHaveBeenCalled();
    expect(result.isError).toBe(true);
  });

  it('stacks without reveal: sealForViewer called with target ""', async () => {
    const spec = JSON.parse(JSON.stringify(sampleSource.spec)) as WidgetSpec;
    spec.datasets = {
      inspect: { script: 'inspect', cacheSec: 0, permission: 'docker.manage', target: { kind: 'container', param: 'name' } },
      stacks: { script: 'stacks', cacheSec: 0, permission: 'docker.view' },
      convert: { script: 'convert', cacheSec: 0, permission: 'docker.manage' },
    };
    spec.scripts = {
      inspect: { as: 'service', timeoutSec: 10, params: { name: { type: 'string', maxLength: 64 } } } as WidgetSpec['scripts'] extends Record<string, infer S> | undefined ? S : never,
      stacks: { as: 'service', timeoutSec: 10, params: { name: { type: 'string', maxLength: 64 } } } as WidgetSpec['scripts'] extends Record<string, infer S> | undefined ? S : never,
      convert: { as: 'service', timeoutSec: 10, params: { name: { type: 'string', maxLength: 64 } } } as WidgetSpec['scripts'] extends Record<string, infer S> | undefined ? S : never,
    };
    
    const d = deps({ loadWidgetSpec: vi.fn(async () => ({ type: 'sample_widget', packageId: 'sample', spec, network: [], credentials: [] })) });
    const tool = <CatalogTool>{ kind: 'dataset', name: 'sample_widget__x', description: '', inputSchema: { type: 'object', properties: {} },
      widgetType: 'sample_widget',
      datasetId: 'stacks',
      widgetDisplayName: 'Sample Widget'
    };

    const result = await callWidgetDataset(ctx, tool, { server_id: 's1' }, d);
    
    expect(d.loadDataset).toHaveBeenCalledOnce();
    expect(d.sealForViewer).toHaveBeenCalledOnce();
    expect(d.sealForViewer).toHaveBeenCalledWith({ Env: ['API_TOKEN=abc'] }, { serverId: 's1', target: '' });
  });

  it('convert (viewFilter returns "all"): sealForViewer not called', async () => {
    const spec = JSON.parse(JSON.stringify(sampleSource.spec)) as WidgetSpec;
    spec.datasets = {
      inspect: { script: 'inspect', cacheSec: 0, permission: 'docker.manage', target: { kind: 'container', param: 'name' } },
      stacks: { script: 'stacks', cacheSec: 0, permission: 'docker.view' },
      convert: { script: 'convert', cacheSec: 0, permission: 'docker.manage' },
    };
    spec.scripts = {
      inspect: { as: 'service', timeoutSec: 10, params: { name: { type: 'string', maxLength: 64 } } } as WidgetSpec['scripts'] extends Record<string, infer S> | undefined ? S : never,
      stacks: { as: 'service', timeoutSec: 10, params: { name: { type: 'string', maxLength: 64 } } } as WidgetSpec['scripts'] extends Record<string, infer S> | undefined ? S : never,
      convert: { as: 'service', timeoutSec: 10, params: { name: { type: 'string', maxLength: 64 } } } as WidgetSpec['scripts'] extends Record<string, infer S> | undefined ? S : never,
    };
    
    const d = deps({ viewFilter: vi.fn(async () => 'all'), loadWidgetSpec: vi.fn(async () => ({ type: 'sample_widget', packageId: 'sample', spec, network: [], credentials: [] })) });
    const tool = <CatalogTool>{ kind: 'dataset', name: 'sample_widget__x', description: '', inputSchema: { type: 'object', properties: {} },
      widgetType: 'sample_widget',
      datasetId: 'convert',
      widgetDisplayName: 'Sample Widget'
    };

    const result = await callWidgetDataset(ctx, tool, { server_id: 's1' }, d);
    
    expect(d.loadDataset).toHaveBeenCalledOnce();
    expect(d.sealForViewer).not.toHaveBeenCalled();
  });
});
