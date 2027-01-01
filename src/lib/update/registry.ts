/**
 * Which commit and release version an image tag in a container registry (the GitHub container registry by default) was
 * built from: the `org.opencontainers.image.revision` and `org.opencontainers.image.version` labels the image workflow
 * sets. Anonymous pull access (public images); the Docker Registry v2 API with a bearer token from the registry's token
 * service.
 */

import { validVersion } from './version';

const ACCEPT = [
  'application/vnd.oci.image.index.v1+json',
  'application/vnd.docker.distribution.manifest.list.v2+json',
  'application/vnd.oci.image.manifest.v1+json',
  'application/vnd.docker.distribution.manifest.v2+json',
].join(', ');

export class RegistryError extends Error {}

/** "ghcr.io/owner/bosun" -> { host, repo }. Only https registries with a host name. */
export function parseImage(image: string): { host: string; repo: string } {
  const m = /^([a-z0-9.-]+\.[a-z]{2,}(?::\d+)?)\/([a-z0-9._/-]+)$/.exec(image);
  if (!m) throw new RegistryError(`"${image}" is not an image name like ghcr.io/owner/bosun`);
  return { host: m[1], repo: m[2] };
}

async function token(host: string, repo: string): Promise<string | null> {
  const probe = await fetch(`https://${host}/v2/`, { signal: AbortSignal.timeout(15_000) });
  const challenge = probe.headers.get('www-authenticate') || '';
  const realm = /realm="([^"]+)"/.exec(challenge)?.[1];
  if (!realm) return null;   // no auth needed
  const service = /service="([^"]+)"/.exec(challenge)?.[1];
  const url = new URL(realm);
  if (service) url.searchParams.set('service', service);
  url.searchParams.set('scope', `repository:${repo}:pull`);
  const r = await fetch(url, { signal: AbortSignal.timeout(15_000) });
  if (!r.ok) throw new RegistryError(`the registry refused anonymous access (${r.status}): is the package public?`);
  const j = await r.json() as { token?: string; access_token?: string };
  return j.token || j.access_token || null;
}

export interface ImageInfo {
  commit: string | null;
  digest: string | null;
  /** The release version, from its `org.opencontainers.image.version` label (null when it has none or it is not semver). */
  version: string | null;
  /** The widget API level of the build, from its `org.bosun.widget-api-level` label (null when it has none). */
  apiLevel: number | null;
  /** The newest database schema the build can open, from its `org.bosun.schema-version` label (null when it has none). */
  schemaVersion: number | null;
}

export async function imageRevision(image: string, tag: string): Promise<ImageInfo> {
  const { host, repo } = parseImage(image);
  const t = await token(host, repo);
  const auth: Record<string, string> = t ? { Authorization: `Bearer ${t}` } : {};
  const get = (path: string, accept = ACCEPT) => fetch(`https://${host}/v2/${repo}/${path}`, { headers: { ...auth, Accept: accept }, signal: AbortSignal.timeout(20_000) });
  let res = await get(`manifests/${encodeURIComponent(tag)}`);
  if (res.status === 404) return { commit: null, digest: null, version: null, apiLevel: null, schemaVersion: null };
  if (!res.ok) throw new RegistryError(`the registry answered ${res.status} for ${image}:${tag}`);
  const digest = res.headers.get('docker-content-digest');
  let manifest = await res.json() as { manifests?: { digest: string; platform?: { os?: string; architecture?: string } }[]; config?: { digest: string } };
  if (manifest.manifests) {
    const pick = manifest.manifests.find(m => m.platform?.os === 'linux' && m.platform?.architecture === 'amd64') ?? manifest.manifests[0];
    if (!pick) return { commit: null, digest, version: null, apiLevel: null, schemaVersion: null };
    res = await get(`manifests/${pick.digest}`);
    if (!res.ok) throw new RegistryError(`the registry answered ${res.status} for the linux/amd64 image`);
    manifest = await res.json();
  }
  if (!manifest.config?.digest) return { commit: null, digest, version: null, apiLevel: null, schemaVersion: null };
  const blob = await get(`blobs/${manifest.config.digest}`, '*/*');
  if (!blob.ok) throw new RegistryError(`the registry answered ${blob.status} for the image configuration`);
  const cfg = await blob.json() as { config?: { Labels?: Record<string, string> } };
  const labels = cfg.config?.Labels ?? {};
  const rev = labels['org.opencontainers.image.revision'] ?? null;
  const version = validVersion(labels['org.opencontainers.image.version']);
  const level = Number(labels['org.bosun.widget-api-level']);
  const schema = Number(labels['org.bosun.schema-version']);
  return {
    commit: rev && /^[0-9a-f]{7,40}$/.test(rev) ? rev : null,
    digest,
    version: version === 'unknown' ? null : version,
    apiLevel: Number.isInteger(level) && level > 0 ? level : null,
    schemaVersion: Number.isInteger(schema) && schema > 0 ? schema : null,
  };
}
