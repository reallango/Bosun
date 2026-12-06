export const LEGACY_PLATFORM_IDS: readonly string[];
export const SUPPORT_COLUMNS: readonly string[];
export const SUPPORT_COLUMNS_SQL: string;
export function mergeScriptFiles(raw: object): { ok: true; files: Record<string, unknown> } | { ok: false; error: string };
export function legacyFileFields(files: object | undefined): Record<string, string>;
export function scriptFileFor(script: { files?: Record<string, string>; linux?: string; windows?: string } | null | undefined, platform: string): string | null;
export function mergeCommands(raw: object): { ok: true; commands: Record<string, unknown> } | { ok: false; error: string };
export interface ActionCommandAliases { windowsCommand?: string }
export interface CommandFields extends ActionCommandAliases { command: string }
export function withoutCommandFields<T extends object>(action: T): Omit<T, 'command' | 'commands' | keyof ActionCommandAliases>;
export function actionCommandFields(commands: object | null | undefined): { command: string; windowsCommand?: string };
export function collectorCommandFields(commands: object | null | undefined): { command: string; windowsCommand: string | null };
export function commandFor(action: { commands?: Record<string, string>; command?: string; windowsCommand?: string } | null | undefined, platform: string): string | null;
export function hasCommandFields(raw: Record<string, unknown>): boolean;
export function supportsFromColumns(columns: object | null | undefined): string[];
export function supportsOfRawWidget(raw: object): string[];
export function supportColumnValues(supports: string[] | undefined): number[];
export function legacyFamilyOf(id: string): 'posix' | 'powershell' | null;
export function isSupportsEntry(value: unknown): value is string;
export function supportsCovers(supports: string[] | null | undefined, platformId: string, family: string | null | undefined): boolean;
export function scriptForExport(script: object): Record<string, unknown>;
export function commandsForExport(holder: object): Record<string, unknown>;
export function specForExport(spec: object | null | undefined): Record<string, unknown> | null | undefined;
export function rawSpecUsesLevel26Keys(rawSpec: unknown): boolean;
