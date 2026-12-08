/**
 * Which Bosun this process is: the commit, branch and release version its image was built from (BOSUN_COMMIT /
 * BOSUN_CHANNEL / BOSUN_VERSION, set by the image workflow; a build on the host reports "unknown" / "local" / "unknown").
 * Public through /api/health so nodes can see each other's version.
 */
export interface BosunVersion { commit: string; short: string; channel: string; version: string }

const COMMIT_RE = /^[0-9a-f]{7,40}$/;
const SEMVER_RE = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?(?:\+[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?$/;

/** A semver string, or "unknown" when the value is missing or malformed. */
export function validVersion(raw: unknown): string {
  const value = String(raw ?? '').trim();
  return SEMVER_RE.test(value) ? value : 'unknown';
}

export function bosunVersion(): BosunVersion {
  const raw = String(process.env.BOSUN_COMMIT || '').trim().toLowerCase();
  const commit = COMMIT_RE.test(raw) ? raw : 'unknown';
  const channel = String(process.env.BOSUN_CHANNEL || 'local').replace(/[^A-Za-z0-9._/-]/g, '').slice(0, 60) || 'local';
  return { commit, short: commit === 'unknown' ? 'unknown' : commit.slice(0, 7), channel, version: validVersion(process.env.BOSUN_VERSION) };
}

/**
 * The release version to report in health and backup files: the image's BOSUN_VERSION, else the package version when the process
 * was started by npm, else "unknown". (The old fallback of "0.1.0" made every container started without npm report that.)
 */
export function appVersion(): string {
  const built = bosunVersion().version;
  if (built !== 'unknown') return built;
  return validVersion(process.env.npm_package_version);
}

/** The image tag the workflow gives a commit. */
export const commitTag = (commit: string) => `sha-${commit.slice(0, 7)}`;
