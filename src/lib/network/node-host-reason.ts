/**
 * Why a Bosun node did not find the server its container runs on. Each node records this in `update.node.<node>`, so
 * another node can tell the user the real reason on Settings → Updates instead of "add that server".
 *
 * Server names only: no secrets, no command output, no addresses.
 */
export interface HostMissReason {
  /** The lookup itself failed (the server list could not be read), so the answer is unknown. Not remembered: retried. */
  lookup_failed?: boolean;
  /** Bosun could not tell which container it runs in: it is not in one, or its id is unreadable. Self-update needs Docker. */
  no_container?: boolean;
  /** No added server has an SSH key, so there was nobody to ask. */
  no_candidates?: boolean;
  /** Servers that could not be asked: Docker is installed, but the SSH account may not use it (no docker group, no passwordless sudo). */
  no_access?: string[];
  /** Servers that could not be asked at all (SSH did not answer). */
  unreachable?: string[];
  /** Servers that have no Docker installed. Normal for a host that runs no containers, so nobody is blamed for it. */
  no_docker?: number;
  /** Servers whose Docker answered and do not run this container. */
  asked?: number;
}

/** The longest list of server names a message shows before it says how many are left. */
const MAX_NAMES = 3;

/** When the answer is checked again (a fix is never picked up instantly). */
const RECHECK = 'Each node checks again at least every 30 minutes, and sooner while its own Updates page is open. Use "Check again" under Settings → Updates to ask every node to look now.';

const ADD_SERVER = 'Add the server this node runs on under Settings → Servers.';
const ADD_SERVER_TOO = 'If that does not help, add the server this node runs on under Settings → Servers.';

function nameList(names: string[]): string {
  const shown = names.slice(0, MAX_NAMES).join(', ');
  const rest = names.length - Math.min(names.length, MAX_NAMES);
  return rest > 0 ? `${shown} and ${rest} more` : shown;
}

/**
 * The message for a node that has no server recorded, from what its search found. `reason` is absent only in a record
 * an older build wrote during a rolling update: then nothing but the bare fact is known.
 */
export function describeHostMiss(node: string, reason?: HostMissReason | null): string {
  const head = `${node} has not found which server it runs on.`;
  if (!reason) return `${head} It did not record why. ${ADD_SERVER} ${RECHECK}`;
  if (reason.lookup_failed) return `${head} The lookup failed, so it does not know yet, and it will be tried again. ${RECHECK}`;
  if (reason.no_container) return `${head} It could not tell which container it runs in, or it is not running in one. Bosun updates itself only when it runs in Docker. ${RECHECK}`;
  if (reason.no_candidates) return `${head} No added server has an SSH key, so there was nothing to ask. ${ADD_SERVER} ${RECHECK}`;

  const access = reason.no_access ?? [];
  const unreachable = reason.unreachable ?? [];
  const noDocker = reason.no_docker ?? 0;
  const asked = reason.asked ?? 0;
  const sentences: string[] = [];
  if (access.length) {
    sentences.push(`It could not ask ${nameList(access)}: the SSH account there may not use Docker (it is not in the docker group and has no passwordless sudo), so give that account access to Docker.`);
  }
  if (unreachable.length) sentences.push(`It could not reach ${nameList(unreachable)} over SSH.`);
  if (asked) sentences.push(asked === 1
    ? 'The one server it asked does not run this container.'
    : `None of the ${asked} servers it asked runs this container.`);
  if (!sentences.length) {
    // Only hosts without Docker were found: they are not to blame, they simply cannot run this container.
    if (noDocker) sentences.push(`${noDocker === 1 ? 'The one server it could ask has' : `None of the ${noDocker} servers it could ask has`} Docker installed, so this container cannot run there.`);
    else sentences.push('It has no server it can ask.');
  }
  const advice = access.length || unreachable.length ? ADD_SERVER_TOO : ADD_SERVER;
  return `${head} ${sentences.join(' ')} ${advice} ${RECHECK}`;
}
