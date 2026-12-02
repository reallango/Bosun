import { describe, expect, it } from 'vitest';
import { displayBasePath, displayWsUrl, parseDisplayEndpoint } from './endpoint';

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
