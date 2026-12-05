/** Waiting for a background job, as a pure function so it can be tested without React or a server. */

export interface JobState { status?: string; message?: string | null }

export interface WaitDeps {
  /** The job's current state; null or undefined when it no longer exists. */
  fetchJob: (jobId: string) => Promise<JobState | null | undefined>;
  sleep?: (ms: number) => Promise<void>;
  now?: () => number;
  /** Time between looks. */
  everyMs?: number;
}

/**
 * Resolves when the job succeeded, or, with `giveUpMs`, when that much time has passed and it is still running (the
 * job carries on). Throws with the job's own message when it failed or was cancelled, or when it disappeared.
 */
export async function waitForJobEnd(jobId: string, giveUpMs: number | undefined, deps: WaitDeps): Promise<void> {
  const sleep = deps.sleep ?? (ms => new Promise<void>(resolve => setTimeout(resolve, ms)));
  const now = deps.now ?? Date.now;
  const every = deps.everyMs ?? 1000;
  const until = giveUpMs === undefined ? Number.POSITIVE_INFINITY : now() + giveUpMs;
  for (;;) {
    await sleep(every);
    const job = await deps.fetchJob(jobId);
    if (!job) throw new Error('The task disappeared before it finished');
    if (job.status === 'running') { if (now() >= until) return; continue; }
    if (job.status !== 'success') throw new Error(job.message || (job.status === 'cancelled' ? 'The task was cancelled' : `The task ${job.status || 'failed'}`));
    return;
  }
}
