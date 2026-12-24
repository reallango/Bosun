/**
 * Destination name rules. A Windows destination rejects the names Windows itself cannot store, and a case-insensitive
 * destination rejects two manifest entries whose names differ only by case. Nothing is silently renamed here: a bad
 * name refuses the whole transfer, and only an existing-name conflict may use the `rename` policy.
 */
import { randomBytes } from 'crypto';
import type { TransferManifest, TransferPort } from './types';

const WINDOWS_RESERVED = /^(con|prn|aux|nul|com[1-9]|lpt[1-9])$/i;

/** Problems with one path component on a destination of this family. */
export function nameProblems(name: string, family: string): string[] {
  const problems: string[] = [];
  if (!name) {
    problems.push('an empty name');
    return problems;
  }
  if (name === '.' || name === '..') problems.push(`"${name}" is not a usable name`);
  if (family !== 'powershell') {
    if (name.includes('\u0000')) problems.push(`"${name}" contains a NUL byte`);
    return problems;
  }
  if (/[\\\u0000-\u001f<>:"|?*]/.test(name)) {
    problems.push(`"${name}" contains a character Windows does not allow (< > : " | ? * \\ or a control character)`);
  }
  if (/[. ]$/.test(name)) {
    problems.push(`"${name}" ends with a dot or a space, which Windows removes`);
  }
  const base = name.replace(/[. ]+$/, '').split('.')[0];
  if (WINDOWS_RESERVED.test(base)) {
    problems.push(`"${name}" uses the Windows reserved name "${base.toUpperCase()}"`);
  }
  return problems;
}

/** Every component of a '/'-separated relative path. */
export function relComponents(rel: string): string[] {
  return rel.split('/').filter(part => part !== '');
}

/**
 * All problems that make this manifest impossible or ambiguous on the destination. The engine refuses the whole
 * transfer and returns this complete list; it never copies some items and then discovers a bad name.
 */
export function destinationProblems(
  manifest: TransferManifest,
  rootName: string,
  destinationDir: string,
  port: Pick<TransferPort, 'family' | 'caseInsensitive' | 'maxPathLength' | 'join'>,
  stagingName?: string,
): string[] {
  const problems: string[] = [];
  const family = port.family;

  for (const problem of nameProblems(rootName, family)) problems.push(`destination name: ${problem}`);
  const rootPath = port.join(destinationDir, rootName);
  if (rootPath.length > port.maxPathLength) {
    problems.push(`the destination folder name makes the path ${rootPath.length} characters, over the ${port.maxPathLength} limit of this host`);
  }
  if (stagingName) {
    const stagingRoot = port.join(destinationDir, stagingName);
    if (stagingRoot.length > port.maxPathLength) {
      problems.push(`the staging folder makes the path ${stagingRoot.length} characters, over the ${port.maxPathLength} limit of this host`);
    }
  }

  const seen = new Map<string, string>();
  for (const entry of manifest.entries) {
    if (entry.rel === '') continue;
    const components = relComponents(entry.rel);
    if (!components.length) {
      problems.push(`manifest entry "${entry.rel}" has no name`);
      continue;
    }
    for (const component of components) {
      for (const problem of nameProblems(component, family)) problems.push(`${entry.rel}: ${problem}`);
    }
    const finalPath = port.join(rootPath, entry.rel);
    if (finalPath.length > port.maxPathLength) {
      problems.push(`${entry.rel}: the destination path is ${finalPath.length} characters, over the ${port.maxPathLength} limit of this host`);
    }
    if (stagingName) {
      const stagingPath = port.join(port.join(destinationDir, stagingName), entry.rel);
      if (stagingPath.length > port.maxPathLength) {
        problems.push(`${entry.rel}: the staging path is ${stagingPath.length} characters, over the ${port.maxPathLength} limit of this host`);
      }
    }
    if (port.caseInsensitive) {
      const key = entry.rel.toLowerCase();
      const previous = seen.get(key);
      if (previous !== undefined && previous !== entry.rel) {
        problems.push(`${previous} and ${entry.rel} differ only by case, which this destination cannot hold apart`);
      } else if (previous === undefined) {
        seen.set(key, entry.rel);
      }
    }
  }
  return problems;
}

/** A name that does not exist yet in `dir`, from `name`, `name (1)`, `name (2)` ... */
export async function uniqueName(
  name: string,
  isDir: boolean,
  exists: (candidate: string) => Promise<boolean>,
  limit = 1000,
): Promise<string> {
  if (!(await exists(name))) return name;
  const dot = isDir ? -1 : name.lastIndexOf('.');
  const stem = dot > 0 ? name.slice(0, dot) : name;
  const suffix = dot > 0 ? name.slice(dot) : '';
  for (let i = 1; i <= limit; i++) {
    const candidate = `${stem} (${i})${suffix}`;
    if (!(await exists(candidate))) return candidate;
  }
  throw new Error(`cannot choose a free name near "${name}"`);
}

/** The staging folder a folder transfer builds in before its final rename. */
export function stagingNameFor(jobId: string): string {
  return `.bosun-transfer-${jobId}`;
}

/**
 * The temporary file a single-file overwrite uploads to before its verified rename onto the target. The job id names it
 * so an abandoned upload can be traced, and the random tail keeps a retry from meeting its own leftover.
 */
export function uploadTempNameFor(jobId: string, random: () => string = () => randomBytes(3).toString('hex')): string {
  return `.bosun-transfer-${jobId}.${random()}`;
}

/** Should a path component comparison ignore case? */
export function sameName(a: string, b: string, caseInsensitive: boolean): boolean {
  return caseInsensitive ? a.toLowerCase() === b.toLowerCase() : a === b;
}
