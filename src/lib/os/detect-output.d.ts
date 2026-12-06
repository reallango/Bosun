/** Types for the canonical detection-output parser (src/lib/os/detect-output.js). */

export interface DetectedFields {
  os_type: string;
  os_version: string;
  os_codename: string;
  kernel_version: string;
  cpu_model: string;
  cpu_cores: number;
  total_ram_mb: number;
}

export const DEFAULTS: DetectedFields;
export function parseDetectOutput(text: unknown, defaults?: Partial<DetectedFields>): DetectedFields;
