/**
 * OpenAPI 3.0 description of the Bosun API surface that scripts and AI agents use: the fixed
 * endpoints plus one operation per installed package widget action and data source, generated
 * from the widgets' specs so it always matches what is installed. Pure.
 */
import type { ParamSpec, WidgetSpec } from '@/lib/widgets/runtime/spec';
import { CATALOG } from '@/lib/permissions/catalog';
import { INSTANCE_ID_PATTERN } from '@/lib/audit/instance';
import { targetLabel } from '@/lib/widgets/runtime/resources';
import { FILES_PERMISSIONS } from '@/lib/transfer/files-package';

export interface OpenApiWidget {
  type: string;
  packageId: string;
  displayName: string;
  spec: WidgetSpec;
  /** Permission label by id, for descriptions. */
  permissionLabels: Record<string, string>;
}

type Json = Record<string, unknown>;

const serverIdParam = { name: 'serverId', in: 'path', required: true, schema: { type: 'string' }, description: 'Server id (GET /api/servers)' };

function paramSchema(p: ParamSpec): Json {
  if (p.type === 'text') return { type: 'string', maxLength: p.maxLength, ...(p.description ? { description: p.description } : {}) };
  if (p.type === 'boolean') return { type: 'boolean', ...(p.description ? { description: p.description } : {}) };
  if (p.type === 'number') return { type: p.integer ? 'integer' : 'number', minimum: p.min, maximum: p.max, ...(p.description ? { description: p.description } : {}) };
  const pattern = typeof p.pattern === 'string' ? p.pattern : p.pattern?.default;
  return {
    type: 'string', maxLength: p.maxLength,
    ...(pattern ? { pattern } : {}),
    ...(p.values ? { enum: p.values } : {}),
    ...(p.description ? { description: p.description } : {}),
  };
}

const errorResponses: Json = {
  '400': { description: 'Invalid request (bad parameters, or confirmation missing)' },
  '401': { description: 'Missing or invalid API key' },
  '403': { description: 'The API key lacks the required permission' },
  '404': { description: 'Unknown server, widget or action' },
  '409': { description: 'Not available for this host (for example Windows), or refused by a busy guard: HOST_BUSY (a package says the host is busy) or HOST_BUSY_UNKNOWN (a guard could not tell)' },
  '429': { description: 'Rate limited' },
};

export function buildOpenApi(widgets: OpenApiWidget[], serverUrl = '/'): Json {
  const paths: Json = {
    '/api/servers': {
      get: { operationId: 'listServers', summary: 'List servers', tags: ['Servers'], responses: { '200': { description: 'Servers' }, '401': errorResponses['401'] } },
      post: {
        operationId: 'createServer', summary: 'Add a server', tags: ['Servers'],
        description: 'Add a server that is already reachable over SSH (its key or login). Needs the "Provision and add servers" permission (Full access has it by default, and a permission group can grant it to one automation). It does not allow changing a server afterwards; it also lets the holder delete only the servers it added itself, and nothing else.',
        requestBody: { required: true, content: { 'application/json': { schema: {
          type: 'object', required: ['name', 'hostname', 'ssh_user'], properties: {
            name: { type: 'string', maxLength: 100 }, hostname: { type: 'string', maxLength: 255 },
            ssh_port: { type: 'integer', minimum: 1, maximum: 65535 }, ssh_user: { type: 'string' },
            ssh_key_id: { type: 'string' }, shell_user: { type: 'string' }, shell_key_id: { type: 'string' },
            platform: { type: 'string' }, notes: { type: 'string' }, tags: { type: 'array', items: { type: 'string' } },
            mac_address: { type: 'string' }, mac_address_alt: { type: 'string' }, host_key_fingerprint: { type: 'string' },
          },
        } } } },
        responses: { '201': { description: 'The new server: { id, name, hostname }' }, ...errorResponses },
        'x-bosun-permission': 'servers.provision',
      },
    },
    '/api/servers/provision': {
      post: {
        operationId: 'provisionServer', summary: 'Provision a host and install Bosun keys', tags: ['Servers'],
        description: 'Creates the service and non-admin accounts and installs Bosun keys using the host\'s administrator login, given as `admin_password` or as `admin_password_secret` (a secret handle). Needs the "Provision and add servers" permission (Full access has it by default). Re-provisioning an existing `server_id` also needs the caller to see that server. It does not add the server: call POST /api/servers with the returned key ids.',
        requestBody: { required: true, content: { 'application/json': { schema: {
          type: 'object', properties: {
            hostname: { type: 'string' }, port: { type: 'integer', minimum: 1, maximum: 65535 },
            admin_username: { type: 'string' }, admin_password: { type: 'string' }, admin_password_secret: { type: 'string' },
            platform: { type: 'string' }, service_account: { type: 'string' }, shell_account: { type: 'string' },
            server_id: { type: 'string' }, instance_id: { type: 'string', pattern: INSTANCE_ID_PATTERN },
          },
        } } } },
        responses: { '200': { description: 'Steps, the new key ids and the host key' }, ...errorResponses },
        'x-bosun-permission': 'servers.provision',
      },
    },
    '/api/servers/provision/keys': {
      post: {
        operationId: 'cleanProvisionKeys', summary: 'Inspect and clean leftover Bosun keys on a host', tags: ['Servers'],
        description: 'Lists keys that look like an earlier Bosun\'s and removes the chosen ones by fingerprint, never the host\'s own key. Needs the "Provision and add servers" permission (Full access has it by default).',
        requestBody: { required: true, content: { 'application/json': { schema: {
          type: 'object', required: ['hostname', 'admin_username', 'admin_password', 'keep_key_id', 'fingerprints'], properties: {
            hostname: { type: 'string' }, port: { type: 'integer', minimum: 1, maximum: 65535 },
            admin_username: { type: 'string' }, admin_password: { type: 'string' }, platform: { type: 'string' },
            service_account: { type: 'string' }, keep_key_id: { type: 'string' },
            fingerprints: { type: 'array', items: { type: 'string' }, maxItems: 50 },
          },
        } } } },
        responses: { '200': { description: 'Removed count and the remaining keys' }, ...errorResponses },
        'x-bosun-permission': 'servers.provision',
      },
    },
    '/api/os-packages': {
      get: { operationId: 'listOsPackages', summary: 'List installed OS packages', tags: ['Servers'], description: 'The platform ids a server may use, with their labels and manifest hints. Holds no secrets.', responses: { '200': { description: 'os packages: [{ id, name, label, icon, family, version }]' }, '401': errorResponses['401'] } },
    },
    '/api/servers/{serverId}/exec': {
      post: {
        operationId: 'execAsServiceAccount', summary: 'Run a command as the privileged service account', tags: ['Commands'],
        description: 'Needs the `exec.service` permission (Full access by default).',
        parameters: [serverIdParam],
        requestBody: { required: true, content: { 'application/json': { schema: { type: 'object', required: ['command'], properties: { command: { type: 'string', maxLength: 4000 } } } } } },
        responses: { '200': { description: 'Output and exit code' }, ...errorResponses },
        'x-bosun-permission': 'exec.service',
      },
    },
    '/api/servers/{serverId}/shell/exec': {
      post: {
        operationId: 'execAsShellAccount', summary: 'Run a command as the non-admin shell account', tags: ['Commands'],
        description: 'API keys only. The account has no sudo and no Docker access. Needs the `shell.user` permission.',
        parameters: [serverIdParam],
        requestBody: { required: true, content: { 'application/json': { schema: { type: 'object', required: ['command'], properties: { command: { type: 'string', maxLength: 4000 } } } } } },
        responses: { '200': { description: 'Output and exit code' }, ...errorResponses },
        'x-bosun-permission': 'shell.user',
      },
    },
    '/api/servers/{serverId}/terminal': {
      post: {
        operationId: 'createTerminalToken', summary: 'Get a single-use token for an API terminal WebSocket', tags: ['Terminal'],
        description: 'Connect to `/ws/api-terminal?token=...` within the token lifetime. `target: host` needs `shell.user` and opens the non-admin account of the host. Terminals that a widget package offers are opened through the terminal action of that widget (see its own operations).',
        parameters: [serverIdParam],
        requestBody: { required: true, content: { 'application/json': { schema: { type: 'object', required: ['target'], properties: { target: { type: 'string', enum: ['host'] } } } } } },
        responses: { '200': { description: 'Token and WebSocket path' }, ...errorResponses },
      },
    },
    '/api/secrets': {
      get: {
        operationId: 'listSecrets', summary: 'List secret handles', tags: ['Secrets'],
        description: 'Names, descriptions, server scope, use policy, expiry state and timestamps of the secrets the caller may see. A secret shared with a permission group reports `use_by: "group"` and `use_group: { id, name }`. Expired secrets are kept for a 7-day grace period and carry `expired: true` and `purge_at`. Values are never returned. Needs the `secrets.use` or `secrets.manage` permission for the secret\'s scope.',
        responses: { '200': { description: 'secrets: [{ name, description, server_id, created_by, allowed_sinks, use_by, use_group, max_uses, use_count, notify_on_use, expires_at, expired, purge_at, created_at, updated_at, last_used_at, length }]' }, ...errorResponses },
      },
      post: {
        operationId: 'createSecret', summary: 'Create a secret and get a handle', tags: ['Secrets'],
        description: 'Generates a value (no `value`) or stores one entered by a person, encrypted with the master key, and returns only `{ handle, name, length }`. A value is never returned by any API-key or MCP path. An API key that supplies `value` needs the `secrets.import` permission for the secret\'s scope in addition to `secrets.use`; a signed-in user needs only `secrets.use`. `use_by: "any_with_permission"` lets other principals (including API keys) use the secret and requires `server_id`; the default `creator` binds it to the caller. Only a signed-in user may set `any_with_permission`. `use_group` (a permission group name or id) shares the secret with that one group instead, and also requires `server_id`; every member of the group may then use it on the same terms as the creator. An API key can share a secret only with a group it belongs to. `expires_in_hours` (1..8760) sets an expiry; an expired secret is refused at once and kept for a 7-day grace period before it is purged.',
        requestBody: { required: true, content: { 'application/json': { schema: {
          type: 'object', required: ['name'], additionalProperties: false, properties: {
            name: { type: 'string', pattern: '^[a-z0-9][a-z0-9._/-]{0,119}$' },
            server_id: { type: 'string', description: 'Limit the secret to this server. Required when an API key may use it.' },
            value: { type: 'string', maxLength: 2000, description: 'A value entered by a person. Omit it to generate one. An API key needs the secrets.import permission to supply it.' },
            length: { type: 'integer', minimum: 12, maximum: 128, description: 'Generated value length (default 20).' },
            charset: { type: 'string', enum: ['alnum', 'alnum_symbols'], description: 'Generated value charset (default alnum_symbols).' },
            description: { type: 'string', maxLength: 500 },
            use_by: { type: 'string', enum: ['creator', 'any_with_permission', 'group'], description: 'Who may use it (default creator). "group" needs use_group.' },
            use_group: { type: 'string', minLength: 1, maxLength: 200, description: 'Share with this permission group (name or id). Implies group sharing and needs server_id.' },
            max_uses: { type: 'integer', minimum: 1, maximum: 100000 },
            notify_on_use: { type: 'boolean' },
            expires_in_hours: { type: 'integer', minimum: 1, maximum: 8760, description: 'Expire after this many hours; omit for no expiry. Expired secrets are kept for a 7-day grace period.' },
          },
        } } } },
        responses: { '201': { description: 'handle, name, length (never the value)' }, ...errorResponses },
        'x-bosun-permission': 'secrets.use',
      },
    },
    '/api/secrets/{name}': {
      patch: {
        operationId: 'updateSecretExpiry', summary: 'Change a secret expiry or its group sharing', tags: ['Secrets'],
        description: 'The principal that created the secret may change it with `secrets.use` for its scope; anyone else needs `secrets.manage`. Send `expires_in_hours` from 1 to 8760 to set a new expiry counted from now, or `null` to remove it; works before expiry and during the 7-day grace period (restore). Or send `use_group` with a permission group name or id to share the secret with that one group, and `use_group: null` to stop sharing: every member of the group may then use it on the same terms as the creator, the secret must be limited to a server, and an API key can share only with a group it belongs to. Audited as `secret.update`.',
        parameters: [{ name: 'name', in: 'path', required: true, schema: { type: 'string' }, description: 'Secret name or handle. A name may contain slashes, URL-encoded per segment.' }],
        requestBody: { required: true, content: { 'application/json': { schema: {
          type: 'object', additionalProperties: false, properties: {
            expires_in_hours: { anyOf: [{ type: 'integer', minimum: 1, maximum: 8760 }, { type: 'null' }], description: 'Hours from now, or null to remove the expiry.' },
            use_group: { anyOf: [{ type: 'string', minLength: 1, maxLength: 200 }, { type: 'null' }], description: 'A permission group name or id to share with, or null to stop sharing.' },
          },
        } } } },
        responses: { '200': { description: 'secret metadata including expires_at, expired, purge_at, use_by and use_group (never the value)' }, ...errorResponses },
        'x-bosun-permission': 'secrets.manage',
      },
      delete: {
        operationId: 'deleteSecret', summary: 'Delete a secret', tags: ['Secrets'],
        description: 'The principal that created the secret may delete it with `secrets.use` for its scope; anyone else needs `secrets.manage`. Send `{ "confirm": true }`.',
        parameters: [{ name: 'name', in: 'path', required: true, schema: { type: 'string' }, description: 'Secret name or handle. A name may contain slashes, URL-encoded per segment.' }],
        requestBody: { required: true, content: { 'application/json': { schema: { type: 'object', required: ['confirm'], properties: { confirm: { type: 'boolean', enum: [true] } } } } } },
        responses: { '200': { description: 'deleted' }, ...errorResponses },
        'x-bosun-permission': 'secrets.manage',
      },
    },
    '/api/secrets/{name}/reveal': {
      post: {
        operationId: 'revealSecret', summary: 'Reveal a secret value (web UI only)', tags: ['Secrets'],
        description: 'Signed-in users with `secrets.manage` only; API keys are refused. An expired secret may still be revealed during its 7-day grace period. The reveal is audited as `secret.reveal`.',
        parameters: [{ name: 'name', in: 'path', required: true, schema: { type: 'string' }, description: 'Secret name or handle. A name may contain slashes, URL-encoded per segment.' }],
        responses: { '200': { description: 'name, value, length' }, ...errorResponses },
        'x-bosun-permission': 'secrets.manage',
        'x-bosun-browser-only': true,
      },
    },
    '/api/secret-groups': {
      get: {
        operationId: 'listMyGroupSharing', summary: 'List my groups and their shared secrets', tags: ['Secrets'],
        description: 'The permission groups the caller belongs to and the group-shared secrets it can use through them. Only the caller\'s own data; names and metadata only, never values, grants or member lists. A database error reads as empty lists. Any authenticated user or API key may call it.',
        responses: { '200': { description: '{ groups: [{ id, name, description }], secrets: [{ name, description, server_id, created_by, allowed_sinks, use_by: "group", use_group, available_via: { id, name }, usable: true, max_uses, use_count, expires_at, expired, purge_at, created_at, updated_at, last_used_at, length }] }' }, ...errorResponses },
      },
    },
  };

  const transferIdParam = { name: 'id', in: 'path', required: true, schema: { type: 'string' }, description: 'Transfer id' };
  const transferSideSchema = (field: 'path' | 'dir', what: string): Json => ({
    type: 'object', required: ['serverId', field], additionalProperties: false,
    properties: {
      serverId: { type: 'string', description: `The ${what} server id` },
      [field]: { type: 'string', description: field === 'path' ? 'The file or folder on that server (native path)' : 'The destination folder on that server (native path)' },
      jail: { type: 'string', description: 'Optional File Manager jail for this side' },
    },
  });
  const transferResult = 'verified, copied, moved, deleted[], verifiedRels[], skipped[{rel,reason,stage}], failed[{rel,reason,stage}], sourceKept, sourceRoot, destinationRoot, bytesCopied, filesTotal, bytesTotal, mtimeNotPreserved[], mtimeNotPreservedCount, deleteSkipped[], deleteFailed[], warnings[], reason';
  paths['/api/transfers'] = {
    get: {
      operationId: 'listTransfers', summary: 'List cross-server transfers', tags: ['Transfers'],
      description: 'Recent cross-server copy and move jobs with status, progress and result. A non-admin sees only their own; an admin may pass userId=<id> or userId=all. Short response only: file bytes never pass through this API.',
      parameters: [
        { name: 'userId', in: 'query', required: false, schema: { type: 'string' }, description: 'Admin only: a user id, or all' },
        { name: 'limit', in: 'query', required: false, schema: { type: 'integer', minimum: 1, maximum: 200 }, description: 'Maximum jobs (default 50)' },
        { name: 'status', in: 'query', required: false, schema: { type: 'string', enum: ['queued', 'running', 'verifying', 'deleting', 'done', 'failed', 'cancelled'] } },
      ],
      responses: { '200': { description: 'transfers: [{ id, from, to, mode, conflict, preserveMtime, status, phase, progress, message, result, cancelRequested, createdAt, updatedAt, finishedAt, deleteSourceAvailable }]' }, ...errorResponses },
    },
    post: {
      operationId: 'startTransfer', summary: 'Start a cross-server copy or move', tags: ['Transfers'],
      description: 'Copy or move a file or folder from one managed server to another. The bytes travel host A -> SSH -> Bosun -> SSH -> host B, never through the browser: only this small JSON command and short progress polls cross Cloudflare. Needs read access on the source, write access on the destination, and delete access on the source for a move. The source and destination must be different servers. A move deletes the source only after every file is verified by three SHA-256 values and size; any doubt keeps the original. Answers 202 at once with an id; poll GET /api/transfers/{id}. Limits come from app_config: 200 GiB, 200000 files, 2 GiB per file, 3 concurrent transfers per server, 2 streams per transfer.',
      requestBody: { required: true, content: { 'application/json': { schema: {
        type: 'object', required: ['from', 'to', 'mode'], additionalProperties: false,
        properties: {
          from: transferSideSchema('path', 'source'),
          to: transferSideSchema('dir', 'destination'),
          mode: { type: 'string', enum: ['copy', 'move'] },
          conflict: { type: 'string', enum: ['skip', 'overwrite', 'rename'], description: 'What to do when the destination name exists (default skip). rename applies only to existing-name conflicts, never to invalid names.' },
          preserveMtime: { type: 'boolean', description: 'Keep the source modified time when the host supports it (default true)' },
        },
      } } } },
      responses: { '202': { description: 'id: the background job was started' }, '429': { description: 'Too many transfers for one of these servers, or rate limited' }, ...errorResponses },
      'x-bosun-permissions': [FILES_PERMISSIONS.read, FILES_PERMISSIONS.write, FILES_PERMISSIONS.delete],
    },
  };
  paths['/api/transfers/{id}'] = {
    get: {
      operationId: 'getTransfer', summary: 'Get one cross-server transfer', tags: ['Transfers'],
      description: 'Status, short progress and the result record. Only the owner or an admin may read it.',
      parameters: [transferIdParam],
      responses: { '200': { description: `transfer: { id, from, to, mode, conflict, preserveMtime, status, phase, progress, message, result: { ${transferResult} }, cancelRequested, createdAt, updatedAt, finishedAt, deleteSourceAvailable }` }, ...errorResponses },
    },
  };
  paths['/api/transfers/{id}/cancel'] = {
    post: {
      operationId: 'cancelTransfer', summary: 'Cancel a cross-server transfer', tags: ['Transfers'],
      description: 'Stops both stream sessions and removes the transfer\'s own staging data. The source is left untouched. Cancellation is refused once the source deletion has started, so a move cannot leave the source half deleted.',
      parameters: [transferIdParam],
      responses: { '200': { description: 'cancelRequested: true' }, '409': { description: 'The transfer is not running, or the source deletion has already started (TOO_LATE)' }, ...errorResponses },
    },
  };
  paths['/api/transfers/{id}/delete-source'] = {
    post: {
      operationId: 'deleteTransferSource', summary: 'Explicitly delete the source of a finished transfer', tags: ['Transfers'],
      description: 'For a finished copy or an un-deleted move. Only scope "verified" is accepted: it removes only files whose three hashes agreed and whose verified copy is still at the destination. The destination is read once as a tree; a file is deleted only when its kind, size and modified time (or content hash) still match, and a missing, changed, truncated, unreadable or linked destination item is skipped. Live probes prove the source and destination are not the same file or folder, because two server entries can reach one storage; a same-file item is skipped and a failed probe refuses the delete (409 SAME_STORAGE_UNKNOWN). The service-account retry also requires the widget account to list the source folder before a marker-absent answer is trusted. Unverified source items are never deleted, so the old "all" scope is refused. Needs delete access on the source. account "service" is the explicit admin retry: it needs the File Manager admin permission on the source server as well and runs the package\'s delete_verified_service action. Audited on both servers with the account used.',
      parameters: [transferIdParam],
      requestBody: { required: true, content: { 'application/json': { schema: {
        type: 'object', required: ['confirm', 'scope'], additionalProperties: false,
        properties: {
          confirm: { type: 'boolean', enum: [true] },
          scope: { type: 'string', enum: ['verified'] },
          account: { type: 'string', enum: ['widget', 'service'], description: 'widget (the default) uses the widget\'s own account; service is the explicit admin retry' },
        },
      } } } },
      responses: {
        '200': { description: 'deleted[], skipped[], failed[], sourceKept' },
        '400': { description: 'Bad request (an unknown account, or the removed "all" scope: SCOPE_ALL_REFUSED)' },
        '409': { description: 'The copy was not verified (COPY_NOT_VERIFIED), the transfer is not finished, or the package has no delete_verified_service action (PACKAGE_OUTDATED)' },
        ...errorResponses,
      },
      'x-bosun-permission': FILES_PERMISSIONS.delete,
    },
  };

  Object.assign(paths, systemOperations());

  for (const w of widgets) {
    const tag = `${w.displayName} (${w.packageId})`;
    const dataPerm = w.spec.data.permission;
    paths[`/api/servers/{serverId}/widget-data/${w.type}`] = {
      get: {
        operationId: `widgetData_${w.type}`, summary: `Data of the ${w.displayName} widget`, tags: [tag],
        description: dataPerm ? `Needs the "${w.permissionLabels[dataPerm] ?? dataPerm}" permission.` : 'Any API key.',
        parameters: [serverIdParam, { name: 'force', in: 'query', required: false, schema: { type: 'string', enum: ['1'] }, description: 'Run the command again instead of using the cache (needs permission to refresh the server)' }],
        responses: { '200': { description: 'The rows or values the widget shows' }, ...errorResponses },
        ...(dataPerm ? { 'x-bosun-permission': dataPerm } : {}),
      },
    };
    // Level 36: the package's camera. Live view, the newest picture and the kept history.
    if (w.spec.camera) {
      const camera = w.spec.camera;
      const permission = w.permissionLabels[camera.permission] ?? CATALOG.find(d => d.id === camera.permission)?.label ?? camera.permission;
      const widgetIdParam = { name: 'widget_id', in: 'query', required: false, schema: { type: 'string' }, description: 'The widget instance whose settings the camera uses (the first one of that type on the server when left out)' };
      const base = `/api/servers/{serverId}/widget-camera/${w.type}`;
      paths[`${base}/live`] = {
        get: {
          operationId: `widgetCameraLive_${w.type}`, summary: `Live view of the ${w.displayName} camera`, tags: [tag],
          description: `Relays the host's pictures as multipart/x-mixed-replace, at most two a second, until the connection ends (15 minutes; reconnect while the page is visible). Everyone watching the same camera on one node shares one host process, which stops ten seconds after the last viewer left. A viewer that cannot keep up skips frames. Needs the "${permission}" permission on that server, checked again every minute. One audit entry per viewing session, never per frame. API only (no MCP tool): a live stream is for a browser; use the camera picture tool for one picture.`,
          parameters: [serverIdParam, widgetIdParam],
          responses: {
            '200': { description: 'multipart/x-mixed-replace; one part per picture with its own Content-Type and Content-Length', content: { 'multipart/x-mixed-replace': { schema: { type: 'string', format: 'binary' } } } },
            '409': { description: 'The widget\'s camera is switched off, or the package has no script for this host' },
            '429': { description: 'Eight people are already watching this camera on this node (TOO_MANY_VIEWERS)' },
            ...errorResponses,
          },
          'x-bosun-permission': camera.permission,
        },
      };
      paths[`${base}/latest`] = {
        get: {
          operationId: `widgetCameraLatest_${w.type}`, summary: `Newest picture of the ${w.displayName} camera`, tags: [tag],
          description: `The newest kept or recorded picture, taken now when this node has none. Needs the "${permission}" permission on that server, checked on every request. Only the cluster leader keeps pictures: another node takes a fresh one and says with X-Bosun-Camera-History: another-node that the kept history is on the leader. The type comes from the picture's own bytes; the audit log records the time, never the content.`,
          parameters: [serverIdParam, widgetIdParam, { name: 'fresh', in: 'query', required: false, schema: { type: 'string', enum: ['1'] }, description: 'Take a new picture now (rate limited) instead of using the newest one' }],
          responses: {
            '200': { description: 'The picture bytes, with X-Bosun-Camera-At (epoch ms), X-Bosun-Camera-Age (seconds), X-Bosun-Camera-History (here|another-node) and Cache-Control: private, no-store', content: { 'image/jpeg': { schema: { type: 'string', format: 'binary' } }, 'image/png': { schema: { type: 'string', format: 'binary' } }, 'image/webp': { schema: { type: 'string', format: 'binary' } } } },
            '404': { description: 'No picture yet (NO_PICTURE), or the widget is not on this server' },
            '409': { description: 'The widget\'s camera is switched off, or the package has no script for this host' },
            '429': { description: 'Too many fresh pictures at once (RATE_LIMITED)' },
            '504': { description: 'The camera did not send a picture in time (CAMERA_TIMEOUT)' },
            ...errorResponses,
          },
          'x-bosun-permission': camera.permission,
        },
      };
      paths[`${base}/history`] = {
        get: {
          operationId: `widgetCameraHistory_${w.type}`, summary: `Kept pictures of the ${w.displayName} camera`, tags: [tag],
          description: `Times and ids of the kept pictures (oldest first), how often one is kept, how long they are kept and why history stopped when the disk is nearly full. Needs the "${permission}" permission on that server. The pictures themselves are /history/{id}. onThisNode says whether this node is the one recording: a follower has no history of its own.`,
          parameters: [serverIdParam, widgetIdParam],
          responses: { '200': { description: 'pictures: [{ id, at, size, type }], onThisNode, problem, keepEverySec, keepDays' }, ...errorResponses },
          'x-bosun-permission': camera.permission,
        },
      };
      paths[`${base}/history/{id}`] = {
        get: {
          operationId: `widgetCameraHistoryPicture_${w.type}`, summary: `One kept picture of the ${w.displayName} camera`, tags: [tag],
          description: `One kept picture by id. The id must be a Bosun-made id (a time and random hex): anything else is a 404 before the file system is touched, so no caller can read another camera's pictures or walk out of the folder. Needs the "${permission}" permission on that server.`,
          parameters: [serverIdParam, { name: 'id', in: 'path', required: true, schema: { type: 'string' }, description: 'Picture id from /history' }, widgetIdParam],
          responses: { '200': { description: 'The picture bytes (image/jpeg, image/png or image/webp), with X-Bosun-Camera-At and Cache-Control: private, no-store', content: { 'image/jpeg': { schema: { type: 'string', format: 'binary' } } } }, '404': { description: 'No such kept picture on this node' }, ...errorResponses },
          'x-bosun-permission': camera.permission,
        },
      };
    }

    for (const a of w.spec.actions) {
      if (a.kind === 'screen') continue;   // opens a screen in the web UI; nothing to call
      if (a.kind === 'download' || a.kind === 'upload') {
        // Level 30: the body is the file. Parameters travel in the query string so an upload body stays raw bytes.
        const streamParams = Object.entries(a.params).map(([name, p]) => ({
          name, in: 'query', required: p.default === undefined, schema: paramSchema(p), description: p.description,
        }));
        const permission = w.permissionLabels[a.permission] ?? CATALOG.find(d => d.id === a.permission)?.label ?? a.permission;
        const op = {
          tags: [tag],
          parameters: [serverIdParam, ...streamParams, ...(a.confirm ? [{ name: 'confirm', in: 'query', required: true, schema: { type: 'string', enum: ['1'] }, description: 'Must be 1: this action asks for confirmation in the widget' }] : [])],
          responses: a.kind === 'download'
            ? { '200': { description: 'The file bytes. The script may prefix one JSON header line (name, type, size); Content-Disposition and Content-Type describe the file.', content: { 'application/octet-stream': { schema: { type: 'string', format: 'binary' } } } }, '413': { description: 'Larger than the action\'s maxBytes' }, ...errorResponses }
            : { '200': { description: 'success, bytes, result (the JSON line the script printed)' }, '411': { description: 'A Windows host needs Content-Length for an upload' }, '413': { description: 'Larger than the action\'s maxBytes' }, ...errorResponses, ...(a.stream?.conflictExitCode ? { '409': { description: `The destination exists (the script exited ${a.stream.conflictExitCode}); no bytes were saved` } } : {}) },
          'x-bosun-permission': a.permission,
          'x-bosun-runs-as': a.as,
          'x-bosun-stream': a.kind,
          'x-bosun-api-only': true,
        };
        paths[`/api/servers/{serverId}/widget-streams/${w.type}/${a.id}`] = a.kind === 'download'
          ? { get: { operationId: `widgetDownload_${w.type}_${a.id}`, summary: `${a.label} (download)`, description: `Streams the script's stdout as the response body. Needs the "${permission}" permission. API only (no MCP tool): a tool result must not carry a file. The audit log records the path and the size, never the content.`, ...op } }
          : { put: { operationId: `widgetUpload_${w.type}_${a.id}`, summary: `${a.label} (upload)`, description: `Streams the request body to the script's stdin. Needs the "${permission}" permission. Send the file as the raw body (Content-Type: application/octet-stream); multipart forms are refused. API only (no MCP tool). The audit log records the path and the size, never the content.`, requestBody: { required: true, content: { 'application/octet-stream': { schema: { type: 'string', format: 'binary' } } } }, ...op } };
        continue;
      }
      if (a.kind === 'terminal') {
        // For API keys a terminal action hands out the token for an API terminal that runs the package's command.
        paths[`/api/servers/{serverId}/widget-actions/${w.type}/${a.id}`] = {
          post: {
            operationId: `widgetTerminal_${w.type}_${a.id}`, summary: `${a.label} (API terminal token)`, tags: [tag],
            description: [
              a.description,
              `Needs the "${w.permissionLabels[a.permission] ?? a.permission}" permission. API keys get a single-use token: connect to the WebSocket at /ws/api-terminal?token=... for an interactive terminal that runs the one command the package declared${a.terminal?.check ? ' (the package first checks that the target may be opened and refuses otherwise)' : ''}.`,
            ].filter(Boolean).join(" "),
            parameters: [serverIdParam],
            requestBody: { required: true, content: { "application/json": { schema: { type: "object", required: ["ref"], properties: { ref: { type: "string", pattern: a.terminal?.refPattern, description: "What to open the terminal in (its name or id)" } } } } } },
            responses: { "200": { description: "token, expiresInSec, path" }, ...errorResponses },
            "x-bosun-permission": a.permission,
            "x-bosun-runs-as": "terminal",
          },
        };
        continue;
      }
      if (a.kind === 'display') {
        const names = Object.keys(a.params);
        const requiredNames = names.filter(n => a.params[n].default === undefined);
        const props: Json = names.length ? { params: { type: 'object', ...(requiredNames.length ? { required: requiredNames } : {}), additionalProperties: false, properties: Object.fromEntries(names.map(n => [n, paramSchema(a.params[n])])) } } : {};
        paths[`/api/servers/{serverId}/widget-actions/${w.type}/${a.id}`] = {
          post: {
            operationId: `widgetDisplay_${w.type}_${a.id}`, summary: `${a.label} (remote display)`, tags: [tag],
            description: [
              a.description,
              `Needs the "${w.permissionLabels[a.permission] ?? a.permission}" permission. Runs the package's display script "${a.display?.script ?? ''}" on the host as the ${a.as === 'service' ? 'privileged service account' : 'non-admin shell account'} and returns a short-lived display session (id, url, protocol, warning). Open the url in a browser, or pass the session id to the display_* MCP tools.`,
              a.target ? `Acts on ${targetLabel(a.target)}; pass "${a.target.param}".` : undefined,
            ].filter(Boolean).join(' '),
            parameters: [serverIdParam],
            ...(Object.keys(props).length ? { requestBody: { required: requiredNames.length > 0, content: { 'application/json': { schema: { type: 'object', ...(requiredNames.length ? { required: requiredNames } : {}), properties: props } } } } } : {}),
            responses: { '200': { description: 'display: { sessionId, url, protocol, name, warning, expiresInSec, idleTimeoutSec }' }, ...errorResponses },
            'x-bosun-permission': a.permission,
            'x-bosun-runs-as': a.as,
          },
        };
        continue;
      }
      const names = Object.keys(a.params);
      const requiredNames = names.filter(n => a.params[n].default === undefined);
      const props: Json = { ...(names.length ? { params: { type: 'object', ...(requiredNames.length ? { required: requiredNames } : {}), additionalProperties: false, properties: Object.fromEntries(names.map(n => [n, paramSchema(a.params[n])])) } } : {}) };
      if (a.confirm || a.kind === 'power') props.confirm = { type: 'boolean', enum: [true], description: a.confirm ? 'Must be true: this action asks for confirmation in the widget' : 'Must be true: the server will restart and this action is logged' };
      if (a.kind === 'script') props.widgetId = { type: 'string', description: 'The widget (instance) whose settings the action reads, when it uses any' };
      if (a.kind === 'script' || a.kind === 'command' || a.kind === 'power') {
        props.instance_id = { type: 'string', pattern: INSTANCE_ID_PATTERN, minLength: 1, maxLength: 64, description: 'Optional test-lab instance id, stamped on the audit entries of this run. A label only: it changes no permission.' };
      }
      if (a.disruptive) {
        props.override_busy = { type: 'boolean', enum: [true], description: 'Skip the busy guard. Only a signed-in person with Full access and this action\'s permission; an API key gets 403.' };
        props.override_text = { type: 'string', maxLength: 100, description: 'The server name, typed by that person, to confirm the override' };
      }
      const required = [...(requiredNames.length ? ['params'] : []), ...((a.confirm || a.kind === 'power') ? ['confirm'] : [])];
      const permissionLabel = w.permissionLabels[a.permission] ?? CATALOG.find(d => d.id === a.permission)?.label ?? a.permission;
      paths[`/api/servers/{serverId}/widget-actions/${w.type}/${a.id}`] = {
        post: {
          operationId: `widgetAction_${w.type}_${a.id}`, summary: a.label, tags: [tag],
          description: [
            a.description,
            a.kind === 'power'
              ? `Needs the "${permissionLabel}" permission. Runs Bosun's built-in server ${a.power ?? 'power'} through the same route as the server power menu (permission, confirmation, rate limit, sudo check and audit log).`
              : `Needs the "${permissionLabel}" permission. Runs on the host as the ${a.as === 'service' ? 'privileged service account' : 'non-admin shell account'}.`,
            a.confirm ? `Asks for confirmation: ${a.confirm.title}` : a.kind === 'power' ? 'Asks for confirmation: the server will restart.' : undefined,
            a.disruptive
              ? 'Disruptive: before anything runs Bosun asks the busy guards of the widget instances on this server and refuses with 409 HOST_BUSY (busy) or 409 HOST_BUSY_UNKNOWN (a guard could not tell). A signed-in person with Full access may send override_busy: true with override_text equal to the server name; an API key gets 403 OVERRIDE_NOT_ALLOWED.'
              : undefined,
            a.job ? `Runs as a job: answers 202 with a jobId at once; follow it with GET /api/servers/{serverId}/widget-jobs/${w.type}.` : undefined,
          ].filter(Boolean).join(' '),
          parameters: [serverIdParam],
          ...(Object.keys(props).length ? { requestBody: { required: required.length > 0, content: { 'application/json': { schema: { type: 'object', ...(required.length ? { required } : {}), properties: props } } } } } : {}),
          responses: a.job ? { '202': { description: 'jobId, status: the job was started' }, ...errorResponses } : { '200': { description: 'success, output, error, exitCode, timedOut' }, ...errorResponses },
          'x-bosun-permission': a.permission,
          'x-bosun-runs-as': a.kind === 'power' ? 'power' : a.as,
        },
      };
    }
    const jobActions = w.spec.actions.filter(a => a.kind === 'script' && a.job);
    if (jobActions.length) {
      paths[`/api/servers/{serverId}/widget-jobs/${w.type}`] = {
        get: {
          operationId: `widgetJob_${w.type}`, summary: `Newest job of the ${w.displayName} widget`, tags: [tag],
          description: `Status, steps and progress of the running or last job. ${dataPerm ? `Needs the "${w.permissionLabels[dataPerm] ?? dataPerm}" permission.` : 'Any API key.'}`,
          parameters: [serverIdParam, { name: 'id', in: 'query', required: false, schema: { type: 'string' }, description: 'A specific job id' }],
          responses: { '200': { description: 'job: { id, actionId, status (running, success, error, cancelled, lost), steps, percent, message } or null' }, ...errorResponses },
          ...(dataPerm ? { 'x-bosun-permission': dataPerm } : {}),
        },
      };
      paths[`/api/servers/{serverId}/widget-jobs/${w.type}/{jobId}/cancel`] = {
        post: {
          operationId: `widgetJobCancel_${w.type}`, summary: `Cancel a job of the ${w.displayName} widget`, tags: [tag],
          description: 'Needs the permission of the action that started the job. Stops the script on the host (best effort).',
          parameters: [serverIdParam, { name: 'jobId', in: 'path', required: true, schema: { type: 'string' } }],
          responses: { '200': { description: 'cancelRequested' }, ...errorResponses },
        },
      };
    }
  }

  return {
    openapi: '3.0.3',
    info: {
      title: 'Bosun API',
      version: '1',
      description: 'Endpoints for scripts and AI agents. Authenticate with an API key (Settings → API Access): `Authorization: Bearer bosun_...`. '
        + 'Package widget actions are listed per installed widget; each needs the permission it names, granted through a permission group.',
    },
    servers: [{ url: serverUrl }],
    components: { securitySchemes: { bearerAuth: { type: 'http', scheme: 'bearer', description: 'Bosun API key' } } },
    security: [{ bearerAuth: [] }],
    paths,
  };
}

/**
 * The built-in (system) widgets' actions, described the same way as package actions so an API
 * user finds one list. They keep their own routes; each names the catalog permission it needs.
 */
function systemOperations(): Record<string, Json> {
  const label = (id: string) => CATALOG.find(p => p.id === id)?.label ?? id;
  const body = (properties: Json, required: string[]) => ({ required: true, content: { 'application/json': { schema: { type: 'object', required, properties } } } });
  const op = (operationId: string, summary: string, tag: string, permission: string, extra: Json = {}): Json => ({
    operationId, summary, tags: [tag], description: `Needs the "${label(permission)}" permission.`,
    parameters: [serverIdParam], responses: { '200': { description: 'Done' }, ...errorResponses }, 'x-bosun-permission': permission, ...extra,
  });
  return {
    '/api/servers/{serverId}/power': { post: op('power', 'Restart or shut down a host', 'Power (system)', 'power.restart', {
      description: 'Restart needs "Restart a server"; shutdown needs "Shut down a server". Before anything runs, Bosun asks the busy guards of the widget instances on this server: a host that is busy is refused with 409 HOST_BUSY, and one whose guard cannot tell with 409 HOST_BUSY_UNKNOWN. A signed-in person with Full access may send override_busy: true with override_text equal to the server name to skip that one check (an API key gets 403 OVERRIDE_NOT_ALLOWED).',
      requestBody: body({
        action: { type: 'string', enum: ['restart', 'shutdown'] }, confirm: { type: 'boolean', enum: [true] },
        override_busy: { type: 'boolean', enum: [true], description: 'Skip the busy guard. Only a signed-in person with Full access and the power permission; an API key gets 403.' },
        override_text: { type: 'string', maxLength: 100, description: 'The server name, typed by that person, to confirm the override' },
      }, ['action', 'confirm']) }) },
    '/api/servers/{serverId}/wake': { post: op('wake', 'Send a Wake-on-LAN packet', 'Power (system)', 'power.wake') },
  };
}
