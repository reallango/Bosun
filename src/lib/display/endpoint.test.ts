import { describe, expect, it } from 'vitest';
import { displayBasePath, displayWsUrl, endpointForDisplay, parseDisplayEndpoint } from './endpoint';

describe('parseDisplayEndpoint', () => {
  it('reads the key=value lines a package prints', () => {
    const r = parseDisplayEndpoint([
      'protocol=vnc',
      'host=127.0.0.1',
      'port=5901',
      'password=secret',
      'name=web-01',
      'warning=Console listens on 0.0.0.0',
    ].join('\n'));
    expect(r).toEqual({
      ok: true,
      value: { protocol: 'vnc', host: '127.0.0.1', port: 5901, password: 'secret', name: 'web-01', warning: 'Console listens on 0.0.0.0' },
    });
  });

  it('defaults the host to loopback and keeps only optional fields that were given', () => {
    const r = parseDisplayEndpoint('protocol=VNC\nport=5900\n');
    expect(r).toEqual({ ok: true, value: { protocol: 'vnc', host: '127.0.0.1', port: 5900 } });
  });

  it('forces a non-local host back to loopback and explains it', () => {
    const r = parseDisplayEndpoint('protocol=vnc\nhost=10.0.0.5\nport=5900');
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    expect(r.value.host).toBe('127.0.0.1');
    expect(r.value.warning).toMatch(/10\.0\.0\.5/);
  });

  it('reads a snapshot provider without a host port', () => {
    const r = parseDisplayEndpoint([
      'protocol=snapshot',
      'provider=hyperv',
      'screenshot=console_screenshot',
      'input=console_input',
      'name=web-01',
    ].join('\n'));
    expect(r).toEqual({
      ok: true,
      value: {
        protocol: 'snapshot', provider: 'hyperv', screenshot: 'console_screenshot', input: 'console_input', name: 'web-01',
      },
    });
  });

  it('rejects a snapshot with an invalid script name', () => {
    expect(parseDisplayEndpoint('protocol=snapshot\nscreenshot=bad name\ninput=ok').ok).toBe(false);
  });

  it('lets an ERROR line win over the fields', () => {
    expect(parseDisplayEndpoint('protocol=vnc\nport=5900\nERROR: This VM has no graphical console.')).toEqual({
      ok: false, error: 'This VM has no graphical console.',
    });
  });

  it('rejects a missing protocol and an invalid port', () => {
    expect(parseDisplayEndpoint('port=5900').ok).toBe(false);
    expect(parseDisplayEndpoint('protocol=vnc').ok).toBe(false);
    expect(parseDisplayEndpoint('protocol=vnc\nport=0').ok).toBe(false);
    expect(parseDisplayEndpoint('protocol=vnc\nport=70000').ok).toBe(false);
    expect(parseDisplayEndpoint('protocol=vnc\nport=abc').ok).toBe(false);
  });
});

describe('endpointForDisplay', () => {
  const display = { script: 'console', screenshot: 'console_screenshot', input: 'console_input' };
  const meta = { widgetType: 'vm', actionId: 'console', targetParam: 'id' };

  it('lets the endpoint protocol choose when the action declares no type', () => {
    const vnc = parseDisplayEndpoint('protocol=vnc\nhost=127.0.0.1\nport=5900');
    expect(vnc.ok).toBe(true);
    if (!vnc.ok) return;
    expect(endpointForDisplay(vnc.value, display, meta)).toMatchObject({
      ok: true, value: { protocol: 'vnc', host: '127.0.0.1', port: 5900, ...meta },
    });

    const snapshot = parseDisplayEndpoint('protocol=snapshot\nprovider=hyperv');
    expect(snapshot.ok).toBe(true);
    if (!snapshot.ok) return;
    expect(endpointForDisplay(snapshot.value, display, meta)).toMatchObject({
      ok: true, value: { protocol: 'snapshot', screenshot: 'console_screenshot', input: 'console_input', ...meta },
    });
  });

  it('still enforces an explicitly declared type', () => {
    const vnc = parseDisplayEndpoint('protocol=vnc\nport=5900');
    const snapshot = parseDisplayEndpoint('protocol=snapshot');
    if (!vnc.ok || !snapshot.ok) throw new Error('fixtures did not parse');
    expect(endpointForDisplay(vnc.value, { ...display, type: 'snapshot' }, meta)).toMatchObject({ ok: false });
    expect(endpointForDisplay(snapshot.value, { ...display, type: 'vnc' }, meta)).toMatchObject({ ok: false });
  });
});

describe('displayBasePath', () => {
  it('uses NEXT_PUBLIC_BASE_PATH when set', () => {
    expect(displayBasePath({ protocol: 'https:', host: 'x', pathname: '/display/a' }, { NEXT_PUBLIC_BASE_PATH: '/bosun/' })).toBe('/bosun');
  });

  it('keeps the prefix the page was served under', () => {
    expect(displayBasePath({ protocol: 'https:', host: 'x', pathname: '/bosun/display/abc' })).toBe('/bosun');
    expect(displayBasePath({ protocol: 'https:', host: 'x', pathname: '/a/b/display/abc' })).toBe('/a/b');
  });

  it('is empty at the root', () => {
    expect(displayBasePath({ protocol: 'http:', host: 'x', pathname: '/display/abc' })).toBe('');
    expect(displayBasePath({ protocol: 'http:', host: 'x' })).toBe('');
  });
});

describe('displayWsUrl', () => {
  it('derives ws or wss from the page and keeps host and base path', () => {
    expect(displayWsUrl({ protocol: 'https:', host: 'bosun.example.com', pathname: '/bosun/display/abc' }, 'abc'))
      .toBe('wss://bosun.example.com/bosun/ws/display?sessionId=abc');
    expect(displayWsUrl({ protocol: 'http:', host: 'localhost:3000', pathname: '/display/abc' }, 'a b'))
      .toBe('ws://localhost:3000/ws/display?sessionId=a%20b');
  });
});
