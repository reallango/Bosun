import type { Frame } from './frames';

export interface StoredPicture { bytes: Buffer; type: string; at: number }
export interface HistoryItem { id: string; at: number; size: number; type: string }
export interface StoredHistoryPicture extends HistoryItem { bytes: Buffer }
export interface StoreUsage { bytes: number; pictures: number }
export interface FreeSpace { free: number; total: number }

export const MIN_FREE_BYTES: number;
export const MIN_FREE_SHARE: number;
export const EXTENSIONS: readonly string[];
export const PICTURE_ID_RE: RegExp;
export const CAMERA_KEY_RE: RegExp;

export function defaultRoot(): string;
export function pictureId(at: number): string;

export class PictureStore {
  constructor(opts?: { root?: string; fs?: typeof import('fs') });
  root: string;
  cameraDir(key: string): string | null;
  ensureCamera(key: string): string;
  writeLatest(key: string, frame: Frame, at?: number): { at: number; type: string; bytes: number };
  writeHistory(key: string, frame: Frame, at?: number): HistoryItem | null;
  readLatest(key: string): StoredPicture | null;
  readHistory(key: string, id: string): StoredHistoryPicture | null;
  listHistory(key: string): HistoryItem[];
  usage(key: string): StoreUsage;
  cleanup(key: string, opts: { keepDays: number; maxMb: number; now?: number }): { removed: number; bytes: number; pictures: number };
  touchedAt(name: string): number | null;
  sweep(keep: string[], opts?: { now?: number; minAgeMs?: number }): string[];
  freeSpace(): FreeSpace | null;
  historyProblem(): string | null;
}
