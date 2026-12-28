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
 * A probe removes its marker before it returns. A marker that cannot be written, a lookup that fails or a marker that
 * cannot be removed throws: the caller must then delete nothing.
 */
import { randomBytes } from 'crypto';
import { isAbsentError } from './absent';
import { sameName } from './names';
import type { TransferFileRef, TransferPort } from './types';

export const SAME_FILE_REASON =
  'the source and the destination are the same file, reached through two server entries; the source was kept';
export const SAME_FOLDER_REASON =
  'the source folder and the destination folder are the same folder, reached through two server entries; it was kept';

const MARKER_SUFFIX = '.bosun-same-storage-';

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
  /**
   * Trust a "marker absent" answer only after listing the probed source directory. The widget account may be unable to
   * enter a folder that the service account can delete, and its hash action reports that as "does not exist"; the list
   * is the positive control that the folder really is readable by the account that did the lookup.
   */
  listControl?: boolean;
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
  private readonly listControl: boolean;
  /** One marker per directory pair, however many files the pair holds. */
  private readonly directories = new Map<string, Promise<boolean>>();

  constructor(opts: SameStorageProbeOptions) {
    this.source = opts.source;
    this.destination = opts.destination;
    this.sourceJail = opts.sourceJail;
    this.destinationJail = opts.destinationJail;
    this.markerName = opts.markerName ?? (() => `${MARKER_SUFFIX}${randomBytesHex(6)}`);
    this.listControl = opts.listControl === true;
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
   *
   * A folder transfer copies its whole tree under `destinationRoot`. The manual delete has just fetched that tree and
   * proved every destination subfolder is a real directory under the root; the engine's automatic move delete has just
   * created the tree itself. So for a folder, one root-pair probe is enough: if the roots are one directory, every item
   * is the same; if they are not, no subfolder is the root of the other tree. For a single file, its parent pair plus the
   * name is enough. Probing every folder would cost one upload, hash and delete per folder, which takes hours on a tree
   * with thousands of folders.
   */
  async findSameItems(
    sourceRoot: string,
    destinationRoot: string,
    files: ReadonlyArray<{ rel: string }>,
    dirs: ReadonlyArray<string>,
    kind: 'file' | 'dir',
  ): Promise<SameStorageItems> {
    const same: SameStorageItems = { files: new Set(), dirs: new Set() };
    const caseInsensitive = this.source.caseInsensitive || this.destination.caseInsensitive;
    if (kind === 'dir') {
      if (await this.sameDirectory(sourceRoot, destinationRoot)) {
        for (const file of files) same.files.add(file.rel);
        for (const rel of dirs) same.dirs.add(rel);
      }
      return same;
    }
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
      // Look the marker up by its exact path. A listing can be truncated and omit the marker, which would look absent;
      // the hash action reads one path and its errors distinguish a real absence from every other failure. Only the
      // source lookup may answer "absent" (the two directories are different); a marker the destination just wrote but
      // cannot read back is a probe failure, never proof that the directories differ.
      try {
        await this.source.hash(this.source.join(sourceDir, name), this.sourceJail);
        same = true;
      } catch (err) {
        if (!isAbsentError(err)) throw err;
        if (this.listControl) {
          await this.confirmAbsentMarker(sourceDir);
        }
      }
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

  /**
   * The source lookup said the marker is absent. For the service retry, prove the source folder was readable by listing
   * it. A folder that is already gone (a retry after a completed delete) is safe too: its parent must list, and the
   * folder must then be absent, so there is nothing left to delete. Every other answer refuses.
   */
  private async confirmAbsentMarker(sourceDir: string): Promise<void> {
    try {
      await this.source.list(sourceDir, this.sourceJail);
      return;
    } catch (err) {
      if (!isAbsentError(err)) {
        throw new SameStorageProbeError(
          `the source folder "${sourceDir}" could not be listed to confirm the marker is absent, so no source file was deleted: ${messageOf(err)}`,
        );
      }
    }
    const parent = this.source.dirName(sourceDir);
    try {
      await this.source.list(parent, this.sourceJail);
      const entry = await this.source.stat(sourceDir, this.sourceJail);
      if (entry) {
        throw new SameStorageProbeError(
          `the source folder "${sourceDir}" exists but could not be listed, so the marker's absence was not trusted and no source file was deleted`,
        );
      }
    } catch (err) {
      if (err instanceof SameStorageProbeError) throw err;
      throw new SameStorageProbeError(
        `the source folder "${sourceDir}" could not be proven absent, so no source file was deleted: ${messageOf(err)}`,
      );
    }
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
      // Read the exact path, never a listing: a truncated listing may omit the marker and make it look gone.
      try {
        const hash = await this.destination.hash(markerPath, this.destinationJail);
        ref = { rel: name, size: hash.size, modified: hash.modified, sha256: hash.sha256 };
      } catch (err) {
        if (isAbsentError(err)) return;
        throw err;
      }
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
