/**
 * Test helper for OS package folders under `os/` (FreeBSD is the one the tests use as a non-Linux example).
 *
 * The packages are real folders an administrator can zip and import. The tests read the same folder and build the
 * zip with the repository's own zip writer, so they exercise exactly the bytes an import receives.
 */
import fs from 'fs';
import path from 'path';
import { writeZip } from '@/lib/widgets/zip';

export interface OsExamplePackage {
  manifest: Record<string, unknown>;
  /** Every file except `os.json`, keyed by its package-relative path. */
  files: Record<string, string>;
}

/** Read one OS package folder (default `freebsd`). */
/** `as` renames the package, so a test can treat the FreeBSD files as a third-party OS that is not in the image. */
export function readOsExample(folder = 'freebsd', as?: { id: string; name: string }): OsExamplePackage {
  const root = path.join(process.cwd(), 'os', folder);
  const manifest = JSON.parse(fs.readFileSync(path.join(root, 'os.json'), 'utf8')) as Record<string, unknown>;
  const files: Record<string, string> = {};
  const walk = (rel: string) => {
    for (const entry of fs.readdirSync(path.join(root, rel), { withFileTypes: true })) {
      const child = rel ? `${rel}/${entry.name}` : entry.name;
      if (entry.isDirectory()) walk(child);
      else if (child !== 'os.json') files[child] = fs.readFileSync(path.join(root, child), 'utf8');
    }
  };
  walk('');
  if (as) Object.assign(manifest, as);
  return { manifest, files };
}

/** The example as an import zip (`os.json` at the top, every other file beside it). */
export function osExampleZip(folder = 'freebsd', as?: { id: string; name: string }): Buffer {
  const { manifest, files } = readOsExample(folder, as);
  return writeZip({ 'os.json': JSON.stringify(manifest), ...files });
}
