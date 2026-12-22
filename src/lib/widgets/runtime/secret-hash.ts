/**
 * Secret handles in a hashed action parameter. An agent passes `secret:<name>` for a parameter that declares `hash`
 * (a VM login password), core resolves it through the `vm.cloud_init` sink, and the value is hashed exactly as a
 * typed password is. The handle stays in the audit and job records; the value never reaches the script, a log or a
 * response. A handle in any other parameter is left for the normal refusal.
 */
import type { TokenPayload } from '@/lib/auth/jwt';
import { SECRET_HANDLE_PREFIX } from '@/lib/secrets/generate';
import type { ResolvedSecret, SecretUseOptions } from '@/lib/secrets/store';
import type { ActionSpec, WidgetSpec } from './spec';

/** The sink that lets a widget action hash a password from a secret handle (a VM's cloud-init login). */
export const SECRET_HASH_SINK = 'vm.cloud_init';

export type SecretResolver = (ref: unknown, options: SecretUseOptions) => Promise<ResolvedSecret>;

export interface ResolveHashOptions {
  serverId: string;
  /** The action's id, used as the target when the parameters name no VM. */
  actionName: string;
  principal: TokenPayload;
  ip?: string;
  resolve: SecretResolver;
}

export interface ResolvedHashParams {
  /** The parameters with each handle replaced by its value; every other value is unchanged. */
  params: unknown;
  /** The values that were resolved, so a job log can hide them too. */
  values: string[];
}

function declaresHash(spec: unknown): boolean {
  return !!spec && typeof spec === 'object' && (spec as { hash?: unknown }).hash === 'sha512-crypt';
}

/**
 * The action parameters that feed a script parameter declaring `hash`: either the action parameter declares it itself,
 * or a variant maps it to that script parameter (`{ "password_hash": "param.password" }`). Only these may carry a
 * handle; a handle anywhere else is still refused.
 */
export function hashParamNames(
  action: Pick<ActionSpec, 'params' | 'variants'>,
  scripts: WidgetSpec['scripts'] | undefined,
): string[] {
  const names = new Set<string>();
  const params = action.params ?? {};
  for (const [name, spec] of Object.entries(params)) if (declaresHash(spec)) names.add(name);
  const addVariant = (scriptId: string, args: Record<string, string>): void => {
    const script = scripts?.[scriptId];
    if (!script) return;
    for (const [name, spec] of Object.entries(script.params ?? {})) {
      if (!declaresHash(spec)) continue;
      const path = args[name];
      if (path === undefined) {
        if (name in params) names.add(name);
      } else if (path.startsWith('param.')) {
        names.add(path.slice('param.'.length));
      }
    }
  };
  for (const variant of action.variants ?? []) {
    addVariant(variant.script, variant.args);
    if (variant.before) addVariant(variant.before.script, variant.before.args);
  }
  return Array.from(names);
}

/** The VM name the handle is used for, or the action name when the parameters do not name one. */
function targetOf(params: Record<string, unknown>, actionName: string): string {
  const name = params.name;
  return typeof name === 'string' && name.trim() ? name.trim() : actionName;
}

/**
 * Resolve a `secret:<name>` handle in each named parameter. The object passed in is not changed, so the caller keeps
 * the handle for the audit and job records. A refused resolve throws, so the action fails closed and the handle text
 * is never hashed as if it were a password.
 */
export async function resolveHashParamSecrets(
  params: unknown, names: readonly string[], options: ResolveHashOptions,
): Promise<ResolvedHashParams> {
  const given = params && typeof params === 'object' && !Array.isArray(params) ? params as Record<string, unknown> : {};
  const target = targetOf(given, options.actionName);
  const values: string[] = [];
  let out = given;
  for (const name of names) {
    const value = given[name];
    if (typeof value !== 'string' || !value.startsWith(SECRET_HANDLE_PREFIX)) continue;
    const resolved = await options.resolve(value, {
      sink: SECRET_HASH_SINK, serverId: options.serverId, target, principal: options.principal, ip: options.ip,
    });
    if (out === given) out = { ...given };
    out[name] = resolved.value;
    values.push(resolved.value);
  }
  return { params: out, values };
}
