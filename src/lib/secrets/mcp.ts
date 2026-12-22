/**
 * The secret MCP tools: generate/store, list, show the caller's groups, change expiry, share and delete. They never
 * return a value; an AI gets a handle (`secret:<name>`) and passes it to an approved sink such as `display_type`'s
 * `secret` argument or the VM widget's create action password.
 */
import type { TokenPayload } from '@/lib/auth/jwt';
import type { CatalogTool, ToolResult } from '@/lib/mcp/types';
import { errorResult, textResult } from '@/lib/mcp/format';
import {
  principalInfo, createSecret, listSecrets, listMyGroupSharing, deleteSecret, deleteSecretsByInstance, updateSecretExpiry,
  setSecretGroupShare, SECRET_DEFAULT_CHARSET, SECRET_INSTANCE_PATTERN,
} from './store';
import { listMyStandingGrants } from './standing';
import { SECRET_DEFAULT_LENGTH, SECRET_MAX_LENGTH, SECRET_MIN_LENGTH, SecretError, secretHandle } from './generate';

export interface SecretToolContext { auth: TokenPayload; ip?: string }

/** The calls the tools make; injectable so the no-value rule is unit-testable. */
export interface SecretToolDeps {
  create: typeof createSecret;
  list: typeof listSecrets;
  listMyGroups: typeof listMyGroupSharing;
  update: typeof updateSecretExpiry;
  remove: typeof deleteSecret;
  removeInstance: typeof deleteSecretsByInstance;
  share: typeof setSecretGroupShare;
  listStandingGrants: typeof listMyStandingGrants;
}

const defaultDeps: SecretToolDeps = {
  create: createSecret, list: listSecrets, listMyGroups: listMyGroupSharing, update: updateSecretExpiry,
  remove: deleteSecret, removeInstance: deleteSecretsByInstance, share: setSecretGroupShare, listStandingGrants: listMyStandingGrants,
};

export function secretTools(): CatalogTool[] {
  return [
    {
      kind: 'core', coreName: 'secret_generate', name: 'secret_generate',
      title: 'Secrets: create',
      description: 'Create a secret and get a handle (secret:<name>) that approved tools can use without the value ever appearing in this conversation. '
        + 'The value is generated with crypto.randomInt and always contains upper case, lower case and a digit (and a symbol unless charset is "alnum"). '
        + 'The value is never returned; use the handle as the "secret" argument of display_type, or as the password of a VM created by the Virtual Machines widget. '
        + 'By default only the principal that created it may use it. An API key must pass server_id for every sink except server_provision (server.login), which may use a server-less secret or a server-limited secret for a new host when the caller can use secrets on that secret\'s server; a secret an API key can use elsewhere is always limited to one server. '
        + 'Pass use_group to share it with one permission group instead: every member of the group may use it, on the same terms as the creator, and needs server_id. '
        + 'An API key can share a secret only with a group it belongs to. '
        + 'Pass instance to label it with a test-lab instance id: the label never changes who may use the secret, and secret_delete_instance removes every secret of one instance in a single call.',
      inputSchema: {
        type: 'object',
        properties: {
          name: { type: 'string', pattern: '^[a-z0-9][a-z0-9._/-]{0,119}$', description: 'Stable name, e.g. vm/test-win11/bosun-test.' },
          server_id: { type: 'string', minLength: 1, maxLength: 128, description: 'Limit the secret to this server. Required for an API key to be able to use it, and to share it with a group.' },
          use_group: { type: 'string', minLength: 1, maxLength: 200, description: 'Share the secret with this permission group (name or id). Implies group sharing and needs server_id. An API key can share only with a group it belongs to.' },
          instance: { type: 'string', pattern: SECRET_INSTANCE_PATTERN, minLength: 1, maxLength: 64, description: 'Label the secret with a test-lab instance id (lower-case letters, digits, dot, underscore or dash, 1..64). A label only: it never changes who may use the secret.' },
          length: { type: 'integer', minimum: SECRET_MIN_LENGTH, maximum: SECRET_MAX_LENGTH, description: `Value length (default ${SECRET_DEFAULT_LENGTH}).` },
          charset: { type: 'string', enum: ['alnum', 'alnum_symbols'], description: `Characters to draw from (default ${SECRET_DEFAULT_CHARSET}).` },
          description: { type: 'string', maxLength: 500, description: 'What the secret is for.' },
          max_uses: { type: 'integer', minimum: 1, maximum: 100000, description: 'Refuse the secret after this many successful uses.' },
          notify_on_use: { type: 'boolean', description: 'Send a bell notification to the creator on every use.' },
          expires_in_hours: { type: 'integer', minimum: 1, maximum: 8760, description: 'Expire the secret after this many hours (1..8760). It is refused at use at once, then kept for a 7-day grace period before deletion. Omit for no expiry.' },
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
      description: 'Names, descriptions, server scope, use policy, instance label, expiry state and timestamps of the secrets you may see. Values are never returned. '
        + 'Pass instance to list only the secrets labelled with that test-lab instance id.',
      inputSchema: {
        type: 'object',
        properties: {
          instance: { type: 'string', pattern: SECRET_INSTANCE_PATTERN, minLength: 1, maxLength: 64, description: 'List only the secrets labelled with this instance id.' },
        },
        additionalProperties: false,
      },
      annotations: { readOnlyHint: true, openWorldHint: false },
      routes: ['GET secrets'],
    },
    {
      kind: 'core', coreName: 'secret_groups', name: 'secret_groups',
      title: 'Secrets: my groups',
      description: 'The permission groups you belong to, and the group-shared secrets you can use through them (names and metadata only, never values). Use a group name with secret_generate\'s use_group or secret_share.',
      inputSchema: { type: 'object', properties: {}, additionalProperties: false },
      annotations: { readOnlyHint: true, openWorldHint: false },
      routes: ['GET secret-groups'],
    },
    {
      kind: 'core', coreName: 'secret_update', name: 'secret_update',
      title: 'Secrets: change expiry',
      description: 'Change when a secret expires. You may change a secret you created (needs Generate and use secrets), or any secret with Manage and reveal secrets. '
        + 'Send expires_in_hours from 1 to 8760, or null to remove the expiry. Extending or removing it during the 7-day grace period restores the secret.',
      inputSchema: {
        type: 'object',
        properties: {
          name: { type: 'string', minLength: 1, maxLength: 127, description: 'The secret name or handle (secret:<name>).' },
          expires_in_hours: {
            type: ['integer', 'null'], minimum: 1, maximum: 8760,
            description: 'Hours from now (1..8760), or null to remove the expiry.',
          },
        },
        required: ['name', 'expires_in_hours'],
        additionalProperties: false,
      },
      annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: false },
      routes: ['PATCH secrets/[...name]'],
    },
    {
      kind: 'core', coreName: 'secret_share', name: 'secret_share',
      title: 'Secrets: share with a group',
      description: 'Share a secret with one permission group, or stop sharing it. Send group: "<name or id>" to share, or null to stop sharing. '
        + 'Every member of the group may then use the secret, on the same terms as its creator. The secret must be limited to a server. '
        + 'You may share a secret you created (needs Generate and use secrets), or any secret with Manage and reveal secrets. '
        + 'An API key can share a secret only with a group it belongs to. The value is never returned.',
      inputSchema: {
        type: 'object',
        properties: {
          name: { type: 'string', minLength: 1, maxLength: 127, description: 'The secret name or handle (secret:<name>).' },
          group: { type: ['string', 'null'], minLength: 1, maxLength: 200, description: 'A permission group name or id, or null to stop sharing.' },
        },
        required: ['name', 'group'],
        additionalProperties: false,
      },
      annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: false },
      routes: ['PATCH secrets/[...name]'],
    },
    {
      kind: 'core', coreName: 'secret_standing_grants_list', name: 'secret_standing_grants_list',
      title: 'Secrets: my standing grants',
      description: 'The standing grants you may rely on. A person with Full access sets one up in advance for a permission group: '
        + 'the group may use a grant-only sink (such as terminal.send) for secrets whose name matches the pattern, on the optional server, until the expiry. '
        + 'Only grants for groups you belong to are listed. Read-only: only a signed-in person with Full access can create or delete one.',
      inputSchema: { type: 'object', properties: {}, additionalProperties: false },
      annotations: { readOnlyHint: true, openWorldHint: false },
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
    {
      kind: 'core', coreName: 'secret_delete_instance', name: 'secret_delete_instance',
      title: 'Secrets: delete an instance\'s secrets',
      description: 'Delete every secret labelled with one test-lab instance id in a single call, for teardown. '
        + 'The usual rule applies to each secret: you may delete one you created (needs Generate and use secrets), or any secret with Manage and reveal secrets. '
        + 'A secret you may not delete is left in place and only counted. The answer reports how many were deleted and how many were skipped; it never lists a secret you may not see. '
        + 'The instance id is required, so this never deletes every secret. Send confirm: true.',
      inputSchema: {
        type: 'object',
        properties: {
          instance: { type: 'string', pattern: SECRET_INSTANCE_PATTERN, minLength: 1, maxLength: 64, description: 'The instance label whose secrets to delete. Required.' },
          confirm: { type: 'boolean', description: 'Must be true.' },
        },
        required: ['instance'],
        additionalProperties: false,
      },
      annotations: { readOnlyHint: false, destructiveHint: true, openWorldHint: false },
      routes: ['DELETE secrets'],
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
          useGroup: typeof args.use_group === 'string' && args.use_group.trim() ? args.use_group.trim() : undefined,
          instance: args.instance,
          length: intArg(args, 'length', SECRET_MIN_LENGTH, SECRET_MAX_LENGTH),
          charset: args.charset === undefined ? undefined : args.charset,
          description: args.description,
          maxUses: intArg(args, 'max_uses', 1, 100000),
          notifyOnUse: args.notify_on_use === true,
          expiresInHours: intArg(args, 'expires_in_hours', 1, 8760),
        });
        const handle = secretHandle(meta.name);
        return textResult(
          `Created secret ${meta.name} (handle ${handle}, ${meta.length} characters). The value is never shown; pass the handle as the "secret" argument of display_type, or as the password of a VM created by the Virtual Machines widget.`,
          { handle, name: meta.name, length: meta.length },
        );
      }
      case 'secret_list': {
        const instance = typeof args.instance === 'string' && args.instance.trim() ? args.instance.trim() : undefined;
        const secrets = await deps.list(ctx.auth, { instance });
        const lines = secrets.map(s => {
          const where = s.server_id ? `server ${s.server_id}` : 'any server';
          const policy = s.use_by === 'creator' ? 'creator only'
            : s.use_by === 'group' ? `group ${s.use_group?.name ?? s.use_group?.id ?? '(deleted)'}`
              : 'any principal with permission';
          const cap = s.max_uses === null ? '' : `, ${s.use_count}/${s.max_uses} uses`;
          const expires = !s.expires_at ? '' : s.expired
            ? `, expired ${s.expires_at}, deleted after ${s.purge_at}`
            : `, expires ${s.expires_at}`;
          const label = s.instance ? `, instance ${s.instance}` : '';
          return `  ${s.name}  ${where}  ${policy}${cap}${expires}${label}  ${s.length ?? '?'} chars${s.description ? `  ${s.description}` : ''}`;
        });
        return textResult(lines.length ? lines.join('\n') : 'No secrets you may see.', { secrets });
      }
      case 'secret_groups': {
        const data = await deps.listMyGroups(ctx.auth);
        const groupLines = data.groups.map(g => `  ${g.name}${g.description ? `  ${g.description}` : ''}`);
        const secretLines = data.secrets.map(s => {
          const cap = s.max_uses === null ? '' : `  ${s.use_count}/${s.max_uses} uses`;
          const expires = s.expires_at ? `  expires ${s.expires_at}` : '';
          const server = s.server_id ? `  server ${s.server_id}` : '';
          return `  ${s.name}  via ${s.available_via.name}${server}${cap}${expires}`;
        });
        return textResult([
          groupLines.length ? `Groups you belong to:\n${groupLines.join('\n')}` : 'You do not belong to any permission group.',
          secretLines.length ? `Group-shared secrets you can use:\n${secretLines.join('\n')}` : 'No group-shared secrets you can use.',
        ].join('\n'), { groups: data.groups, secrets: data.secrets });
      }
      case 'secret_update': {
        const name = requiredString(args, 'name');
        if (!Object.prototype.hasOwnProperty.call(args, 'expires_in_hours')) {
          return errorResult('expires_in_hours is required: a whole number from 1 to 8760, or null to remove the expiry.');
        }
        let expiresInHours: number | null;
        if (args.expires_in_hours === null) {
          expiresInHours = null;
        } else {
          const parsed = intArg(args, 'expires_in_hours', 1, 8760);
          if (parsed === undefined) return errorResult('expires_in_hours must be a whole number from 1 to 8760, or null to remove the expiry.');
          expiresInHours = parsed;
        }
        const meta = await deps.update(name, expiresInHours, ctx.auth, ctx.ip);
        const state = meta.expires_at ? `expires ${meta.expires_at}` : 'no expiry';
        return textResult(`Updated expiry for secret ${meta.name}: ${state}.`, {
          name: meta.name, expires_at: meta.expires_at, expired: meta.expired, purge_at: meta.purge_at,
        });
      }
      case 'secret_share': {
        const name = requiredString(args, 'name');
        if (!Object.prototype.hasOwnProperty.call(args, 'group')) {
          return errorResult('group is required: a permission group name or id, or null to stop sharing.');
        }
        let group: string | null;
        if (args.group === null) {
          group = null;
        } else if (typeof args.group === 'string' && args.group.trim()) {
          group = args.group.trim();
        } else {
          return errorResult('group must be a permission group name or id, or null to stop sharing.');
        }
        const meta = await deps.share(name, group, ctx.auth, ctx.ip);
        const text = group === null
          ? `Stopped sharing secret ${meta.name}. Only its creator may use it now.`
          : `Shared secret ${meta.name} with the group ${meta.use_group?.name ?? group}.`;
        return textResult(text, { name: meta.name, use_by: meta.use_by, use_group: meta.use_group });
      }
      case 'secret_standing_grants_list': {
        const grants = await deps.listStandingGrants(ctx.auth);
        const lines = grants.map(g => {
          const server = g.server_id ? `server ${g.server_id}` : 'any server';
          return `  ${g.group_name ?? g.group_id}  ${g.sink}  ${g.name_pattern}  ${server}  expires ${g.expires_at}`;
        });
        return textResult(
          lines.length
            ? `Standing grants you may use:\n${lines.join('\n')}`
            : 'No standing grants for your groups. A person with Full access can add one in Settings → Secrets.',
          { grants },
        );
      }
      case 'secret_delete': {
        if (args.confirm !== true) return errorResult('Confirmation required: send confirm: true to delete the secret.');
        const meta = await deps.remove(requiredString(args, 'name'), ctx.auth, ctx.ip);
        return textResult(`Deleted secret ${meta.name}.`, { deleted: meta.name });
      }
      case 'secret_delete_instance': {
        if (args.confirm !== true) return errorResult('Confirmation required: send confirm: true to delete every secret of the instance.');
        const result = await deps.removeInstance(requiredString(args, 'instance'), ctx.auth, ctx.ip);
        const skipped = result.skipped
          ? ` ${result.skipped} secret(s) were left in place because you may not delete them.`
          : '';
        return textResult(
          `Deleted ${result.deleted} secret(s) labelled ${result.instance}.${skipped}`,
          { instance: result.instance, deleted: result.deleted, skipped: result.skipped },
        );
      }
      default:
        return errorResult(`Unknown secret tool: ${tool.name}`);
    }
  } catch (err) {
    return errorResult(err instanceof Error ? err.message : String(err));
  }
}
