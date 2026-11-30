/** What the app-wide cluster banner should say, separated from the component so the rollout case can be tested. */

export interface BannerSummary {
  state: 'ok' | 'reduced' | 'no_quorum' | 'single';
  voters: number;
  reachable_voters: number;
  quorum_size: number;
  /** Voter ids rqlite reports as unreachable. */
  offline?: string[];
  /** Voter ids a fresh rollout is restarting on purpose. */
  updating?: string[];
}

export interface BannerNotice {
  tone: 'none' | 'info' | 'warning' | 'danger';
  /** Voters that are offline for a reason other than the rollout. */
  down: number;
  updating: string[];
}

export function bannerNotice(s: BannerSummary | null): BannerNotice {
  if (!s) return { tone: 'none', down: 0, updating: [] };
  const updating = s.updating ?? [];
  const offline = s.offline ?? [];
  const down = s.offline !== undefined
    ? offline.filter(id => !updating.includes(id)).length
    : Math.max(0, s.voters - s.reachable_voters - updating.length);
  if (s.state === 'no_quorum') return { tone: 'danger', down, updating };
  if (down > 0) return { tone: 'warning', down, updating };
  if (updating.length > 0) return { tone: 'info', down: 0, updating };
  return { tone: 'none', down: 0, updating };
}
