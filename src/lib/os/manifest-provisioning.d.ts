export const PROVISIONING_API: number;
export const STEP_KEYS: string[];
export const PLACEHOLDER_NAMES: Set<string>;
export const FILTERS: Set<string>;
export const RAW_SAFE_NAMES: Set<string>;
export const DANGEROUS_IN_SCRIPTS: Set<string>;
export const FILE_RE: RegExp;

export type TemplateToken =
  | { kind: 'text'; value: string }
  | { kind: 'value'; name: string; filter?: string }
  | { kind: 'open'; name: string }
  | { kind: 'inverted'; name: string }
  | { kind: 'close'; name: string };

export function parseTemplate(template: string): { ok: true; tokens: TemplateToken[] } | { ok: false; error: string };
export function validateTemplate(template: string, opts: { mode: 'script' | 'text'; label?: string }): string | null;
export function validateProvisioningSection(
  manifest: unknown,
  ctx?: { readFile?: (relPath: string) => string },
): string | null;
