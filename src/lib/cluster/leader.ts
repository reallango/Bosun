/**
 * Whether this node is the rqlite raft leader. The leader is the one node that does the work that must happen once:
 * polling hosts, running schedules, keeping camera pictures. Anything unexpected counts as "not the leader", so a
 * cluster without a leader does none of it rather than all of it.
 */
import { rqlite } from '@/lib/db/rqlite-client';

export async function isLeader(): Promise<boolean> {
  try {
    const status = await rqlite.getStatus();
    return status?.store?.raft?.state === 'Leader';
  } catch {
    return false;
  }
}
