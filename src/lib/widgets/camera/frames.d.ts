export const MAX_FRAME_BYTES: number;
export const MAX_HEADER_BYTES: number;
export const HEADER_PREFIX: string;
export const IMAGE_TYPES: readonly string[];

export type FrameType = 'image/jpeg' | 'image/png' | 'image/webp';
export interface Frame { bytes: Buffer; type: string }

export function imageTypeOf(buf: Buffer): FrameType | null;
export function extensionOf(type: string): string | null;
export function frameHeader(length: number, type: string): Buffer;
export function frameHeaders(type: string): Record<string, string>;

export class FrameParser {
  constructor(opts?: { maxBytes?: number });
  maxBytes: number;
  buf: Buffer;
  stats: { frames: number; junk: number; badHeader: number; oversize: number; notImage: number; mismatch: number };
  reset(): void;
  push(chunk: Buffer | string): Frame[];
}
