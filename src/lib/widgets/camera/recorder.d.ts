import type { Frame } from './frames';
import type { PictureStore } from './store';
import type { RecordSettings } from './settings';

export interface CameraTarget {
  serverId: string;
  widgetType: string;
  instanceId?: string | null;
  packageId?: string;
  scriptId: string;
  as: string;
  texts?: Record<string, string | null>;
  params?: Record<string, unknown>;
  args: Record<string, unknown>;
  settings: RecordSettings;
  record: boolean;
  applies?: boolean;
  permission?: string;
  status?: string | null;
  dataSection?: string;
  key?: string;
}

export interface RecorderHandlers {
  frame: (frame: Frame, at: number) => void;
  end: (err?: unknown) => void;
}

export interface CameraRecorderStatus {
  key: string;
  serverId: string;
  widgetType: string;
  recording: boolean;
  everySec: number;
  keepEverySec: number;
  newestAt: number | null;
  keptCount: number;
  lastError: string | null;
  historyProblem: string | null;
}

export const RETRY_BASE_MS: number;
export const RETRY_MAX_MS: number;
export const CLEANUP_EVERY_MS: number;
export function messageOf(err: unknown): string;

export class CameraRecorder {
  constructor(opts: {
    store: PictureStore;
    open: (target: CameraTarget, key: string, handlers: RecorderHandlers) => Promise<{ stop: () => void }>;
    now?: () => number;
    warn?: (...args: unknown[]) => void;
  });
  setTargets(targets: CameraTarget[]): void;
  cameraKeys(): string[];
  tick(): Promise<void>;
  stop(key: string, reason?: string): void;
  currentTarget(key: string): CameraTarget | null;
  handleFrame(key: string, frame: Frame, at?: number): void;
  handleEnd(key: string, err?: unknown): void;
  cleanup(now?: number): void;
  status(): CameraRecorderStatus[];
  stopAll(reason?: string): void;
}
