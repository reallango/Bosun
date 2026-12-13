import { describe, it, expect } from 'vitest';
import { spawnSync } from 'child_process';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { DEFAULT_STREAM_MAX_BYTES, MAX_STREAM_BYTES, validateWidgetSpec } from './spec';
import { buildStreamInvocation } from './script-run';
import { contentDisposition, nameHint, parseStreamError, parseStreamHeader, streamContentType, streamCsp, streamErrorStatus } from './stream';

const perms = ['files.view', 'files.read', 'files.write'];

function spec(stream: Record<string, unknown>, extra: Record<string, unknown> = {}) {
  return validateWidgetSpec({
    version: 2,
    data: { source: 'command', as: 'shell', parse: 'json', script: 'list', permission: 'files.view' },
    view: { type: 'layout', blocks: [{ type: 'text', text: 'hi' }] },
    scripts: {
      download: { as: 'shell', files: { linux: 'scripts/download.sh' }, params: { path: { type: 'string', maxLength: 4096, pattern: '^[^\\x00]*$' } } },
      upload: { as: 'shell', files: { linux: 'scripts/upload.sh' }, params: { path: { type: 'string', maxLength: 4096, pattern: '^[^\\x00]*$' } } },
      list: { as: 'shell', files: { linux: 'scripts/list.sh' }, params: {} },
    },
    actions: [{
      id: 'get', label: 'Download', permission: 'files.read', kind: 'download',
      params: { path: { type: 'string', maxLength: 4096, pattern: '^[^\\x00]*$' } }, stream, ...extra,
    }],
  }, perms);
}

describe('stream action validation', () => {
  it('accepts a download action with a POSIX script and fills the defaults', () => {
    const r = spec({ script: 'download' });
    expect(r.ok, r.ok ? '' : r.error).toBe(true);
    if (!r.ok) return;
    const a = r.value.actions[0];
    expect(a.kind).toBe('download');
    expect(a.as).toBe('shell');
    expect(a.stream).toEqual({ script: 'download', maxBytes: DEFAULT_STREAM_MAX_BYTES, timeoutSec: 300 });
    expect(a.result).toBe('none');
    expect(a.after).toBe('none');
  });

  it('accepts an upload action and a content type', () => {
    const r = validateWidgetSpec({
      version: 2,
      data: { source: 'command', as: 'shell', parse: 'json', script: 'list', permission: 'files.view' },
      view: { type: 'layout', blocks: [{ type: 'text', text: 'hi' }] },
      scripts: {
        upload: { as: 'shell', files: { linux: 'scripts/upload.sh' }, params: { path: { type: 'string', maxLength: 4096, pattern: '^[^\\x00]*$' } } },
        list: { as: 'shell', files: { linux: 'scripts/list.sh' }, params: {} },
      },
      actions: [{ id: 'put', label: 'Upload', permission: 'files.write', kind: 'upload', params: { path: { type: 'string', maxLength: 4096, pattern: '^[^\\x00]*$' } }, stream: { script: 'upload', maxBytes: 1024, timeoutSec: 60, type: 'image/png' } }],
    }, perms);
    expect(r.ok, r.ok ? '' : r.error).toBe(true);
    if (!r.ok) return;
    expect(r.value.actions[0].stream).toEqual({ script: 'upload', maxBytes: 1024, timeoutSec: 60, type: 'image/png' });
  });

  it('refuses a stream action whose script has a PowerShell file', () => {
    const r = validateWidgetSpec({
      version: 2,
      data: { source: 'command', as: 'shell', parse: 'json', script: 'list', permission: 'files.view' },
      view: { type: 'layout', blocks: [{ type: 'text', text: 'hi' }] },
      scripts: {
        download: { as: 'shell', files: { linux: 'scripts/download.sh', windows: 'scripts/download.ps1' }, params: { path: { type: 'string', maxLength: 4096, pattern: '^[^\\x00]*$' } } },
        list: { as: 'shell', files: { linux: 'scripts/list.sh' }, params: {} },
      },
      actions: [{ id: 'get', label: 'Download', permission: 'files.read', kind: 'download', params: { path: { type: 'string', maxLength: 4096, pattern: '^[^\\x00]*$' } }, stream: { script: 'download' } }],
    }, perms);
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.error).toMatch(/POSIX only/);
  });

  it('refuses a multi-line text parameter, which would need stdin', () => {
    const r = validateWidgetSpec({
      version: 2,
      data: { source: 'command', as: 'shell', parse: 'json', script: 'list', permission: 'files.view' },
      view: { type: 'layout', blocks: [{ type: 'text', text: 'hi' }] },
      scripts: {
        download: { as: 'shell', files: { linux: 'scripts/download.sh' }, params: { path: { type: 'string', maxLength: 4096, pattern: '^[^\\x00]*$' } } },
        list: { as: 'shell', files: { linux: 'scripts/list.sh' }, params: {} },
      },
      actions: [{ id: 'get', label: 'Download', permission: 'files.read', kind: 'download', params: { path: { type: 'string', maxLength: 4096, pattern: '^[^\\x00]*$' }, note: { type: 'text', maxLength: 100, maxLines: 2 } }, stream: { script: 'download' } }],
    }, perms);
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.error).toMatch(/multi-line text/);
  });

  it('refuses a script parameter the action does not declare', () => {
    const r = validateWidgetSpec({
      version: 2,
      data: { source: 'command', as: 'shell', parse: 'json', script: 'list', permission: 'files.view' },
      view: { type: 'layout', blocks: [{ type: 'text', text: 'hi' }] },
      scripts: {
        download: { as: 'shell', files: { linux: 'scripts/download.sh' }, params: { path: { type: 'string', maxLength: 4096, pattern: '^[^\\x00]*$' }, name: { type: 'string', maxLength: 100, pattern: '^[^\x00]*$' } } },
        list: { as: 'shell', files: { linux: 'scripts/list.sh' }, params: {} },
      },
      actions: [{ id: 'get', label: 'Download', permission: 'files.read', kind: 'download', params: { path: { type: 'string', maxLength: 4096, pattern: '^[^\\x00]*$' } }, stream: { script: 'download' } }],
    }, perms);
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.error).toMatch(/needs the parameter "name"/);
  });

  it('refuses a job, a stored result, or a command on a stream action', () => {
    for (const extra of [{ job: true }, { stores: 'data' }, { command: 'cat /etc/passwd' }]) {
      const r = spec({ script: 'download' }, extra);
      expect(r.ok, JSON.stringify(extra)).toBe(false);
    }
  });

  it('accepts a declared upload conflict exit code and refuses an out-of-range one', () => {
    const ok = spec({ script: 'download', conflictExitCode: 17 });
    expect(ok.ok, ok.ok ? '' : ok.error).toBe(true);
    if (ok.ok) expect(ok.value.actions[0].stream).toMatchObject({ conflictExitCode: 17 });
    expect(spec({ script: 'download', conflictExitCode: 0 }).ok).toBe(false);
    expect(spec({ script: 'download', conflictExitCode: 126 }).ok).toBe(false);
  });

  it('accepts an inline preview with a CSP and refuses an unknown disposition', () => {
    const ok = spec({ script: 'download', disposition: 'inline', csp: "default-src 'none'; sandbox" });
    expect(ok.ok, ok.ok ? '' : ok.error).toBe(true);
    if (ok.ok) expect(ok.value.actions[0].stream).toMatchObject({ disposition: 'inline', csp: "default-src 'none'; sandbox" });
    expect(spec({ script: 'download', disposition: 'sideways' }).ok).toBe(false);
  });

  it('refuses maxBytes above the hard cap and an unknown script', () => {
    expect(spec({ script: 'download', maxBytes: MAX_STREAM_BYTES + 1 }).ok).toBe(false);
    expect(spec({ script: 'nope' }).ok).toBe(false);
  });
});

describe('the download header and filename', () => {
  it('parses a header line and ignores anything that is not one', () => {
    expect(parseStreamHeader('{"name":"a.txt","type":"text/plain","size":12}')).toEqual({ name: 'a.txt', type: 'text/plain', size: 12 });
    expect(parseStreamHeader('hello')).toBeNull();
    expect(parseStreamHeader('{}')).toBeNull();
    expect(parseStreamHeader('{"type":"not a type"}')).toBeNull();
    expect(parseStreamHeader('{"name":"a\\u0000b"}')).toBeNull();
  });

  it('builds a Content-Disposition that cannot break the header, even for a hostile name', () => {
    const hostile = 'a"b\\c\r\nSet-Cookie: x=1 \u00e9\u4e2d.txt';
    const d = contentDisposition(hostile);
    expect(d).toMatch(/^attachment; filename="/);
    expect(contentDisposition('a.png', 'inline')).toMatch(/^inline; filename="a.png"/);
    expect(d).not.toMatch(/[\r\n]/);
    expect(d).toContain("filename*=UTF-8''");
    expect(d).toContain(encodeURIComponent('\u00e9\u4e2d.txt'));
  });

  it('uses the script header, then the action, then a generic binary type', () => {
    const action = { stream: { script: 'd', maxBytes: 1, timeoutSec: 30, type: 'application/pdf' } } as never;
    expect(streamContentType({ type: 'image/png' }, action)).toBe('image/png');
    expect(streamContentType(null, action)).toBe('application/pdf');
    expect(streamContentType({ type: 'bad' }, { stream: { script: 'd', maxBytes: 1, timeoutSec: 30 } } as never)).toBe('application/octet-stream');
  });

  it('drops a sandbox CSP for PDF only', () => {
    expect(streamCsp('application/pdf', "default-src 'none'; sandbox")).toBeUndefined();
    expect(streamCsp('APPLICATION/PDF; charset=binary', "default-src 'none'; sandbox")).toBeUndefined();
    expect(streamCsp('text/html', "default-src 'none'; sandbox")).toBe("default-src 'none'; sandbox");
    expect(streamCsp('text/html', undefined)).toBeUndefined();
  });

  it('keeps a PDF preview inline with no sandbox CSP while ordinary downloads stay attachments', () => {
    const csp = "default-src 'none'; sandbox";
    const action = { stream: { script: 'download', maxBytes: 1, timeoutSec: 30, disposition: 'inline', csp } } as never;
    const type = streamContentType({ type: 'application/pdf' }, action);
    expect(type).toBe('application/pdf');
    expect(contentDisposition('report.pdf', 'inline')).toMatch(/^inline; filename="report.pdf"/);
    expect(streamCsp(type, csp)).toBeUndefined();
    expect(contentDisposition('report.pdf')).toMatch(/^attachment; filename="report.pdf"/);
  });

  it('suggests a filename from name or the path', () => {
    expect(nameHint({ name: 'a.txt', path: '/tmp/x' })).toBe('a.txt');
    expect(nameHint({ path: '/tmp/x/' })).toBe('x');
    expect(nameHint({})).toBe('download');
  });
});

const hasSh = spawnSync('sh', ['-c', 'exit 0']).status === 0;

describe.skipIf(!hasSh)('the launcher keeps stdin free', () => {
  function run(script: string, params: Record<string, string>, input: string) {
    const home = fs.mkdtempSync(path.join(os.tmpdir(), 'bosun-stream-'));
    const jobId = '00000000-0000-4000-8000-000000000001';
    const inv = buildStreamInvocation('linux', script, params, { jobId });
    const r = spawnSync('sh', ['-c', inv.command], { input, env: { ...process.env, HOME: home }, encoding: 'utf8' });
    const leftovers = fs.readdirSync(home);
    return { ...r, home, leftovers };
  }

  it('writes the upload body to the script, not to the script text', () => {
    const home = fs.mkdtempSync(path.join(os.tmpdir(), 'bosun-stream-out-'));
    const dest = path.join(home, 'out.bin');
    const r = run('#!/bin/sh\ncat > "$BOSUN_PARAM_dest"\nprintf \'{"ok":true}\'\\n', { dest }, 'BODY-BYTE');
    expect(r.status).toBe(0);
    expect(fs.readFileSync(dest, 'utf8')).toBe('BODY-BYTE');
    expect(r.stdout).toContain('{"ok":true}');
    expect(r.leftovers).toEqual([]);
    fs.rmSync(home, { recursive: true, force: true });
  });

  it('passes hostile parameter values as data, never as code', () => {
    const marker = path.join(os.tmpdir(), `bosun-pwn-${process.pid}`);
    fs.rmSync(marker, { force: true });
    const value = `$(touch ${marker});\`touch ${marker}\`;-rf`;
    const r = run('#!/bin/sh\nprintf \'%s\' "$BOSUN_PARAM_name"\n', { name: value }, '');
    expect(r.status).toBe(0);
    expect(r.stdout).toBe(value);
    expect(fs.existsSync(marker)).toBe(false);
    fs.rmSync(marker, { force: true });
  });

  it('removes its pid file even when the script fails', () => {
    const r = run('#!/bin/sh\nexit 7\n', {}, '');
    expect(r.status).toBe(7);
    expect(r.leftovers).toEqual([]);
  });
});

describe('stream error lines', () => {
  it('recognizes a JSON error line but not a header or arbitrary text', () => {
    expect(parseStreamError('{"error":"/tmp/x does not exist"}')).toBe('/tmp/x does not exist');
    expect(parseStreamError('{"error":"nope","name":"x"}')).toBeNull();
    expect(parseStreamError('{"name":"x.txt"}')).toBeNull();
    expect(parseStreamError('plain body')).toBeNull();
    expect(parseStreamError('{"error":42}')).toBeNull();
  });

  it('maps missing and out-of-jail messages to the right HTTP answer', () => {
    expect(streamErrorStatus('/tmp/x does not exist')).toEqual({ status: 404, code: 'NOT_FOUND' });
    expect(streamErrorStatus('/tmp/x is outside the allowed folder')).toEqual({ status: 403, code: 'FORBIDDEN' });
    expect(streamErrorStatus('cannot write in that folder')).toEqual({ status: 403, code: 'FORBIDDEN' });
    expect(streamErrorStatus('cannot write the file')).toEqual({ status: 403, code: 'FORBIDDEN' });
    expect(streamErrorStatus('cannot set the file mode')).toEqual({ status: 403, code: 'FORBIDDEN' });
    expect(streamErrorStatus('cannot read the file')).toEqual({ status: 400, code: 'STREAM_FAILED' });
  });
});
