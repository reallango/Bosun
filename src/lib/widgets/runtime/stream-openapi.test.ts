import { describe, it, expect } from 'vitest';
import fs from 'fs';
import path from 'path';
import { buildOpenApi } from './openapi';
import { validateWidgetSpec } from './spec';

const spec = (() => {
  const r = validateWidgetSpec({
    version: 2,
    data: { source: 'command', as: 'shell', parse: 'json', script: 'list', permission: 'files.view' },
    view: { type: 'layout', blocks: [{ type: 'text', text: 'hi' }] },
    scripts: {
      list: { as: 'shell', files: { linux: 'scripts/list.sh' }, params: {} },
      download: { as: 'shell', files: { linux: 'scripts/download.sh' }, params: { path: { type: 'string', maxLength: 4096, pattern: '^[^\\x00]*$' } } },
      upload: { as: 'shell', files: { linux: 'scripts/upload.sh', windows: 'scripts/upload.ps1' }, params: { path: { type: 'string', maxLength: 4096, pattern: '^[^\\x00]*$' } } },
    },
    actions: [
      { id: 'get', label: 'Download', permission: 'files.read', kind: 'download', params: { path: { type: 'string', maxLength: 4096, pattern: '^[^\\x00]*$' } }, stream: { script: 'download' } },
      { id: 'put', label: 'Upload', permission: 'files.write', kind: 'upload', params: { path: { type: 'string', maxLength: 4096, pattern: '^[^\\x00]*$' } }, stream: { script: 'upload' } },
    ],
  }, ['files.view', 'files.read', 'files.write']);
  if (!r.ok) throw new Error(r.error);
  return r.value;
})();

describe('stream actions in OpenAPI', () => {
  const doc = buildOpenApi([{
    type: 'files', packageId: 'files', displayName: 'File Manager', spec,
    permissionLabels: { 'files.read': 'Read files', 'files.write': 'Write files', 'files.view': 'See files' },
  }], 'https://b.example') as any;

  it('describes the download and upload routes with query parameters, and no POST action route', () => {
    const get = doc.paths['/api/servers/{serverId}/widget-streams/files/get'].get;
    const put = doc.paths['/api/servers/{serverId}/widget-streams/files/put'].put;
    expect(get['x-bosun-stream']).toBe('download');
    expect(put['x-bosun-stream']).toBe('upload');
    expect(get['x-bosun-api-only']).toBe(true);
    expect(get['x-bosun-permission']).toBe('files.read');
    expect(put.requestBody.content['application/octet-stream'].schema.format).toBe('binary');
    expect(put.responses['411'].description).toMatch(/Windows.*Content-Length/);
    const names = get.parameters.map((p: any) => p.name);
    expect(names).toContain('serverId');
    expect(names).toContain('path');
    const pathParam = get.parameters.find((p: any) => p.name === 'path');
    expect(pathParam.in).toBe('query');
    expect(pathParam.required).toBe(true);
    expect(doc.paths['/api/servers/{serverId}/widget-actions/files/get']).toBeUndefined();
    expect(doc.paths['/api/servers/{serverId}/widget-actions/files/put']).toBeUndefined();
  });

  it('documents that a stream action is API only and audits no content', () => {
    expect(doc.paths['/api/servers/{serverId}/widget-streams/files/get'].get.description).toMatch(/API only \(no MCP tool\)/);
    expect(doc.paths['/api/servers/{serverId}/widget-streams/files/get'].get.description).toMatch(/never the content/);
  });
});

describe('nginx stream location', () => {
  const conf = fs.readFileSync(path.join(process.cwd(), 'nginx/nginx.conf'), 'utf8');

  it('has a dedicated location for widget streams with no buffering and a large body', () => {
    expect(conf).toMatch(/location ~ \^\/api\/servers\/\[\^\/\]\+\/widget-streams\//);
    const block = conf.slice(conf.indexOf('location ~ ^/api/servers'), conf.indexOf('location @too_large_stream'));
    expect(block).toContain('client_max_body_size 2048m');
    expect(block).toContain('proxy_request_buffering off');
    expect(block).toContain('proxy_buffering off');
    expect(block).toContain('proxy_read_timeout 3600s');
    expect(block).toContain('proxy_send_timeout 3600s');
  });

  it('keeps the 16 MB cap for everything else', () => {
    expect(conf).toContain('client_max_body_size 16m;');
  });
});
