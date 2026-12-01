import { describe, expect, it } from 'vitest';
import { scrub, scrubLines } from './scrub';

describe('scrub', () => {
  it('removes URLs, including a port, query string and fragment', () => {
    expect(scrub('fetch https://bosun.example.com:8443/api?x=1#top failed')).toBe('fetch <url> failed');
    expect(scrub('see http://10.0.0.5/status')).toBe('see <url>');
    expect(scrub('ws://host.internal/ws')).toBe('<url>');
  });

  it('removes emails', () => {
    expect(scrub('contact admin@example.com for help')).toBe('contact <email> for help');
    expect(scrub('a.b+tag@sub.example.co.uk')).toBe('<email>');
  });

  it('removes IPv4 addresses and keeps version-like numbers', () => {
    expect(scrub('connect to 10.1.2.3 now')).toBe('connect to <ip> now');
    expect(scrub('192.168.0.1:3042')).toBe('<ip>:3042');
    expect(scrub('version 1.2.3.4.5 stays')).toBe('version 1.2.3.4.5 stays');
    expect(scrub('999.1.2.3 is not an address')).toBe('999.1.2.3 is not an address');
  });

  it('removes IPv6 addresses and keeps timestamps', () => {
    expect(scrub('at fe80::1ff:fe23:4567:890a now')).toBe('at <ip> now');
    expect(scrub('2001:0db8:85a3:0000:0000:8a2e:0370:7334')).toBe('<ip>');
    expect(scrub('listening on [::1]:3042')).toBe('listening on [<ip>]:3042');
    expect(scrub('at 12:34:56 the job ran')).toBe('at 12:34:56 the job ran');
  });

  it('removes UUIDs and replaces them with a stable placeholder', () => {
    expect(scrub('server 0bb6de5d-ef2e-4225-b171-f6bb54cd49f7 failed'))
      .toBe('server <id> failed');
  });

  it('removes key=value secrets in the forms a log line uses', () => {
    expect(scrub('password=hunter2')).toBe('password=<redacted>');
    expect(scrub('token: abc.def-123')).toBe('token: <redacted>');
    expect(scrub('api_key="s3cr3t"')).toBe('api_key=<redacted>');
    expect(scrub('Authorization: Bearer abc.def.ghi')).toBe('Authorization: Bearer <redacted>');
    expect(scrub('secret = topsecret, then')).toBe('secret = <redacted>, then');
    expect(scrub('answer used ptr_kT3n+Zq0v8Yb/9XwL2mHcR5uJp1sGdE7aN4oQiBf6Vk=')).toBe('answer used <redacted>');
  });

  it('removes hostnames and FQDNs but keeps file names from a stack trace', () => {
    expect(scrub('could not reach nas.example.lan')).toBe('could not reach <host>');
    expect(scrub('host bosun-1.internal.example.com refused')).toBe('host <host> refused');
    expect(scrub('at LayoutView.tsx:55:3')).toBe('at LayoutView.tsx:55:3');
    expect(scrub('GET /_next/static/chunks/main-app.js')).toBe('GET /_next/static/chunks/main-app.js');
    expect(scrub('package.json is missing')).toBe('package.json is missing');
  });

  it('replaces known names, longest first, case-insensitively', () => {
    expect(scrub('server secret-host is down', { names: ['secret-host'] })).toBe('server <name> is down');
    expect(scrub('SECRET-HOST again', { names: ['secret-host'] })).toBe('<name> again');
    expect(scrub('docker-prod-1 and docker', { names: ['docker', 'docker-prod-1'] })).toBe('<name> and <name>');
    expect(scrub('webhook is not a name match', { names: ['web'] })).toBe('webhook is not a name match');
  });

  it('does not replace a name that is only a substring of another word', () => {
    expect(scrub('nastynas1', { names: ['nas'] })).toBe('nastynas1');
  });

  it('ignores empty and short names, and collapses duplicates', () => {
    expect(scrub('x a bb', { names: ['', 'x', 'bb', 'BB'] })).toBe('x a <name>');
  });

  it('leaves ordinary text alone', () => {
    const text = 'Bosun version 0.2.0 on linux/x64, widget API level 19';
    expect(scrub(text)).toBe(text);
  });

  it('is safe for empty input', () => {
    expect(scrub('')).toBe('');
    expect(scrub(undefined as unknown as string)).toBe('');
  });
});

describe('scrubLines', () => {
  it('scrubs every line and keeps the line structure', () => {
    expect(scrubLines(['error at 10.1.2.3', '', 'from secret-host'], { names: ['secret-host'] }))
      .toEqual(['error at <ip>', '', 'from <name>']);
  });
});
