export const PLATFORM_ID_RE: RegExp;
export function isPlatformId(value: unknown): boolean;
export function familyOf(platform: string | null | undefined): 'posix' | 'powershell' | null;
export function scriptExtensionFor(platform: string): '.sh' | '.ps1' | null;
export function quotingDialect(platform: string): 'posix' | 'powershell';
