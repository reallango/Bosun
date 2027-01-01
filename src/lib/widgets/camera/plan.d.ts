import type { CameraTarget } from './recorder';

export interface DeclaredCamera {
  type: string;
  instanceId: string | null;
  packageId: string;
  camera: {
    script: string;
    args?: Record<string, string>;
    permission?: string;
    when?: unknown;
    record?: { when?: unknown; everySec?: unknown; keepEverySec?: unknown; keepDays?: unknown; maxMb?: unknown };
    status?: string;
  };
  script: { as: string; timeoutSec?: number; params: Record<string, { default?: unknown }>; texts: Record<string, string | null> };
  spec: Record<string, unknown>;
  config: Record<string, unknown>;
  status: string | null;
}

export function camerasFrom(rows: unknown[] | null | undefined): DeclaredCamera[];
export function cameraTarget(declared: DeclaredCamera, ctx: { serverId: string; server?: Record<string, unknown>; data?: unknown }, opts?: { known?: boolean }): CameraTarget | null;
export function parseJson(v: unknown): unknown;
