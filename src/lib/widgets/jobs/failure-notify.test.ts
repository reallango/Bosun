import { beforeEach, describe, expect, it, vi } from 'vitest';

const h = vi.hoisted(() => ({ notify: vi.fn(), execute: vi.fn(), query: vi.fn() }));
const { notify, execute, query } = h;
vi.mock('@/lib/notifications/store', () => ({ notify: h.notify }));
vi.mock('@/lib/db/rqlite-client', () => ({
  rqlite: { execute: h.execute, query: h.query },
  rowsToObjects: (r: { columns?: string[]; values?: unknown[][] }) =>
    (r.values ?? []).map(v => Object.fromEntries((r.columns ?? []).map((c, i) => [c, v[i]]))),
}));

import { finishJob } from './store';

beforeEach(() => {
  vi.clearAllMocks();
  execute.mockResolvedValue({ rows_affected: 1 });
  query.mockResolvedValue({
    columns: ['id', 'server_id', 'widget_type', 'action_id'],
    values: [['job-1', 'srv-1', 'docker', 'restart']],
  });
  notify.mockResolvedValue(true);
});

describe('failed widget jobs', () => {
  it('raises one task_failed notification per job', async () => {
    await finishJob('job-1', 'error', { steps: [], percent: null, message: 'container did not restart' });
    expect(notify).toHaveBeenCalledWith(expect.objectContaining({
      kind: 'task_failed', severity: 'warning', audience: 'admin', serverId: 'srv-1',
      title: 'Widget job failed: docker restart', dedupeKey: 'task-failed:job:job-1',
      data: { jobId: 'job-1', widgetType: 'docker', actionId: 'restart' },
    }));
  });

  it('raises nothing for a successful job', async () => {
    await finishJob('job-1', 'success', { steps: [], percent: 100, message: 'done' });
    expect(notify).not.toHaveBeenCalled();
  });

  it('raises nothing when the job was already finished elsewhere', async () => {
    execute.mockResolvedValue({ rows_affected: 0 });
    await finishJob('job-1', 'error', { steps: [], percent: null, message: 'lost race' });
    expect(notify).not.toHaveBeenCalled();
  });
});
