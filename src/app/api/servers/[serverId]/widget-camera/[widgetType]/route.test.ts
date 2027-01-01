import { describe, expect, it, vi, beforeEach } from 'vitest';
import { NextRequest } from 'next/server';

/**
 * The camera routes: every one of them checks the camera's permission on every request, answers with its own headers,
 * and never lets one node pretend it has pictures it does not have.
 */
const h = vi.hoisted(() => ({
  permitted: true,
  /** Checked again while a live view is open (the route asks more than once). */
  permitsAfter: null as null | (() => boolean),
  audits: [] as { action: string; details: string; status: string }[],
  rateAllowed: true,
  leader: true,
  latest: null as null | { bytes: Buffer; type: string; at: number },
  kept: [] as { id: string; at: number; size: number; type: string }[],
  problem: null as string | null,
  openWatch: 0,
  watchError: null as null | string,
  taken: [] as { at: number; type: string; bytes: Buffer }[],
  resolveError: null as null | { status: number; code: string; message: string },
}));

vi.mock('@/lib/auth/middleware', () => ({
  requireAuth: async () => ({ userId: 'u1', username: 'u', role: 'operator' }),
  clientIp: () => '127.0.0.1',
}));
vi.mock('@/lib/permissions/authorize', async () => {
  const { NextResponse } = await import('next/server');
  const denied = () => NextResponse.json({ error: { message: 'You do not have permission for that', code: 'FORBIDDEN' } }, { status: 403 });
  return {
    requirePermission: async () => (h.permitsAfter ? (h.permitsAfter() ? null : denied()) : h.permitted ? null : denied()),
    hasPermission: async () => (h.permitsAfter ? h.permitsAfter() : h.permitted),
  };
});
vi.mock('@/lib/audit/logger', () => ({
  logAudit: async (e: { action: string; details: string; status: string }) => { h.audits.push(e); },
  AuditActions: { WIDGET_CAMERA: 'widget.camera' },
}));
vi.mock('@/lib/utils/rate-limiter', () => ({ consumeActionRateLimit: () => ({ allowed: h.rateAllowed }) }));
vi.mock('@/lib/widgets/package-api-level', () => ({ widgetTypeApiProblem: async () => null }));
vi.mock('@/lib/cluster/leader', () => ({ isLeader: async () => h.leader }));

const camera = { script: 'frames', args: { url: 'config.url' }, permission: 'webcam.camera', record: { everySec: 5 }, status: 'summary' };
vi.mock('@/lib/widgets/camera/from-spec', () => ({
  resolveCamera: async () => {
    if (h.resolveError) {
      const { RuntimeError } = await import('@/lib/widgets/runtime/execute');
      throw new RuntimeError(h.resolveError.message, h.resolveError.status, h.resolveError.code);
    }
    return {
      camera,
      loaded: { packageId: 'webcam', spec: { camera } },
      server: { id: 's1', name: 'Host', hostname: 'host', platform: 'linux', family: 'posix' },
      config: {},
      instanceId: 'w1',
      target: {
        serverId: 's1', widgetType: 'webcam', instanceId: 'w1', scriptId: 'frames', as: 'shell', args: { url: 'http://cam' },
        settings: { everySec: 5, keepEverySec: 60, keepDays: 7, maxMb: 500 }, record: true, key: 'k1',
      },
    };
  },
}));

vi.mock('@/lib/widgets/camera/pictures', async () => ({
  latestPicture: () => h.latest,
  historyOf: () => h.kept,
  historyProblem: () => h.problem,
  // The store only ever answers an id it made itself: an id with a slash in it is no id.
  keptPicture: (_target: { key: string }, id: string) => (/^\d+-[0-9a-z]+$/.test(id) ? { bytes: Buffer.from([0xff, 0xd8, 0xff, 0xd9]), type: 'image/jpeg', at: 1_700_000_000_000 } : null),
  pictureHeaders: (type: string, extra: Record<string, string> = {}) => ({
    'Content-Type': type, 'X-Content-Type-Options': 'nosniff',
    'Content-Security-Policy': "default-src 'none'; sandbox", 'Cache-Control': 'private, no-store, max-age=0', ...extra,
  }),
  takePicture: async () => {
    if (h.watchError) throw new Error(h.watchError);
    const pic = { bytes: Buffer.from([0xff, 0xd8, 0xff, 0xd9]), type: 'image/jpeg', at: 1_700_000_000_000 };
    h.taken.push(pic);
    return pic;
  },
  pictureStore: () => ({ readHistory: () => null }),
}));

vi.mock('@/lib/widgets/camera/live-node', () => ({
  cameraLive: () => ({
    watch: (_target: unknown, viewer: { deliver: (f: { bytes: Buffer; type: string }) => void; finish: (r: string) => void }) => {
      h.openWatch += 1;
      if (h.watchError) { viewer.finish('error'); return { close: () => undefined }; }
      viewer.deliver({ bytes: Buffer.from([0xff, 0xd8, 0xff, 0xd9]), type: 'image/jpeg' });
      // The real manager ends the viewer's slot when the route closes the handle.
      return { close: () => viewer.finish('closed') };
    },
  }),
}));

import { GET as live } from '@/app/api/servers/[serverId]/widget-camera/[widgetType]/live/route';
import { GET as latest } from '@/app/api/servers/[serverId]/widget-camera/[widgetType]/latest/route';
import { GET as history } from '@/app/api/servers/[serverId]/widget-camera/[widgetType]/history/route';
import { GET as kept } from '@/app/api/servers/[serverId]/widget-camera/[widgetType]/history/[id]/route';

const params = (widgetType = 'webcam') => ({ params: Promise.resolve({ serverId: 's1', widgetType }) });
const url = (path: string) => new NextRequest(`http://localhost/api/servers/s1/widget-camera/webcam/${path}`);

beforeEach(() => {
  h.permitted = true;
  h.permitsAfter = null;
  h.audits = [];
  h.rateAllowed = true;
  h.leader = true;
  h.latest = null;
  h.kept = [];
  h.problem = null;
  h.openWatch = 0;
  h.watchError = null;
  h.taken = [];
  h.resolveError = null;
});

describe('the live camera route', () => {
  it('relays the frames as a multipart picture stream that nginx must not buffer', async () => {
    const res = await live(url('live?widget_id=w1'), params());
    expect(res.status).toBe(200);
    expect(res.headers.get('Content-Type')).toBe('multipart/x-mixed-replace; boundary=bosunframe');
    expect(res.headers.get('X-Accel-Buffering')).toBe('no');
    expect(res.headers.get('X-Content-Type-Options')).toBe('nosniff');
    expect(res.headers.get('Cache-Control')).toContain('no-store');
    const reader = res.body!.getReader();
    const first = await reader.read();
    expect(first.done).toBe(false);
    expect(Buffer.from(first.value as Uint8Array).toString('latin1')).toContain('Content-Type: image/jpeg');
    await reader.cancel();
  });

  it('answers 429 when this node already has as many viewers as it allows', async () => {
    h.watchError = 'too-many';
    const res = await live(url('live'), params());
    // A viewer the live manager refused at once is told so instead of hanging on an empty stream.
    expect(res.status).toBe(429);
    expect((await res.json()).error.code).toBe('TOO_MANY_VIEWERS');
  });

  it('writes one audit entry for the session, not one per frame', async () => {
    const res = await live(url('live'), params());
    await res.body!.cancel();
    await new Promise(r => setTimeout(r, 10));
    expect(h.audits).toHaveLength(1);
    expect(h.audits[0].action).toBe('widget.camera');
    expect(JSON.parse(h.audits[0].details)).toMatchObject({ widget: 'webcam', widget_id: 'w1', mode: 'live' });
  });

  it('drops a viewer whose permission is taken away while watching', async () => {
    vi.useFakeTimers();
    try {
      h.permitsAfter = () => true;
      const res = await live(url('live'), params());
      const reader = res.body!.getReader();
      await vi.advanceTimersByTimeAsync(0);
      expect((await reader.read()).done).toBe(false);
      h.permitsAfter = () => false;
      await vi.advanceTimersByTimeAsync(60_000);
      expect((await reader.read()).done).toBe(true);
    } finally {
      vi.useRealTimers();
    }
  });

  it('ends the connection after fifteen minutes so the page reconnects', async () => {
    vi.useFakeTimers();
    try {
      h.permitsAfter = () => true;
      const res = await live(url('live'), params());
      const reader = res.body!.getReader();
      await vi.advanceTimersByTimeAsync(0);
      expect((await reader.read()).done).toBe(false);
      await vi.advanceTimersByTimeAsync(15 * 60 * 1000 + 10);
      expect((await reader.read()).done).toBe(true);
    } finally {
      vi.useRealTimers();
    }
  });

  it('refuses a person without the camera permission', async () => {
    h.permitted = false;
    const res = await live(url('live'), params());
    expect(res.status).not.toBe(200);
    expect(h.openWatch).toBe(0);
  });
});

describe('the newest picture route', () => {
  it('answers the kept picture with its own headers, its time and its age', async () => {
    h.latest = { bytes: Buffer.from([0xff, 0xd8, 0xff, 0xd9]), type: 'image/jpeg', at: Date.now() - 5000 };
    const res = await latest(url('latest'), params());
    expect(res.status).toBe(200);
    expect(res.headers.get('Content-Type')).toBe('image/jpeg');
    expect(res.headers.get('X-Content-Type-Options')).toBe('nosniff');
    expect(res.headers.get('Content-Security-Policy')).toContain("default-src 'none'");
    expect(res.headers.get('Cache-Control')).toContain('no-store');
    expect(Number(res.headers.get('X-Bosun-Camera-Age'))).toBeGreaterThanOrEqual(4);
    expect(res.headers.get('X-Bosun-Camera-History')).toBe('here');
    expect(h.taken).toHaveLength(0);
  });

  it('answers 404 NO_PICTURE instead of starting a script when it has none', async () => {
    const res = await latest(url('latest'), params());
    expect(res.status).toBe(404);
    expect((await res.json()).error.code).toBe('NO_PICTURE');
    // Polling the newest picture must never cost the host a process.
    expect(h.taken).toHaveLength(0);
    expect(h.audits).toHaveLength(0);
  });

  it('writes no audit entry for a picture it already had', async () => {
    h.latest = { bytes: Buffer.from([0xff, 0xd8, 0xff, 0xd9]), type: 'image/jpeg', at: 1_700_000_000_000 };
    await latest(url('latest'), params());
    // Reading a file is not an event worth an audit line every five seconds.
    expect(h.audits).toHaveLength(0);
  });

  it('answers 304 with the picture it already has when the page sends its ETag back', async () => {
    h.latest = { bytes: Buffer.from([0xff, 0xd8, 0xff, 0xd9]), type: 'image/jpeg', at: 1_700_000_000_000 };
    const first = await latest(url('latest'), params());
    const etag = first.headers.get('ETag');
    expect(etag).toBe('"1700000000000-4"');
    const again = new NextRequest('http://localhost/api/servers/s1/widget-camera/webcam/latest', { headers: { 'If-None-Match': etag as string } });
    const second = await latest(again, params());
    expect(second.status).toBe(304);
    expect(second.body).toBeNull();
    expect(second.headers.get('ETag')).toBe(etag);
    // A different picture is a different ETag, so the page gets the bytes.
    h.latest = { bytes: Buffer.from([0xff, 0xd8, 0xff, 0xd9]), type: 'image/jpeg', at: 1_700_000_060_000 };
    const third = await latest(again, params());
    expect(third.status).toBe(200);
  });

  it('takes a fresh picture on ?fresh=1 and says it did', async () => {
    h.latest = { bytes: Buffer.from([0xff, 0xd8]), type: 'image/jpeg', at: 1 };
    const res = await latest(url('latest?fresh=1'), params());
    expect(res.status).toBe(200);
    expect(h.taken).toHaveLength(1);
    expect(res.headers.get('X-Bosun-Camera-Fresh')).toBe('1');
    // One entry per picture taken: this is the case that runs a script on the host.
    expect(h.audits).toHaveLength(1);
    expect(JSON.parse(h.audits[0].details)).toMatchObject({ widget: 'webcam', widget_id: 'w1', mode: 'fresh' });
  });

  it('rate limits a fresh picture', async () => {
    h.rateAllowed = false;
    const res = await latest(url('latest?fresh=1'), params());
    expect(res.status).toBe(429);
    expect(res.headers.get('Retry-After')).toBe('30');
    expect(h.taken).toHaveLength(0);
  });

  it('takes one itself on a node that is not the leader and says the history is elsewhere', async () => {
    h.leader = false;
    const res = await latest(url('latest'), params());
    expect(res.status).toBe(200);
    expect(h.taken).toHaveLength(1);
    expect(res.headers.get('X-Bosun-Camera-History')).toBe('another-node');
  });

  it('says why history stopped when the disk is nearly full', async () => {
    h.problem = 'Only 0.4 GB free: history is paused.';
    h.latest = { bytes: Buffer.from([0xff, 0xd8]), type: 'image/jpeg', at: 1 };
    const res = await latest(url('latest'), params());
    expect(res.headers.get('X-Bosun-Camera-History-Problem')).toContain('history is paused');
  });

  it('refuses a person without the camera permission', async () => {
    h.permitted = false;
    const res = await latest(url('latest'), params());
    expect(res.status).not.toBe(200);
  });
});

describe('the history routes', () => {
  it('lists the kept pictures with their times, oldest first, and never caches them', async () => {
    h.kept = [{ id: '1000-a', at: 1000, size: 10, type: 'image/jpeg' }];
    const res = await history(url('history'), params());
    expect(res.status).toBe(200);
    expect(res.headers.get('Cache-Control')).toContain('no-store');
    const body = await res.json();
    expect(body.data.pictures).toEqual([{ id: '1000-a', at: 1000, size: 10, type: 'image/jpeg' }]);
    expect(body.data.onThisNode).toBe(true);
  });

  it('says the pictures are on another node when this node is not the leader', async () => {
    h.leader = false;
    const res = await history(url('history'), params());
    const body = await res.json();
    expect(body.data.onThisNode).toBe(false);
  });

  it('answers one kept picture, and 404 for an id it does not have', async () => {
    const res = await kept(url('history/1000-a'), { params: Promise.resolve({ serverId: 's1', widgetType: 'webcam', id: '1000-a' }) });
    expect(res.status).toBe(200);
    expect(res.headers.get('Content-Type')).toBe('image/jpeg');
    const missing = await kept(url('history/bad'), { params: Promise.resolve({ serverId: 's1', widgetType: 'webcam', id: 'bad' }) });
    expect(missing.status).toBe(404);
  });

  it('never lets an id reach another file', async () => {
    const res = await kept(url('history/..%2F..%2Fetc%2Fpasswd'), { params: Promise.resolve({ serverId: 's1', widgetType: 'webcam', id: '../../etc/passwd' }) });
    expect(res.status).toBe(404);
  });
});

describe('a widget that offers no camera', () => {
  it('answers 404 instead of asking the host anything', async () => {
    h.resolveError = { status: 404, code: 'NO_CAMERA', message: 'This widget offers no camera' };
    for (const res of [
      await live(url('live'), params('files')),
      await latest(url('latest'), params('files')),
      await history(url('history'), params('files')),
    ]) expect(res.status).toBe(404);
    expect(h.taken).toHaveLength(0);
    expect(h.openWatch).toBe(0);
  });
});
