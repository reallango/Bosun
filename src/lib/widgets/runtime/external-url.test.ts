import { describe, it, expect } from 'vitest';
import { hostPortFor, MAX_EXTERNAL_URL_LENGTH, resolveWebUiUrl, safeExternalUrl } from './external-url';

describe('safeExternalUrl', () => {
  it('accepts http and https URLs with a host', () => {
    expect(safeExternalUrl('https://example.com/app')).toBe('https://example.com/app');
    expect(safeExternalUrl('http://192.168.1.10:8080/path?q=1#x')).toBe('http://192.168.1.10:8080/path?q=1#x');
    expect(safeExternalUrl('  https://example.com/icon.png  ')).toBe('https://example.com/icon.png');
  });

  it('refuses anything that is not http(s), or has no host', () => {
    for (const value of ['javascript:alert(1)', 'data:image/png;base64,AAAA', 'ftp://example.com/x', '//evil.example/x', '/relative', 'example.com', '', '   ', null, undefined, 42]) {
      expect(safeExternalUrl(value), String(value)).toBeNull();
    }
  });

  it('refuses userinfo, whitespace, control characters, quotes, backslashes and unresolved placeholders', () => {
    for (const value of [
      'https://user:pass@example.com/x',
      'https://user@example.com/x',
      'https://example.com/a b',
      'https://example.com/a\tb',
      'https://example.com/a\nb',
      'https://example.com/a\u0000b',
      'https://example.com/a"b',
      'https://example.com/a\\b',
      'http://[IP]:8080/',
      'http://example.com/[PORT:8080]/',
    ]) {
      expect(safeExternalUrl(value), value).toBeNull();
    }
  });

  it('refuses an over-long URL', () => {
    const base = 'https://example.com/';
    expect(safeExternalUrl(base + 'a'.repeat(MAX_EXTERNAL_URL_LENGTH - base.length))).not.toBeNull();
    expect(safeExternalUrl(base + 'a'.repeat(MAX_EXTERNAL_URL_LENGTH - base.length + 1))).toBeNull();
  });
});

describe('hostPortFor', () => {
  it('finds the host port of a published container port', () => {
    expect(hostPortFor('0.0.0.0:8080->80/tcp, :::8080->80/tcp', 80)).toBe(8080);
    expect(hostPortFor('127.0.0.1:5432->5432/tcp', 5432)).toBe(5432);
  });

  it('handles a published range', () => {
    expect(hostPortFor('0.0.0.0:9000-9002->8000-8002/tcp', 8000)).toBe(9000);
    expect(hostPortFor('0.0.0.0:9000-9002->8000-8002/tcp', 8001)).toBe(9001);
    expect(hostPortFor('0.0.0.0:9000-9002->8000-8002/tcp', 8002)).toBe(9002);
    expect(hostPortFor('0.0.0.0:9000-9002->8000-8002/tcp', 8003)).toBeNull();
  });

  it('returns null when the container port is not published', () => {
    expect(hostPortFor('80/tcp', 80)).toBeNull();
    expect(hostPortFor('', 80)).toBeNull();
    expect(hostPortFor(null, 80)).toBeNull();
  });

  it('prefers TCP over UDP for the same container port', () => {
    expect(hostPortFor('0.0.0.0:5353->53/udp, 0.0.0.0:8080->53/tcp', 53)).toBe(8080);
  });
});

describe('resolveWebUiUrl', () => {
  const ports = '0.0.0.0:8080->80/tcp, 0.0.0.0:9000-9002->8000-8002/tcp';

  it('resolves [IP] and [PORT:n] to the server address and the published host port', () => {
    expect(resolveWebUiUrl('http://[IP]:[PORT:80]/admin', { host: '192.168.1.10', ports })).toBe('http://192.168.1.10:8080/admin');
    expect(resolveWebUiUrl('https://[IP]:[PORT:8001]/', { host: 'nas.lan', ports })).toBe('https://nas.lan:9001/');
  });

  it('uses a literal URL as it is', () => {
    expect(resolveWebUiUrl('https://app.example.com/ui', { host: 'nas.lan', ports })).toBe('https://app.example.com/ui');
  });

  it('leaves the link out when a port is not published or the host is missing', () => {
    expect(resolveWebUiUrl('http://[IP]:[PORT:81]/', { host: '192.168.1.10', ports })).toBeNull();
    expect(resolveWebUiUrl('http://[IP]:[PORT:80]/', { host: '', ports })).toBeNull();
    expect(resolveWebUiUrl('http://[IP]:[PORT:80]/', { ports })).toBeNull();
  });

  it('never returns a URL with an unresolved placeholder', () => {
    expect(resolveWebUiUrl('http://[IP]/x', {})).toBeNull();
    expect(resolveWebUiUrl('http://[IP]/x', { host: 'nas.lan' })).toBe('http://nas.lan/x');
    expect(resolveWebUiUrl('http://nas.lan:[PORT:80]/x', { ports: '' })).toBeNull();
    expect(resolveWebUiUrl('http://[IP]:[PORT:80]/', { host: 'nas.lan', ports: '80/tcp' })).toBeNull();
  });

  it('refuses unsafe templates even when they look resolvable', () => {
    expect(resolveWebUiUrl('javascript:[IP]', { host: 'nas.lan' })).toBeNull();
    expect(resolveWebUiUrl('http://user:pass@[IP]/', { host: 'nas.lan' })).toBeNull();
    expect(resolveWebUiUrl('http://[IP]:[PORT:80]/', { host: 'nas lan', ports })).toBeNull();
  });
});
