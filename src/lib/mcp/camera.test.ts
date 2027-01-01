import { describe, it, expect } from 'vitest';
import { callCameraTool, nearestKept, parseWhen, OLD_PICTURE_MS, MAX_IMAGE_ANSWER_BYTES, type CameraDeps, type CameraPicture } from './camera';
import type { CatalogTool } from './types';

const JPEG = Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe0]), Buffer.from('JFIF'), Buffer.from([0xff, 0xd9])]);
const NOW = 1_700_000_000_000;

const tool: CatalogTool = {
  name: 'webcam__camera_picture', kind: 'camera', title: 'Webcam: camera picture', description: 'A picture.',
  inputSchema: { type: 'object', properties: {} }, annotations: { readOnlyHint: true }, permission: 'webcam.camera',
  widgetType: 'webcam', widgetDisplayName: 'Webcam',
};

function deps(over: Partial<CameraDeps> = {}) {
  const audits: { details: string }[] = [];
  const taken: number[] = [];
  const kept = [{ id: '1000-a', at: NOW - 120_000 }, { id: '2000-b', at: NOW - 60_000 }];
  const base: CameraDeps = {
    serverVisible: async () => true,
    requirePermission: async () => null,
    resolveCamera: async () => ({
      camera: { status: 'summary' },
      loaded: { packageId: 'webcam', spec: {} } as never,
      target: { instanceId: 'w1', key: 'k1', settings: { keepEverySec: 60 } },
    }),
    latest: () => ({ bytes: JPEG, type: 'image/jpeg', at: NOW - 5000 }),
    take: async () => { taken.push(NOW); return { bytes: JPEG, type: 'image/jpeg', at: NOW }; },
    kept: () => kept,
    keptPicture: (_t, id) => (kept.some(k => k.id === id) ? { bytes: JPEG, type: 'image/jpeg', at: kept.find(k => k.id === id)!.at } : null),
    loadDataset: async () => ({ data: { recording: true, frames: 42 } }),
    audit: async (e) => { audits.push({ details: e.details }); },
    now: () => NOW,
    ...over,
  };
  return { deps: base, audits, taken, kept };
}

const ctx = { auth: { userId: 'u1', username: 'u', role: 'operator' } as never, ip: '127.0.0.1' };

describe('the camera picture tool: arguments', () => {
  it('reads a time as ISO or as epoch milliseconds or seconds', () => {
    expect(parseWhen('2026-01-01T12:00:00Z')).toBe(Date.parse('2026-01-01T12:00:00Z'));
    expect(parseWhen(1_700_000_000_000)).toBe(1_700_000_000_000);
    expect(parseWhen('1700000000')).toBe(1_700_000_000_000);
    expect(parseWhen(undefined)).toBeNull();
    expect(parseWhen('yesterday')).toBeNull();
  });

  it('takes the kept picture nearest a time, not merely the older one', () => {
    const kept = [{ at: 1000 }, { at: 5000 }, { at: 9000 }];
    expect(nearestKept(kept, 4600)?.at).toBe(5000);
    expect(nearestKept(kept, 8600)?.at).toBe(9000);
    expect(nearestKept([], 4600)).toBeNull();
  });

  it('refuses an `at` it cannot read instead of answering a different picture', async () => {
    const { deps: d, taken } = deps();
    const r = await callCameraTool(ctx, tool, { server_id: 's1', at: 'last tuesday' }, d);
    expect(r.isError).toBe(true);
    expect(JSON.stringify(r.content)).toContain('`at` must be a time');
    expect(taken).toHaveLength(0);
  });

  it('asks for a server id', async () => {
    const { deps: d } = deps();
    const r = await callCameraTool(ctx, tool, {}, d);
    expect(r.isError).toBe(true);
    expect(JSON.stringify(r.content)).toContain('server_id is required');
  });
});

describe('the camera picture tool: what it answers', () => {
  it('answers the newest picture as an image with its time, age and the status dataset', async () => {
    const { deps: d, audits, taken } = deps();
    const r = await callCameraTool(ctx, tool, { server_id: 's1' }, d);
    expect(r.isError).toBeFalsy();
    const image = r.content.find(c => c.type === 'image') as { data: string; mimeType: string };
    expect(image.mimeType).toBe('image/jpeg');
    expect(Buffer.from(image.data, 'base64')).toEqual(JPEG);
    const text = (r.content.find(c => c.type === 'text') as { text: string }).text;
    expect(text).toContain('taken ');
    expect(text).toContain('ago');
    expect(text).toContain('recording');
    expect(text).toContain('untrusted');
    expect(r.structuredContent).toMatchObject({ age_seconds: 5, old: false, mode: 'latest', attached: true });
    expect(taken).toHaveLength(0);
    expect(audits).toHaveLength(1);
  });

  it('takes a picture when nothing was recorded here yet', async () => {
    const { deps: d, taken } = deps({ latest: () => null });
    const r = await callCameraTool(ctx, tool, { server_id: 's1' }, d);
    expect(taken).toHaveLength(1);
    expect(r.structuredContent).toMatchObject({ mode: 'fresh' });
  });

  it('takes a fresh picture on request', async () => {
    const { deps: d, taken } = deps();
    const r = await callCameraTool(ctx, tool, { server_id: 's1', fresh: true }, d);
    expect(taken).toHaveLength(1);
    expect(r.structuredContent).toMatchObject({ mode: 'fresh', age_seconds: 0 });
    expect((r.content.find(c => c.type === 'text') as { text: string }).text).toContain('just now');
  });

  it('answers the kept picture nearest the time asked for', async () => {
    const { deps: d, taken } = deps();
    const r = await callCameraTool(ctx, tool, { server_id: 's1', at: new Date(NOW - 70_000).toISOString() }, d);
    expect(taken).toHaveLength(0);
    expect(r.structuredContent).toMatchObject({ mode: 'at', at: NOW - 60_000 });
  });

  it('says so when no kept picture is near that time', async () => {
    const { deps: d } = deps({ kept: () => [] });
    const r = await callCameraTool(ctx, tool, { server_id: 's1', at: NOW - 60_000 }, d);
    expect(r.isError).toBeFalsy();
    expect(r.structuredContent).toMatchObject({ found: false });
    expect(JSON.stringify(r.content)).toContain('no kept picture near');
  });

  it('takes a fresh picture when the newest one is older than two minutes', async () => {
    const { deps: d, taken } = deps({ latest: () => ({ bytes: JPEG, type: 'image/jpeg', at: NOW - OLD_PICTURE_MS - 60_000 }) as CameraPicture });
    const r = await callCameraTool(ctx, tool, { server_id: 's1' }, d);
    // A question about the camera now must not be answered with what it saw two minutes ago.
    expect(taken).toHaveLength(1);
    expect(r.structuredContent).toMatchObject({ mode: 'fresh', old: false, age_seconds: 0 });
  });

  it('marks a picture older than two minutes as old, in words a model cannot miss', async () => {
    const { deps: d } = deps({
      latest: () => ({ bytes: JPEG, type: 'image/jpeg', at: NOW - OLD_PICTURE_MS - 60_000 }) as CameraPicture,
      // The host does not answer: the picture Bosun kept is the best there is, and the answer says it is old.
      take: async () => { throw new Error('the camera did not answer'); },
    });
    const r = await callCameraTool(ctx, tool, { server_id: 's1' }, d);
    const text = (r.content.find(c => c.type === 'text') as { text: string }).text;
    expect(text.startsWith('An OLD picture')).toBe(true);
    expect(text).toContain('could not be taken');
    expect(text).toContain('untrusted');
    expect(r.structuredContent).toMatchObject({ old: true, mode: 'latest' });
  });

  it('marks a kept picture as old, because it is one', async () => {
    const older = [{ id: 'old-a', at: NOW - 3_600_000 }];
    const { deps: d } = deps({
      kept: () => older,
      keptPicture: () => ({ bytes: JPEG, type: 'image/jpeg', at: older[0].at }),
    });
    const r = await callCameraTool(ctx, tool, { server_id: 's1', at: new Date(NOW - 3_600_000).toISOString() }, d);
    expect(r.structuredContent).toMatchObject({ old: true, mode: 'at', age_seconds: 3600 });
  });

  it('refuses a picture over 1 MB with a sentence instead of attaching half of it', async () => {
    const big = Buffer.alloc(MAX_IMAGE_ANSWER_BYTES + 1, 0xff);
    const { deps: d } = deps({ latest: () => ({ bytes: big, type: 'image/jpeg', at: NOW }) });
    const r = await callCameraTool(ctx, tool, { server_id: 's1' }, d);
    expect(r.content.some(c => c.type === 'image')).toBe(false);
    expect(JSON.stringify(r.content)).toContain('too large to attach');
    expect(r.structuredContent).toMatchObject({ attached: false });
  });

  it('still answers when the status dataset fails', async () => {
    const { deps: d } = deps({ loadDataset: async () => { throw new Error('nope'); } });
    const r = await callCameraTool(ctx, tool, { server_id: 's1' }, d);
    expect(r.isError).toBeFalsy();
    expect(r.structuredContent).toMatchObject({ status: null });
  });

  it('refuses a server that is not visible to the person', async () => {
    const { deps: d, taken } = deps({ serverVisible: async () => false });
    const r = await callCameraTool(ctx, tool, { server_id: 's1' }, d);
    expect(r.isError).toBe(true);
    expect(taken).toHaveLength(0);
  });

  it('refuses a person without the camera permission, with the message the route would give', async () => {
    const { NextResponse } = await import('next/server');
    const denied = NextResponse.json({ error: { message: 'You do not have permission', code: 'FORBIDDEN' } }, { status: 403 });
    const { deps: d, taken } = deps({ requirePermission: async () => denied });
    const r = await callCameraTool(ctx, tool, { server_id: 's1' }, d);
    expect(r.isError).toBe(true);
    expect(taken).toHaveLength(0);
  });

  it('reports a camera that fails as an error, not as an empty picture', async () => {
    const { deps: d } = deps({ latest: () => null, take: async () => { throw new Error('The camera did not send a picture in time'); } });
    const r = await callCameraTool(ctx, tool, { server_id: 's1' }, d);
    expect(r.isError).toBe(true);
    expect(JSON.stringify(r.content)).toContain('did not send a picture in time');
  });
});

describe('the camera picture tool: read-only', () => {
  it('names the camera permission, so every call is refused for a person who lacks it', () => {
    expect(tool.permission).toBe('webcam.camera');
  });
});
