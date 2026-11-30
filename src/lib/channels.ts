/** The two release channels shown in Settings, and the branch each follows. */
export const DEFAULT_STABLE_REF = 'main';
export const DEFAULT_DEV_REF = 'dev';

export interface ChannelOption { value: string; label: string }

/** Stable/Dev for the default refs (and for any repository's own stable/dev refs), a custom name for anything else. */
export function channelName(ref: string | null | undefined, stableRef = DEFAULT_STABLE_REF, devRef = DEFAULT_DEV_REF): string {
  if (!ref) return 'unknown';
  if (ref === stableRef || ref === DEFAULT_STABLE_REF) return 'Stable';
  if (ref === devRef || ref === DEFAULT_DEV_REF) return 'Dev';
  return `Custom: ${ref}`;
}

/** The select options: the repository's stable and dev branches, named by channel. */
export function channelOptions(stableRef = DEFAULT_STABLE_REF, devRef = DEFAULT_DEV_REF): ChannelOption[] {
  const out: ChannelOption[] = [{ value: stableRef, label: 'Stable' }];
  if (devRef !== stableRef) out.push({ value: devRef, label: 'Dev' });
  return out;
}

/** The option list including a stored branch that is neither the stable nor the dev ref, so it is not lost. */
export function channelOptionsWith(ref: string | null | undefined, stableRef = DEFAULT_STABLE_REF, devRef = DEFAULT_DEV_REF): ChannelOption[] {
  const options = channelOptions(stableRef, devRef);
  if (ref && !options.some(o => o.value === ref)) options.push({ value: ref, label: channelName(ref, stableRef, devRef) });
  return options;
}
