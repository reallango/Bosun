/**
 * The secret MCP tools: generate/store, list and delete. They never return a value; an AI gets a handle
 * (`secret:<name>`) and passes it to an approved sink such as `display_type`'s `secret` argument.
 */
import type { TokenPayload } from '@/lib/auth/jwt';
import type { CatalogTool, ToolResult } from '@/lib/mcp/types';
import { errorResult, textResult } from '@/lib/mcp/format';
import { principalInfo, createSecret, listSecrets, deleteSecret, SECRET_DEFAULT_CHARSET } from './store';
import { SECRET_DEFAULT_LENGTH, SECRET_MAX_LENGTH, SECRET_MIN_LENGTH, SecretError, secretHandle } from './generate';

export interface SecretToolContext { auth: TokenPayload; ip?: string }

/** The calls the tools make; injectable so the no-value rule is unit-testable. */
export interface SecretToolDeps {
  create: typeof createSecret;
  list: typeof listSecrets;
  remove: typeof deleteSecret;
}

const defaultDeps: SecretToolDeps = { create: createSecret, list: listSecrets, remove: deleteSecret };

export function secretTools(): CatalogTool[] {
  return [
    {
      kind: 'core', coreName: 'secret_generate', name: 'secret_generate',
      title: 'Secrets: create',
      description: 'Create a secret and get a handle (secret:<name>) that approved tools can use without the value ever appearing in this conversation. '
        + 'The value is generated with crypto.randomInt and always contains upper case, lower case and a digit (and a symbol unless charset is "alnum"). '
        + 'The value is never returned; use the handle as the "secret" argument of display_type. '
        + 'By default only the principal that created it may use it. An API key must pass server_id: a secret an API key can use is always limited to one server.',
      inputSchema: {
        type: 'object',
        properties: {
          name: { type: 'string', pattern: '^[a-z0-9][a-z0-9._/-]{0,119}$', description: 'Stable name, e.g. vm/test-win11/bosun-test.' },
          server_id: { type: 'string', minLength: 1, maxLength: 128, description: 'Limit the secret to this server. Required for an API key to be able to use it.' },
          length: { type: 'integer', minimum: SECRET_MIN_LENGTH, maximum: SECRET_MAX_LENGTH, description: `Value length (default ${SECRET_DEFAULT_LENGTH}).` },
          charset: { type: 'string', enum: ['alnum', 'alnum_symbols'], description: `Characters to draw from (default ${SECRET_DEFAULT_CHARSET}).` },
          description: { type: 'string', maxLength: 500, description: 'What the secret is for.' },
          max_uses: { type: 'integer', minimum: 1, maximum: 100000, description: 'Refuse the secret after this many successful uses.' },
          notify_on_use: { type: 'boolean', description: 'Send a bell notification to the creator on every use.' },
          expires_in_hours: { type: 'integer', minimum: 1, maximum: 8760, description: 'Delete the secret automatically after this many hours (1..8760). Omit for no expiry.' },
        },
        required: ['name'],
        additionalProperties: false,
      },
      annotations: { readOnlyHint: false, openWorldHint: false },
      routes: ['POST secrets'],
    },
    {
      kind: 'core', coreName: 'secret_list', name: 'secret_list',
      title: 'Secrets: list',
      description: 'Names, descriptions, server scope, use policy and timestamps of the secrets you may see. Values are never returned.',
      inputSchema: { type: 'object', properties: {}, additionalProperties: false },
      annotations: { readOnlyHint: true, openWorldHint: false },
      routes: ['GET secrets'],
    },
    {
      kind: 'core', coreName: 'secret_delete', name: 'secret_delete',
      title: 'Secrets: delete',
      description: 'Delete a secret you created (needs Generate and use secrets), or any secret with Manage and reveal secrets. Send confirm: true.',
      inputSchema: {
        type: 'object',
        properties: {
          name: { type: 'string', minLength: 1, maxLength: 127, description: 'The secret name or handle (secret:<name>).' },
          confirm: { type: 'boolean', description: 'Must be true.' },
        },
        required: ['name'],
        additionalProperties: false,
      },
      annotations: { readOnlyHint: false, destructiveHint: true, openWorldHint: false },
      routes: ['DELETE secrets/[...name]'],
    },
  ];
}

function requiredString(args: Record<string, unknown>, name: string): string {
  const v = args[name];
  if (typeof v !== 'string' || !v.trim()) throw new SecretError(`${name} is required`);
  return v.trim();
}

function intArg(args: Record<string, unknown>, name: string, min: number, max: number): number | undefined {
  const raw = args[name];
  if (raw === undefined || raw === null || raw === '') return undefined;
  const n = Number(raw);
  if (!Number.isInteger(n) || n < min || n > max) throw new SecretError(`${name} must be a whole number from ${min} to ${max}`);
  return n;
}

export async function callSecretTool(ctx: SecretToolContext, tool: CatalogTool, args: Record<string, unknown>, deps: SecretToolDeps = defaultDeps): Promise<ToolResult> {
  try {
    switch (tool.coreName) {
      case 'secret_generate': {
        const name = requiredString(args, 'name');
        const serverId = typeof args.server_id === 'string' && args.server_id.trim() ? args.server_id.trim() : undefined;
        if (!serverId && principalInfo(ctx.auth).type === 'api_key') {
          return errorResult('server_id is required: an API key can only use a secret that is limited to one server.');
        }
        const meta = await deps.create({
          principal: ctx.auth, ip: ctx.ip, name, serverId,
          length: intArg(args, 'length', SECRET_MIN_LENGTH, SECRET_MAX_LENGTH),
          charset: args.charset === undefined ? undefined : args.charset,
          description: args.description,
          maxUses: intArg(args, 'max_uses', 1, 100000),
          notifyOnUse: args.notify_on_use === true,
          expiresInHours: intArg(args, 'expires_in_hours', 1, 8760),
        });
        const handle = secretHandle(meta.name);
        return textResult(
          `Created secret ${meta.name} (handle ${handle}, ${meta.length} characters). The value is never shown; pass the handle as the "secret" argument of display_type.`,
          { handle, name: meta.name, length: meta.length },
        );
      }
      case 'secret_list': {
        const secrets = await deps.list(ctx.auth);
        const lines = secrets.map(s => {
          const where = s.server_id ? `server ${s.server_id}` : 'any server';
          const policy = s.use_by === 'creator' ? 'creator only' : 'any principal with permission';
          const cap = s.max_uses === null ? '' : `, ${s.use_count}/${s.max_uses} uses`;
          const expires = s.expires_at ? `, expires ${s.expires_at}` : '';
          return `  ${s.name}  ${where}  ${policy}${cap}${expires}  ${s.length ?? '?'} chars${s.description ? `  ${s.description}` : ''}`;
        });
        return textResult(lines.length ? lines.join('\n') : 'No secrets you may see.', { secrets });
      }
      case 'secret_delete': {
        if (args.confirm !== true) return errorResult('Confirmation required: send confirm: true to delete the secret.');
        const meta = await deps.remove(requiredString(args, 'name'), ctx.auth, ctx.ip);
        return textResult(`Deleted secret ${meta.name}.`, { deleted: meta.name });
      }
      default:
        return errorResult(`Unknown secret tool: ${tool.name}`);
    }
  } catch (err) {
    return errorResult(err instanceof Error ? err.message : String(err));
  }
}
