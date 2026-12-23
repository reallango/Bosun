/**
 * Prove at delete time that a source item and its copy are not the same file.
 *
 * The same host can be added to Bosun twice: two server entries, one storage. Copying `/home/u/s/b.txt` to the
 * directory `/home/u/s` then makes the "verified copy" the source itself, and deleting the source leaves nothing.
 * A transfer-time record cannot prove otherwise (and old jobs carry no such record), so before any source delete the
 * two live ports are asked: write a uniquely named marker into the destination directory, then stat that name through
 * the source view of the matching directory. A marker the source sees proves both names reach one directory; when the
 * two item names are equal too, the source is the copy.
 *
 * A probe removes its marker before it returns. A marker that cannot be written, a stat that fails or a marker that
 * cannot be removed throws: the caller must then delete nothing.
 */
import { createHash, randomBytes } from 'crypto';
import { sameName } from './names';
import type { TransferFileRef, TransferPort } from './types';

export const SAME_FILE_REASON =
  'the source and the destination are the same file, reached through two server entries; the source was kept';
export const SAME_FOLDER_REASON =
  'the source folder and the destination folder are the same folder, reached through two server entries; it was kept';

const MARKER_SUFFIX = '.bosun-same-storage-';
const EMPTY_SHA256 = createHash('sha256').update('').digest('hex');

export class SameStorageProbeError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'SameStorageProbeError';
  }
}

export interface SameStorageProbeOptions {
  source: TransferPort;
  destination: TransferPort;
  sourceJail?: string;
  destinationJail?: string;
  /** The marker name for each probe; a random hidden name by default. */
  markerName?: () => string;
}

export interface SameStorageItems {
  /** File rels whose source path is the destination copy itself. */
  files: Set<string>;
  /** Directory rels that are the destination directory itself. */
  dirs: Set<string>;
}

export class SameStorageProbe {
  private readonly source: TransferPort;
  private readonly destination: TransferPort;
  private readonly sourceJail: string | undefined;
  private readonly destinationJail: string | undefined;
  private readonly markerName: () => string;
  /** One marker per directory pair, however many files the pair holds. */
  private readonly directories = new Map<string, Promise<boolean>>();

  constructor(opts: SameStorageProbeOptions) {
    this.source = opts.source;
    this.destination = opts.destination;
    this.sourceJail = opts.sourceJail;
    this.destinationJail = opts.destinationJail;
    this.markerName = opts.markerName ?? (() => `${MARKER_SUFFIX}${randomBytesHex(6)}`);
  }

  /**
   * True when the two directories are one storage location. Throws `SameStorageProbeError` when it cannot tell; the
   * answer is never assumed.
   */
  async sameDirectory(sourceDir: string, destinationDir: string): Promise<boolean> {
    const key = `${sourceDir}\u0000${destinationDir}`;
    let pending = this.directories.get(key);
    if (!pending) {
      pending = this.probeDirectory(sourceDir, destinationDir);
      this.directories.set(key, pending);
      // A failed probe is not reusable: a later call must try again rather than repeat the failure forever.
      pending.catch(() => this.directories.delete(key));
    }
    return pending;
  }

  /**
   * The file rels whose source is the copy itself, and the directory rels that are the destination directory itself.
   * Paths are derived from the two roots and the '/'-separated rels; nothing recorded about the transfer is trusted.
   */
  async findSameItems(
    sourceRoot: string,
    destinationRoot: string,
    files: ReadonlyArray<{ rel: string }>,
    dirs: ReadonlyArray<string>,
  ): Promise<SameStorageItems> {
    const same: SameStorageItems = { files: new Set(), dirs: new Set() };
    const caseInsensitive = this.source.caseInsensitive || this.destination.caseInsensitive;
    for (const file of files) {
      const sourcePath = this.source.join(sourceRoot, file.rel);
      const destinationPath = this.destination.join(destinationRoot, file.rel);
      const sameParent = await this.sameDirectory(
        this.source.dirName(sourcePath),
        this.destination.dirName(destinationPath),
      );
      if (sameParent && sameName(this.source.baseName(sourcePath), this.destination.baseName(destinationPath), caseInsensitive)) {
        same.files.add(file.rel);
      }
    }
    for (const rel of dirs) {
      if (await this.sameDirectory(this.source.join(sourceRoot, rel), this.destination.join(destinationRoot, rel))) {
        same.dirs.add(rel);
      }
    }
    return same;
  }

  private async probeDirectory(sourceDir: string, destinationDir: string): Promise<boolean> {
    const name = this.markerName();
    const markerPath = this.destination.join(destinationDir, name);
    let started = false;
    let skipped = false;
    let info: { size: number; sha256: string; modified: number } | null = null;
    let probeError: unknown = null;
    let same = false;

    try {
      const upload = await this.destination.openUpload(destinationDir, name, 0, 'skip', this.destinationJail);
      started = true;
      const done = await upload.done();
      if (done.skipped) {
        skipped = true;
        throw new SameStorageProbeError(`the probe marker "${name}" already exists in "${destinationDir}"`);
      }
      if (!done.ok) throw new SameStorageProbeError(done.error ?? `the probe marker could not be written to "${destinationDir}"`);
      info = await this.destination.hash(markerPath, this.destinationJail);
      const seen = await this.source.stat(this.source.join(sourceDir, name), this.sourceJail);
      same = !!seen;
    } catch (err) {
      probeError = err;
    }

    let cleanupError: unknown = null;
    if (started && !skipped) {
      try {
        await this.removeMarker(destinationDir, name, info);
      } catch (err) {
        cleanupError = err;
      }
    }
    if (cleanupError) {
      throw new SameStorageProbeError(
        `the probe marker "${name}" in "${destinationDir}" could not be removed, so no source file was deleted: ${messageOf(cleanupError)}`,
      );
    }
    if (probeError) {
      throw probeError instanceof SameStorageProbeError
        ? probeError
        : new SameStorageProbeError(`the source and destination directories could not be compared: ${messageOf(probeError)}`);
    }
    return same;
  }

  private async removeMarker(
    destinationDir: string,
    name: string,
    info: { size: number; sha256: string; modified: number } | null,
  ): Promise<void> {
    const markerPath = this.destination.join(destinationDir, name);
    let ref: TransferFileRef | null = null;
    if (info) {
      ref = { rel: name, size: info.size, modified: info.modified, sha256: info.sha256 };
    } else {
      const stat = await this.destination.stat(markerPath, this.destinationJail);
      if (!stat) return;
      if (stat.kind !== 'file') throw new SameStorageProbeError(`the probe marker "${name}" is not a regular file`);
      // The marker was uploaded with no bytes, so its content hash is known even when reading it back failed.
      ref = { rel: name, size: stat.size, modified: stat.modified, sha256: EMPTY_SHA256 };
    }
    const outcome = await this.destination.deleteVerified(destinationDir, [ref], [], this.destinationJail);
    if (outcome.failed.length || outcome.skipped.length) {
      throw new SameStorageProbeError(
        outcome.failed[0]?.reason ?? outcome.skipped[0]?.reason ?? `the probe marker "${name}" was not removed`,
      );
    }
  }
}

function randomBytesHex(bytes: number): string {
  return randomBytes(bytes).toString('hex');
}

function messageOf(err: unknown): string {
  return (err instanceof Error ? err.message : String(err)).slice(0, 300);
}
