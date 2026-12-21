/**
 * Turning an action's command template and the caller's parameters into a command to run.
 *
 * Every parameter value is validated against its declaration first, then inserted as ONE quoted
 * word: single quotes for POSIX shells, single quotes with doubled quotes for PowerShell. A value
 * therefore cannot add arguments, operators or a second command, whatever it contains.
 */
import type { ActionSpec } from '@/lib/widgets/runtime/spec';
import { ParamError, validateParamValues } from '@/lib/widgets/runtime/script-run';
import { getAdapter } from '@/lib/os/registry';
import type { PlatformId } from '@/lib/os/platforms';
import { commandFor as commandForPlatform } from '@/lib/widgets/runtime/legacy-keys';

export { ParamError };

const PLACEHOLDER_RE = /\{\{([a-z][a-zA-Z0-9_]*)\}\}/g;

/** POSIX shell: wrap in single quotes; a single quote becomes '\''. */
export function quoteSh(v: string): string {
  return `'${v.replace(/'/g, `'\\''`)}'`;
}

/**
 * PowerShell: single-quoted string, quotes doubled. PowerShell also treats the typographic single quotes
 * (U+2018, U+2019, U+201A, U+201B) as single quotes, so those are doubled too (same as script-run.js).
 */
export function quotePs(v: string): string {
  return `'${v.replace(/['‘’‚‛]/g, c => c + c)}'`;
}

/** Validate caller-supplied params against an action's declarations. Unknown params are rejected. */
export function validateParams(action: Pick<ActionSpec, 'params'>, input: unknown, platform?: PlatformId | null): Record<string, string> {
  return validateParamValues(action.params, input, platform ?? undefined);
}

/** Fill the placeholders of a command template with already-validated values, quoted for the platform. */
export function renderCommand(template: string, values: Record<string, string>, platform: PlatformId): string {
  const quote = getAdapter(platform).quote;
  return template.replace(PLACEHOLDER_RE, (_, name: string) => {
    if (!(name in values)) throw new ParamError(`Missing parameter: ${name}`);
    return quote(values[name]);
  });
}

/** The command an action runs on a platform (from its `commands` map, or the old linux/windows fields), or null. */
export function commandFor(action: Parameters<typeof commandForPlatform>[0], platform: PlatformId): string | null {
  return commandForPlatform(action, platform);
}
