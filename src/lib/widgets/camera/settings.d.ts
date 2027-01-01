export interface RecordSettings { everySec: number; keepEverySec: number; keepDays: number; maxMb: number }
export interface CameraCtx { data?: unknown; config?: Record<string, unknown> }

export const LIMITS: Record<'everySec' | 'keepEverySec' | 'keepDays' | 'maxMb', { min: number; max: number; def: number }>;
export const LIVE_INTERVAL_MS: number;
export const LIVE_MAX_CONNECTION_MS: number;
export const LIVE_IDLE_STOP_MS: number;
export const LIVE_MAX_VIEWERS: number;

export function declaredNumber(raw: unknown, ctx: CameraCtx): number | null;
export function clamped(name: 'everySec' | 'keepEverySec' | 'keepDays' | 'maxMb', raw: unknown, ctx: CameraCtx): number;
export function cameraApplies(camera: unknown, config: Record<string, unknown> | undefined, server: Record<string, unknown> | undefined): boolean;
export function recordApplies(record: unknown, ctx: CameraCtx): boolean;
export function recordSettings(record: unknown, ctx?: CameraCtx): RecordSettings;
export type ParamLike = { default?: unknown; type?: string; min?: number; max?: number; pattern?: string; values?: unknown[]; [key: string]: unknown };
export function cameraArgs(argMap: unknown, params: Record<string, ParamLike> | undefined, config: Record<string, unknown>): Record<string, unknown>;
export function cameraKey(camera: { serverId: string; widgetType: string; args: Record<string, unknown> }): string;
