import { describe, expect, it } from 'vitest';
import { humanJobMessage, stripErrorMarkers } from './job-message';

describe('job messages', () => {
  it('keeps the last script error and strips stderr markers', () => {
    const log = [
      '[error output] cp: cannot create regular file /root/a.txt: Permission denied',
      '[error output] ERROR: cannot copy /tmp/a.txt: Permission denied',
      '{"error":"cannot copy /tmp/a.txt: Permission denied"}',
      'ERROR: cannot copy /tmp/a.txt: Permission denied',
    ].join('\n');
    expect(humanJobMessage(log)).toBe('cannot copy /tmp/a.txt: Permission denied');
    expect(humanJobMessage('{"error":"zip is not installed on the host"}')).toBe('zip is not installed on the host');
    expect(stripErrorMarkers('[error output] a\n[error output] b')).toBe('a\nb');
  });

  it('falls back to the last plain line and then to the fallback', () => {
    expect(humanJobMessage('[step] Copying\ncp: permission denied')).toBe('cp: permission denied');
    expect(humanJobMessage('')).toBe('The action failed');
    expect(humanJobMessage(null, 'Copy failed')).toBe('Copy failed');
  });
});
