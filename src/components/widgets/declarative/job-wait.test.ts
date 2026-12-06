import { describe, expect, it } from 'vitest';
import { waitForJobEnd, type JobState } from './job-wait';

function clock() {
  let t = 0;
  return { now: () => t, sleep: async (ms: number) => { t += ms; } };
}
const jobs = (...states: Array<JobState | null>) => { let i = 0; return async () => states[Math.min(i++, states.length - 1)]; };

describe('waitForJobEnd', () => {
  it('resolves when the job succeeds', async () => {
    await expect(waitForJobEnd('j', 20_000, { ...clock(), fetchJob: jobs({ status: 'running' }, { status: 'success' }) })).resolves.toBeUndefined();
  });

  it("throws the job's own message when it fails, so a form can show it", async () => {
    await expect(waitForJobEnd('j', 20_000, { ...clock(), fetchJob: jobs({ status: 'running' }, { status: 'failed', message: 'error: Requested operation is not valid: cannot snapshot' }) }))
      .rejects.toThrow('cannot snapshot');
  });

  it('says so when the job was cancelled or has no message', async () => {
    await expect(waitForJobEnd('j', 5000, { ...clock(), fetchJob: jobs({ status: 'cancelled' }) })).rejects.toThrow('The task was cancelled');
    await expect(waitForJobEnd('j', 5000, { ...clock(), fetchJob: jobs({ status: 'failed' }) })).rejects.toThrow('The task failed');
  });

  it('gives up waiting after giveUpMs and leaves a long job running', async () => {
    const c = clock();
    let looks = 0;
    await waitForJobEnd('j', 20_000, { ...c, fetchJob: async () => { looks++; return { status: 'running' }; } });
    expect(c.now()).toBe(20_000);
    expect(looks).toBe(20);
  });

  it('without a limit it keeps waiting until the job ends', async () => {
    const c = clock();
    const states: JobState[] = Array.from({ length: 100 }, () => ({ status: 'running' })).concat({ status: 'success' } as never);
    await waitForJobEnd('j', undefined, { ...c, fetchJob: jobs(...states) });
    expect(c.now()).toBe(101_000);
  });

  it('throws when the job has disappeared', async () => {
    await expect(waitForJobEnd('j', 5000, { ...clock(), fetchJob: jobs(null) })).rejects.toThrow('disappeared');
  });
});
