/**
 * MCP tools that mirror the REST API.
 *
 * Each tool names one route handler and method. The dispatcher invokes that handler in-process with the MCP
 * caller's own credentials, so authentication, permission checks, resource limits, rate limiting, audit logging
 * and validation are exactly the REST route's. This file only declares names, descriptions, input schemas and
 * how tool arguments map to path/query/body.
 */
import type { CatalogTool, HttpMethod, ObjectJsonSchema, RestQueryParam } from './types';
import { listAdapters } from '@/lib/os/registry';
import { INSTANCE_ID_PATTERN } from '@/lib/audit/instance';

type Schema = Record<string, unknown>;

const str = (description: string, extra: Schema = {}): Schema => ({ type: 'string', description, ...extra });
/** The ids of the installed OS packages, so a platform schema cannot list one that is not installed. */
const platformIds = (): string[] => listAdapters().map(adapter => adapter.id);
const bool = (description: string): Schema => ({ type: 'boolean', description });
const int = (description: string, extra: Schema = {}): Schema => ({ type: 'integer', description, ...extra });
const obj = (description: string, extra: Schema = {}): Schema => ({ type: 'object', description, additionalProperties: true, ...extra });
const arr = (description: string, items: Schema, extra: Schema = {}): Schema => ({ type: 'array', description, items, ...extra });

const SERVER_ID = str('Server id (call servers_list to find one).', { minLength: 1, maxLength: 128 });
const ID = (what: string): Schema => str(`${what} id.`, { minLength: 1, maxLength: 128 });

/** `offset`/`limit` for a list tool whose result can be paged; a truncated result says `next_offset`. */
const paging = (): Record<string, Schema> => ({
  offset: int('Rows to skip (use next_offset from a truncated result to get the rest).', { minimum: 0 }),
  limit: int('Maximum rows to return.', { minimum: 1, maximum: 500 }),
});

/**
 * Routes guarded by requireUserOrFullKey (directly or through requirePackageAdmin): only a Full access API key or a
 * signed-in user may call them. They stay listed so a client can see the feature exists, but a grant cannot unlock them.
 */
const FULL_ACCESS_ONLY_ROUTES = new Set([
  'cluster/actions', 'cluster/config', 'db/export', 'db/import',
  'permission-groups', 'permission-groups/[groupId]', 'permissions',
  'server-groups', 'server-groups/[groupId]',
  'servers/[serverId]/bosun', 'servers/[serverId]/portainer',
  'servers/[serverId]/portainer/detach', 'servers/[serverId]/portainer/import',
  'servers/[serverId]/portainer/stacks', 'system/update',
  'users', 'users/[userId]', 'users/[userId]/groups',
  'os-packages/import',
  'widget-packages', 'widget-packages/[id]', 'widget-packages/[id]/export',
  'widget-packages/[id]/secrets', 'widget-packages/available', 'widget-packages/import',
  'widget-packages/install', 'widget-packages/settings',
  'widget-repositories', 'widget-repositories/[id]', 'widget-repositories/import',
]);

const FULL_ACCESS_NOTE = 'Needs a Full access API key or a signed-in user; an access request cannot grant this.';

interface Def {
  name: string;
  title: string;
  description: string;
  method: HttpMethod;
  route: string;
  path?: Record<string, string>;
  query?: Array<string | RestQueryParam>;
  body?: 'none' | 'rest' | 'all';
  bodyRoot?: string;
  keepConfirm?: boolean;
  binary?: 'form-file' | 'raw';
  properties?: Record<string, Schema>;
  required?: string[];
  /** Extra JSON Schema keywords (for example `oneOf`), merged into the input schema. */
  schemaExtra?: Schema;
  readOnly?: boolean;
  destructive?: boolean;
  openWorld?: boolean;
  confirmText?: string;
  /** The tool takes `offset`/`limit` and pages the result's main list locally. */
  paging?: boolean;
  /** Extra route+method pairs this one tool covers (e.g. server_command covers both exec routes). */
  extraRoutes?: string[];
}

function def(d: Def): CatalogTool {
  const properties: Record<string, Schema> = { ...(d.properties ?? {}) };
  const required = [...(d.required ?? [])];
  if (d.confirmText) {
    properties.confirm = { type: 'boolean', const: true, description: `Must be true. ${d.confirmText}` };
    required.push('confirm');
  }
  const inputSchema: ObjectJsonSchema = {
    type: 'object',
    properties,
    ...(required.length ? { required } : {}),
    ...(d.schemaExtra ?? {}),
    additionalProperties: false,
  };
  const fullAccessOnly = FULL_ACCESS_ONLY_ROUTES.has(d.route);
  return {
    kind: 'rest',
    name: d.name,
    title: d.title,
    description: fullAccessOnly ? `${d.description} ${FULL_ACCESS_NOTE}` : d.description,
    inputSchema,
    annotations: {
      readOnlyHint: d.readOnly === true,
      openWorldHint: d.openWorld === true,
      ...(d.destructive ? { destructiveHint: true } : {}),
    },
    rest: {
      route: d.route,
      method: d.method,
      ...(d.path ? { path: d.path } : {}),
      ...(d.query ? { query: d.query } : {}),
      body: d.body ?? (d.method === 'GET' || d.method === 'DELETE' ? 'none' : 'rest'),
      ...(d.bodyRoot ? { bodyRoot: d.bodyRoot } : {}),
      ...(d.keepConfirm ? { keepConfirm: true } : {}),
      ...(d.binary ? { binary: d.binary } : {}),
      ...(d.paging ? { paging: true } : {}),
    },
    routes: [`${d.method} ${d.route}`, ...(d.extraRoutes ?? [])],
    ...(d.confirmText ? { requiresConfirm: true, confirmText: d.confirmText } : {}),
    ...(fullAccessOnly ? { fullAccessOnly: true } : {}),
  };
}

const transferSide = (field: 'path' | 'dir', what: string): Schema => obj(`The ${what} side of the transfer.`, {
  properties: {
    serverId: SERVER_ID,
    [field]: str(field === 'path' ? 'The file or folder on that server (native path).' : 'The destination folder on that server (native path).'),
    jail: str('Optional File Manager jail for this side.'),
  },
  required: ['serverId', field],
});

export function restTools(): CatalogTool[] {
  return [
    // ---- Servers ---------------------------------------------------------------------------------------------
    def({
      name: 'app_sources_list', title: 'List app sources', method: 'GET', route: 'app-sources', readOnly: true,
      description: "The catalogues Bosun can browse for container apps to install (for example Unraid's Community Apps). Public data, no secrets.",
    }),
    def({
      name: 'app_sources_search', title: 'Search an app source', method: 'GET', route: 'app-sources/[source]/apps',
      path: { source: 'source' }, query: [{ arg: 'query', param: 'q' }, 'category', 'limit', 'offset'], readOnly: true, openWorld: true,
      description: "Search one app source by words (name, image, category, author, overview). The source's list is fetched and cached by Bosun.",
      properties: {
        source: ID('App source'), query: str('Words to look for; every word must match.', { maxLength: 200 }),
        category: str('Only apps of this category.', { maxLength: 80 }),
        limit: int('Page size (default 30).', { minimum: 1, maximum: 100 }), offset: int('Rows to skip.', { minimum: 0 }),
      },
      required: ['source'],
    }),
    def({
      name: 'app_sources_get', title: 'Convert an app for the New container form', method: 'GET', route: 'app-sources/[source]/app',
      path: { source: 'source' }, query: ['id', 'name', { arg: 'unraid', trueValue: '1' }, { arg: 'include_risky', trueValue: '1' }], readOnly: true, openWorld: true,
      description: 'One app of a source as the settings the Docker New container form takes (fill), the risks to show before installing, and the settings text. Nothing is installed.',
      properties: {
        source: ID('App source'), id: str('The app id from a search result.', { minLength: 1, maxLength: 300 }),
        name: str('Container name (default: from the app name).', { maxLength: 63 }),
        unraid: bool('The target host is Unraid.'), include_risky: bool('Keep optional mounts of the Docker socket or sensitive host folders.'),
      },
      required: ['source', 'id'],
    }),
    def({
      name: 'os_packages_list', title: 'List installed OS packages', method: 'GET', route: 'os-packages', readOnly: true,
      description: 'List the platform ids a server may use, with their labels and manifest hints. Holds no secrets.',
    }),
    def({
      name: 'os_packages_get', title: 'Get an OS package', method: 'GET', route: 'os-packages/[id]',
      path: { id: 'package_id' }, readOnly: true,
      description: 'One OS package: its manifest summary, file names/sizes/hashes and the servers using it.',
      properties: { package_id: ID('OS package') }, required: ['package_id'],
    }),
    def({
      name: 'os_package_remove', title: 'Remove an OS package', method: 'DELETE', route: 'os-packages/[id]',
      path: { id: 'package_id' }, query: [{ arg: 'force', trueValue: '1' }], destructive: true,
      confirmText: 'The OS package is removed; hosts of that platform show "Unknown platform" until it is installed again.',
      description: 'Remove a third-party OS package. The bundled Linux and Windows packages cannot be removed, and a package servers still use needs force=true. Full access (a Full access API key or a signed-in user). Requires confirm: true.',
      properties: { package_id: ID('OS package'), force: bool('Remove it even though servers use it.') },
      required: ['package_id'],
    }),
    def({
      name: 'os_package_import', title: 'Import an OS package', method: 'POST', route: 'os-packages/import',
      query: [{ arg: 'review', trueValue: '1' }, 'token'], binary: 'raw', destructive: true,
      confirmText: 'Importing installs the package\'s scripts on this Bosun.',
      description: 'Import an OS package zip. Send the zip as base64 in content_base64. Use review=true first to get the file hashes and the review token, then send the same zip with that token. Full access (a Full access API key or a signed-in user). Requires confirm: true.',
      properties: {
        content_base64: str('The package zip, base64-encoded.', { minLength: 1 }),
        review: bool('Validate and describe the package without installing it.'),
        token: str('The review token returned by review=true.'),
      },
      required: ['content_base64'],
    }),
    def({
      name: 'server_create', title: 'Add a server', method: 'POST', route: 'servers', openWorld: true,
      description: 'Add a server by name, hostname and SSH details (same body as POST /api/servers). Needs the "Provision and add servers" permission (Full access has it by default).',
      properties: {
        name: str('Display name.', { minLength: 1, maxLength: 100 }),
        hostname: str('Hostname or IP address.', { minLength: 1, maxLength: 255 }),
        ssh_port: int('SSH port (default 22).', { minimum: 1, maximum: 65535 }),
        ssh_user: str('SSH user (the service account).'),
        ssh_key_id: str('SSH key id for ssh_user (see ssh_keys_list).'),
        shell_user: str('Non-admin shell account (give it with shell_key_id).'),
        shell_key_id: str('SSH key id for the non-admin shell account.'),
        platform: str('Platform.', { enum: platformIds() }),
        notes: str('Notes.'),
        tags: arr('Tags.', { type: 'string' }),
        mac_address: str('Primary MAC address for Wake-on-LAN.'),
        mac_address_alt: str('Alternate MAC address.'),
        host_key_fingerprint: str('Pinned host key (SHA256:...), optional.'),
      },
      required: ['name', 'hostname', 'ssh_user'],
    }),
    def({
      name: 'server_update', title: 'Update a server', method: 'PATCH', route: 'servers/[serverId]',
      path: { serverId: 'server_id' }, openWorld: true,
      description: 'Update a server record (same fields as PATCH /api/servers/{id}). Full access only.',
      properties: {
        server_id: SERVER_ID, name: str('Display name.'), hostname: str('Hostname or IP address.'),
        ssh_port: int('SSH port.', { minimum: 1, maximum: 65535 }), ssh_user: str('SSH user.'), ssh_key_id: str('SSH key id.'),
        shell_user: str('Non-admin shell account (null clears it).'),
        shell_key_id: str('SSH key id for the non-admin shell account (null clears it).'),
        platform: str('Platform.', { enum: platformIds() }), notes: str('Notes.'), tags: arr('Tags.', { type: 'string' }),
        poll_enabled: bool('Poll this server.'), poll_interval_sec: int('Poll interval in seconds.', { minimum: 5, maximum: 3600 }),
        os_type: str('Detected OS type.'), os_version: str('Detected OS version.'), os_codename: str('Detected OS codename.'),
        kernel_version: str('Detected kernel version.'),
        mac_address: str('Primary MAC address.'), mac_address_alt: str('Alternate MAC address.'),
        host_key_fingerprint: { type: ['string', 'null'], description: 'Set to null to trust the host key again.' },
      },
      required: ['server_id'],
    }),
    def({
      name: 'server_delete', title: 'Delete a server', method: 'DELETE', route: 'servers/[serverId]',
      path: { serverId: 'server_id' }, destructive: true,
      confirmText: 'Deleting a server removes its dashboards, widgets, history and alerts. This cannot be undone.',
      description: 'Delete a server and everything that hangs off it. Full access, or the holder of the "Provision and add servers" permission for a server it added itself. Requires confirm: true.',
      properties: { server_id: SERVER_ID }, required: ['server_id'],
    }),
    def({
      name: 'server_test', title: 'Test a server connection', method: 'POST', route: 'servers/[serverId]/test',
      path: { serverId: 'server_id' }, openWorld: true,
      description: 'Test the SSH connection and credentials of a server. Full access only.',
      properties: { server_id: SERVER_ID }, required: ['server_id'],
    }),
    def({
      name: 'server_detect', title: 'Detect a server', method: 'POST', route: 'servers/[serverId]/detect',
      path: { serverId: 'server_id' }, openWorld: true,
      description: 'Detect the operating system, version and capabilities of a server over SSH. Full access only.',
      properties: { server_id: SERVER_ID }, required: ['server_id'],
    }),
    def({
      name: 'server_health', title: 'Server health', method: 'GET', route: 'servers/[serverId]/health',
      path: { serverId: 'server_id' }, readOnly: true,
      description: 'Host health for one server: load, memory, disk and service checks from its latest poll.',
      properties: { server_id: SERVER_ID }, required: ['server_id'],
    }),
    def({
      name: 'server_nics', title: 'Server network interfaces', method: 'GET', route: 'servers/[serverId]/nics',
      path: { serverId: 'server_id' }, readOnly: true,
      description: 'Network interfaces and MAC addresses last reported by a server.',
      properties: { server_id: SERVER_ID }, required: ['server_id'],
    }),
    def({
      name: 'server_setup', title: 'Server setup instructions', method: 'GET', route: 'servers/[serverId]/setup',
      path: { serverId: 'server_id' }, readOnly: true,
      description: 'The setup/provisioning instructions and state for a server.',
      properties: { server_id: SERVER_ID }, required: ['server_id'],
    }),
    def({
      name: 'server_bosun_status', title: 'Bosun deployment status', method: 'GET', route: 'servers/[serverId]/bosun',
      path: { serverId: 'server_id' }, readOnly: true,
      description: 'Whether Bosun is deployed on a server and how (same as GET /api/servers/{id}/bosun). Full access only.',
      properties: { server_id: SERVER_ID }, required: ['server_id'],
    }),
    def({
      name: 'server_bosun_deploy', title: 'Deploy Bosun to a server', method: 'POST', route: 'servers/[serverId]/bosun',
      path: { serverId: 'server_id' }, destructive: true, openWorld: true, keepConfirm: true,
      confirmText: 'Deploying Bosun starts containers on the target host.',
      description: 'Deploy Bosun on a server in join or standalone mode. Full access only. Requires confirm: true.',
      properties: {
        server_id: SERVER_ID, mode: str('Deployment mode.', { enum: ['join', 'standalone'] }),
        node_name: str('Optional node name.'),
      },
      required: ['server_id', 'mode'],
    }),
    def({
      name: 'server_provision', title: 'Provision a server', method: 'POST', route: 'servers/provision',
      openWorld: true, destructive: true,
      confirmText: 'Provisioning creates or repairs accounts and installs keys on the target host.',
      description: 'Provision a host: create the service and non-admin accounts and install Bosun keys (same body as POST /api/servers/provision). Needs the "Provision and add servers" permission (Full access has it by default). This does NOT add the server to Bosun: the response returns the service and shell key ids, so call server_create next with the same address and accounts. To repair or re-provision a server that is already added, pass its server_id instead (the caller must also be able to see that server). Pass the administrator password as admin_password, or as admin_password_secret (a secret handle such as secret:name, or a bare name) so the value never appears in this conversation: exactly one of the two is required. A secret is resolved server-side for this SSH login only and is never returned, logged or stored. A server-limited secret is accepted for a new host when the caller can use secrets on that secret\'s server.',
      properties: {
        name: str('Display name.'), hostname: str('Hostname or IP address.'), port: int('SSH port.', { minimum: 1, maximum: 65535 }),
        admin_username: str('Administrator login.'),
        admin_password: str('Administrator password (never stored). Pass exactly one of admin_password and admin_password_secret.'),
        admin_password_secret: str('Secret handle (secret:<name>) or name holding the administrator password. Resolved for this SSH login only and never returned. Pass exactly one of admin_password and admin_password_secret.'),
        platform: str('Platform.', { enum: platformIds() }), service_account: str('Service account name.'),
        shell_account: str('Non-admin shell account name.'), ssh_user: str('Existing SSH user, when keeping a login.'),
        keep_key_id: str('Existing key to keep.'), fingerprints: arr('Host key fingerprints to accept.', { type: 'string' }),
        replace_keys: bool('Replace existing Bosun keys.'), create_shell_account: bool('Create the non-admin shell account.'),
        server_id: SERVER_ID,
        instance_id: str('Optional test-lab instance id to stamp on the audit entry of this run (a label only: it changes no permission).', { pattern: INSTANCE_ID_PATTERN, minLength: 1, maxLength: 64 }),
      },
      required: ['name', 'hostname', 'admin_username'],
      schemaExtra: {
        oneOf: [{ required: ['admin_password'] }, { required: ['admin_password_secret'] }],
      },
    }),
    def({
      name: 'server_provision_keys', title: 'Inspect leftover SSH keys', method: 'POST', route: 'servers/provision/keys',
      openWorld: true,
      description: 'List keys on a host that look like an earlier Bosun\'s, so they can be cleaned up (same body as POST /api/servers/provision/keys). Needs the "Provision and add servers" permission (Full access has it by default).',
      properties: {
        hostname: str('Hostname or IP address.'), port: int('SSH port.', { minimum: 1, maximum: 65535 }),
        admin_username: str('Administrator login.'), admin_password: str('Administrator password (never stored).'),
        platform: str('Platform.', { enum: platformIds() }),
        service_account: str('Service account name (default bosun-svc).'),
        keep_key_id: str('Key to keep (the host\'s Bosun key id).'), fingerprints: arr('Host key fingerprints to accept.', { type: 'string' }),
      },
      required: ['hostname', 'admin_username', 'admin_password', 'keep_key_id', 'fingerprints'],
    }),
    def({
      name: 'portainer_get', title: 'Get Portainer settings', method: 'GET', route: 'servers/[serverId]/portainer',
      path: { serverId: 'server_id' }, readOnly: true,
      description: 'Portainer connection settings for a server (the API key is not returned). Full access (a Full access API key or a signed-in user).',
      properties: { server_id: SERVER_ID }, required: ['server_id'],
    }),
    def({
      name: 'portainer_configure', title: 'Configure Portainer', method: 'PUT', route: 'servers/[serverId]/portainer',
      path: { serverId: 'server_id' }, openWorld: true,
      description: 'Set the Portainer URL, API key and endpoint for a server. Full access (a Full access API key or a signed-in user).',
      properties: {
        server_id: SERVER_ID, url: str('Portainer URL.'), api_key: str('Portainer API key (never returned).'),
        insecure: bool('Allow an invalid TLS certificate.'), endpoint_id: int('Portainer endpoint id.'),
      },
      required: ['server_id', 'url'],
    }),
    def({
      name: 'portainer_disconnect', title: 'Disconnect Portainer', method: 'DELETE', route: 'servers/[serverId]/portainer',
      path: { serverId: 'server_id' }, destructive: true, confirmText: 'The stored Portainer connection and API key are removed.',
      description: 'Remove a server\'s Portainer connection. Full access (a Full access API key or a signed-in user). Requires confirm: true.',
      properties: { server_id: SERVER_ID }, required: ['server_id'],
    }),
    def({
      name: 'portainer_stacks_list', title: 'List Portainer stacks', method: 'GET', route: 'servers/[serverId]/portainer/stacks',
      path: { serverId: 'server_id' }, readOnly: true, openWorld: true,
      description: 'Stacks Portainer manages for a server. Full access (a Full access API key or a signed-in user).',
      paging: true,
      properties: { ...paging(), server_id: SERVER_ID }, required: ['server_id'],
    }),
    def({
      name: 'portainer_import', title: 'Import a stack from Portainer', method: 'POST', route: 'servers/[serverId]/portainer/import',
      path: { serverId: 'server_id' }, destructive: true, openWorld: true,
      confirmText: 'Importing creates or replaces a Bosun stack from Portainer.',
      description: 'Import one Portainer stack (or a running container) into Bosun. Full access (a Full access API key or a signed-in user). Requires confirm: true.',
      properties: {
        server_id: SERVER_ID, name: str('Stack or container name.'), from: str('Source.', { enum: ['portainer', 'containers'] }),
        detach: bool('Detach it from Portainer.'),
      },
      required: ['server_id', 'name', 'from'],
    }),
    def({
      name: 'portainer_detach', title: 'Detach a Portainer stack', method: 'POST', route: 'servers/[serverId]/portainer/detach',
      path: { serverId: 'server_id' }, destructive: true, openWorld: true,
      confirmText: 'Detaching stops Portainer from managing the stack.',
      description: 'Detach a Portainer-managed stack. Full access (a Full access API key or a signed-in user); detaching this Bosun\'s own stack needs a signed-in user, not an API key. Requires confirm: true.',
      properties: { server_id: SERVER_ID, name: str('Stack name.') }, required: ['server_id', 'name'],
    }),
    def({
      name: 'server_power', title: 'Restart or shut down a server', method: 'POST', route: 'servers/[serverId]/power',
      path: { serverId: 'server_id' }, destructive: true, openWorld: true, keepConfirm: true,
      confirmText: 'Restarting or shutting down a host interrupts everything running on it.',
      description: 'Restart or shut down a server over SSH. Needs power.restart or power.shutdown. Requires confirm: true. A host whose widget guard reports it busy is refused with HOST_BUSY (or HOST_BUSY_UNKNOWN when a guard cannot tell) and nothing runs; only a signed-in person can override that, so retrying will not help until the work has finished.',
      properties: {
        server_id: SERVER_ID, action: str('What to do.', { enum: ['restart', 'shutdown'] }),
      },
      required: ['server_id', 'action'],
    }),
    def({
      name: 'server_wake', title: 'Wake a server', method: 'POST', route: 'servers/[serverId]/wake',
      path: { serverId: 'server_id' }, openWorld: true,
      description: 'Send a Wake-on-LAN packet to a server. Needs power.wake. Non-admins may only wake the server\'s own MACs.',
      properties: {
        server_id: SERVER_ID, action: str('wake (default) or install the wakeonlan utility (Full access).', { enum: ['wake', 'install'] }),
        mac_address: str('Optional MAC override (Full access only).'), broadcast: str('Optional broadcast address (Full access only).'),
      },
      required: ['server_id'],
    }),

    // ---- Cross-server transfers ------------------------------------------------------------------------------
    def({
      name: 'transfers_list', title: 'List cross-server transfers', method: 'GET', route: 'transfers', readOnly: true,
      description: 'Recent cross-server copy and move jobs (status, progress, result). A non-admin sees only their own; an admin may filter by user or list all.',
      query: ['userId', 'limit', 'status'],
      properties: {
        userId: str('Admin only: a user id, or all.'),
        limit: int('Maximum jobs to return (default 50, at most 200).', { minimum: 1, maximum: 200 }),
        status: str('Only this status.', { enum: ['queued', 'running', 'verifying', 'deleting', 'done', 'failed', 'cancelled'] }),
      },
    }),
    def({
      name: 'transfer_get', title: 'Get a cross-server transfer', method: 'GET', route: 'transfers/[id]',
      path: { id: 'transfer_id' }, readOnly: true,
      description: 'Status, progress and result of one transfer. Only its owner or an admin may read it.',
      properties: { transfer_id: ID('Transfer') }, required: ['transfer_id'],
    }),
    def({
      name: 'transfer_start', title: 'Start a cross-server copy or move', method: 'POST', route: 'transfers', destructive: true,
      description: 'Copy or move a file or folder from one managed server to another. The bytes travel host A -> SSH -> Bosun -> SSH -> host B, never through the client. Needs read access on the source, write access on the destination, and delete access on the source for a move. A move deletes the source only after every file is verified by content. Answers 202 with an id; poll transfer_get.',
      properties: {
        from: transferSide('path', 'source'),
        to: transferSide('dir', 'destination'),
        mode: str('copy or move.', { enum: ['copy', 'move'] }),
        conflict: str('What to do when the destination name exists (default skip).', { enum: ['skip', 'overwrite', 'rename'] }),
        preserveMtime: bool('Keep the source modified time when the host supports it (default true).'),
      },
      required: ['from', 'to', 'mode'],
    }),
    def({
      name: 'transfer_cancel', title: 'Cancel a cross-server transfer', method: 'POST', route: 'transfers/[id]/cancel',
      path: { id: 'transfer_id' },
      description: 'Stop a running transfer. Cancellation is refused once the source deletion has started, so the source cannot be left half deleted.',
      properties: { transfer_id: ID('Transfer') }, required: ['transfer_id'],
    }),
    def({
      name: 'transfer_delete_source', title: 'Delete the source of a finished transfer', method: 'POST', route: 'transfers/[id]/delete-source',
      path: { id: 'transfer_id' }, destructive: true, keepConfirm: true,
      confirmText: 'This permanently deletes source files whose copy was verified by content and is still at the destination, and only after checking that the destination is not the source itself.',
      description: 'Explicitly delete the source of a finished copy or an un-deleted move. Only files whose three hashes agreed are named. The destination is read once as a tree: a file is deleted only when its kind, size and modified time (or content hash) still match the verified copy; a missing, changed, truncated, unreadable or linked destination item is skipped, never deleted. Live probes prove the source and destination are not the same file or folder (two server entries can reach one storage); a same-file item is skipped, and a failed probe refuses the delete. The service-account retry also requires the widget account to list the source folder before a marker-absent answer is trusted. Unverified source items are never deleted. Needs delete access on the source and is audited on both servers.',
      properties: {
        transfer_id: ID('Transfer'),
        scope: str('verified: only files whose copy was verified by content.', { enum: ['verified'] }),
      },
      required: ['transfer_id', 'scope'],
    }),

    // ---- Schedules -------------------------------------------------------------------------------------------
    def({
      name: 'schedule_get', title: 'Get a schedule', method: 'GET', route: 'schedules/[id]',
      path: { id: 'schedule_id' }, readOnly: true,
      description: 'One schedule by id.',
      properties: { schedule_id: ID('Schedule') }, required: ['schedule_id'],
    }),
    def({
      name: 'schedule_update', title: 'Update a schedule', method: 'PATCH', route: 'schedules/[id]',
      path: { id: 'schedule_id' },
      description: 'Change a schedule (name, cron, timezone, enabled, options). Same body as PATCH /api/schedules/{id}.',
      properties: {
        schedule_id: ID('Schedule'), name: str('Name.'), widget_type: str('Widget type.'), schedule_kind: str('Schedule kind.'),
        server_id: str('Server id.'), resource_kind: str('Resource kind.', { enum: ['stack', 'container'] }), resource_name: str('Resource name.'),
        cron: str('Cron expression.'), timezone: str('IANA timezone.'),
        enabled: bool('Enabled.'), options: obj('Schedule options.'),
      },
      required: ['schedule_id'],
    }),
    def({
      name: 'schedule_delete', title: 'Delete a schedule', method: 'DELETE', route: 'schedules/[id]',
      path: { id: 'schedule_id' }, destructive: true,
      confirmText: 'Deleting a schedule stops future runs; its run history is removed.',
      description: 'Delete a schedule. Requires confirm: true.',
      properties: { schedule_id: ID('Schedule') }, required: ['schedule_id'],
    }),
    def({
      name: 'schedule_runs', title: 'Schedule run history', method: 'GET', route: 'schedules/[id]/runs',
      path: { id: 'schedule_id' }, query: ['limit', 'offset'], readOnly: true,
      description: 'A page of one schedule\'s run history, newest first.',
      properties: {
        schedule_id: ID('Schedule'), limit: int('Page size (default 25).', { minimum: 1, maximum: 100 }),
        offset: int('Rows to skip.', { minimum: 0 }),
      },
      required: ['schedule_id'],
    }),
    def({
      name: 'schedule_kinds', title: 'Schedule kinds', method: 'GET', route: 'schedules/kinds',
      query: ['server_id'], readOnly: true,
      description: 'The schedule kinds installed widgets declare that the caller may create on a server.',
      properties: { server_id: SERVER_ID }, required: ['server_id'],
    }),

    // ---- Reachability gates ----------------------------------------------------------------------------------
    def({
      name: 'reachability_gate_list', title: 'Dependency checks', method: 'GET', route: 'gates',
      readOnly: true,
      description: 'Every dependency check the caller may see, on every visible server: the URLs each watches, its mode and its last check.',
      properties: {},
    }),
    def({
      name: 'reachability_gates_server', title: 'Dependency checks on a server', method: 'GET', route: 'servers/[serverId]/gates',
      path: { serverId: 'server_id' }, readOnly: true,
      description: 'The dependency checks of one server that the caller may see.',
      properties: { server_id: SERVER_ID }, required: ['server_id'],
    }),
    def({
      name: 'reachability_gate_get', title: 'Get a dependency check', method: 'GET', route: 'servers/[serverId]/gates/[kind]/[name]',
      path: { serverId: 'server_id', kind: 'kind', name: 'name' }, readOnly: true,
      description: 'One dependency check: its URLs, mode, options and check state.',
      properties: {
        server_id: SERVER_ID,
        kind: str('Resource kind the widget declares (for example "container" or "vm").', { minLength: 1, maxLength: 32 }),
        name: str('Resource name.', { minLength: 1, maxLength: 128 }),
      },
      required: ['server_id', 'kind', 'name'],
    }),
    def({
      name: 'reachability_gate_set', title: 'Create or change a dependency check', method: 'PUT', route: 'servers/[serverId]/gates/[kind]/[name]',
      path: { serverId: 'server_id', kind: 'kind', name: 'name' }, openWorld: true,
      description: 'Create or replace the dependency check of one resource (same body as PUT /api/servers/{id}/gates/{kind}/{name}). It checks 1-10 URLs; mode "all" needs every URL, mode "any" needs one. It stops the resource after fail_after failed evaluations and starts it again after recover_after successful ones.',
      properties: {
        server_id: SERVER_ID,
        kind: str('Resource kind the widget declares (for example "container" or "vm").', { minLength: 1, maxLength: 32 }),
        name: str('Resource name.', { minLength: 1, maxLength: 128 }),
        widget_type: str('Widget type that declares the reachability check and start/stop actions.'),
        url: str('One absolute http or https URL (kept for compatibility; use urls for more than one).', { minLength: 1, maxLength: 500 }),
        urls: arr('The absolute http or https URLs the resource depends on (1-10).', { type: 'string', minLength: 1, maxLength: 500 }, { minItems: 1, maxItems: 10 }),
        mode: str('"all": every URL must answer (default); "any": one is enough.', { enum: ['all', 'any'] }),
        options: obj('Widget-specific check parameters, exactly the options its reachability block declares.'),
        interval_s: int('Seconds between checks (at least 10).', { minimum: 10, maximum: 3600 }),
        timeout_s: int('Seconds one check may take.', { minimum: 1, maximum: 120 }),
        fail_after: int('Consecutive failures before the resource is stopped.', { minimum: 1, maximum: 20 }),
        recover_after: int('Consecutive successes before a gate-stopped resource is started.', { minimum: 1, maximum: 20 }),
        accept: str('Accepted status ranges, e.g. "200-399".', { maxLength: 200 }),
        enabled: bool('Check the URL on the interval.'),
      },
      required: ['server_id', 'kind', 'name', 'widget_type'],
    }),
    def({
      name: 'reachability_gate_delete', title: 'Delete a dependency check', method: 'DELETE', route: 'servers/[serverId]/gates/[kind]/[name]',
      path: { serverId: 'server_id', kind: 'kind', name: 'name' }, destructive: true,
      confirmText: 'Deleting a check stops checking its URLs. A resource the check stopped stays stopped.',
      description: 'Delete one dependency check. Requires confirm: true.',
      properties: {
        server_id: SERVER_ID,
        kind: str('Resource kind the widget declares.', { minLength: 1, maxLength: 32 }),
        name: str('Resource name.', { minLength: 1, maxLength: 128 }),
      },
      required: ['server_id', 'kind', 'name'],
    }),
    def({
      name: 'reachability_gate_check', title: 'Run a dependency check now', method: 'POST', route: 'servers/[serverId]/gates/[kind]/[name]/check',
      path: { serverId: 'server_id', kind: 'kind', name: 'name' }, openWorld: true,
      description: 'Run a dependency check\'s URL checks once and return each URL\'s result. The stored gate state does not change.',
      properties: {
        server_id: SERVER_ID,
        kind: str('Resource kind the widget declares.', { minLength: 1, maxLength: 32 }),
        name: str('Resource name.', { minLength: 1, maxLength: 128 }),
      },
      required: ['server_id', 'kind', 'name'],
    }),

    // ---- Notifications ---------------------------------------------------------------------------------------
    def({
      name: 'notification_create', title: 'Post a notification', method: 'POST', route: 'notifications',
      description: 'Post a notification by hand (Full access). Body: title, message, severity, server_id, link.',
      properties: {
        title: str('Title.', { minLength: 1, maxLength: 200 }), message: str('Message.'),
        severity: str('Severity.', { enum: ['info', 'success', 'warning', 'critical'] }),
        server_id: str('Optional server id.'), link: str('Optional link.'),
      },
      required: ['title'],
    }),
    def({
      name: 'notifications_mark_read', title: 'Mark notifications read', method: 'PATCH', route: 'notifications',
      description: 'Mark one notification read (pass id) or every visible notification read (leave id out).',
      properties: { id: str('Notification id (leave out for all).'), read: { type: 'boolean', const: true, description: 'Must be true.' } },
      required: ['read'],
    }),
    def({
      name: 'notification_update', title: 'Update a notification', method: 'PATCH', route: 'notifications/[id]',
      path: { id: 'notification_id' },
      description: 'Mark one notification read, or put a dismissed one back in the bell.',
      properties: {
        notification_id: ID('Notification'), read: { type: 'boolean', const: true, description: 'Mark it read.' },
        dismissed: { type: 'boolean', const: false, description: 'Restore a dismissed notification.' },
        restore: { type: 'boolean', const: true, description: 'Restore a dismissed notification.' },
      },
      required: ['notification_id'],
    }),
    def({
      name: 'notification_delete', title: 'Dismiss a notification', method: 'DELETE', route: 'notifications/[id]',
      path: { id: 'notification_id' }, destructive: true,
      confirmText: 'Dismissing a notification hides it for everyone in the bell.',
      description: 'Dismiss (hide) one notification for everyone. Operators and up. Requires confirm: true.',
      properties: { notification_id: ID('Notification') }, required: ['notification_id'],
    }),
    def({
      name: 'notification_channels_list', title: 'List notification channels', method: 'GET', route: 'notification-channels',
      readOnly: true,
      description: 'Notification channels (webhooks, email). Their configs hold credentials; Full access only.',
    }),
    def({
      name: 'notification_channel_create', title: 'Create a notification channel', method: 'POST', route: 'notification-channels',
      description: 'Create a notification channel. Full access only.',
      properties: {
        name: str('Name.', { minLength: 1, maxLength: 100 }), type: str('Channel type.', { minLength: 1 }),
        config: obj('Channel configuration.'), enabled: bool('Enabled.'),
      },
      required: ['name', 'type'],
    }),

    // ---- Alert rules -----------------------------------------------------------------------------------------
    def({
      name: 'alert_rules_list', title: 'List alert rules', method: 'GET', route: 'alert-rules',
      query: [{ arg: 'enabled', trueValue: 'true' }], readOnly: true,
      description: 'Alert rules for the servers the caller may see.',
      paging: true,
      properties: { ...paging(), enabled: bool('Only enabled rules.') },
    }),
    def({
      name: 'alert_rule_create', title: 'Create an alert rule', method: 'POST', route: 'alert-rules',
      description: 'Create an alert rule. Full access only.',
      properties: {
        name: str('Rule name.', { minLength: 1, maxLength: 100 }), description: str('Description.'),
        metric: str('Metric id.'),
        condition: str('Comparison.', { enum: ['gt', 'gte', 'lt', 'lte'] }), threshold: { type: 'number', description: 'Threshold.' },
        server_id: str('Optional server id (omit for the whole fleet).'), severity: str('Severity.', { enum: ['info', 'warning', 'critical'] }),
        cooldown_sec: int('Cooldown seconds.', { minimum: 30 }), channels: arr('Channel ids.', { type: 'string' }),
        emails: arr('Email recipients.', { type: 'string' }), enabled: bool('Enabled.'),
      },
      required: ['name', 'metric', 'condition', 'threshold'],
    }),
    def({
      name: 'alert_rule_delete', title: 'Delete an alert rule (legacy)', method: 'DELETE', route: 'alert-rules',
      query: ['id'], destructive: true, confirmText: 'The alert rule stops evaluating.',
      description: 'Delete an alert rule by query id (legacy endpoint). Full access only. Requires confirm: true.',
      properties: { id: ID('Alert rule') }, required: ['id'],
    }),
    def({
      name: 'alert_rule_update', title: 'Update an alert rule', method: 'PATCH', route: 'alert-rules/[ruleId]',
      path: { ruleId: 'rule_id' },
      description: 'Update an alert rule. Full access only.',
      properties: {
        rule_id: ID('Alert rule'), enabled: bool('Enabled.'), threshold: { type: 'number', description: 'Threshold.' },
        name: str('Rule name.'), cooldown_sec: int('Cooldown seconds.', { minimum: 30 }),
        emails: arr('Email recipients.', { type: 'string' }),
      },
      required: ['rule_id'],
    }),
    def({
      name: 'alert_rule_delete_by_id', title: 'Delete an alert rule', method: 'DELETE', route: 'alert-rules/[ruleId]',
      path: { ruleId: 'rule_id' }, destructive: true, confirmText: 'The alert rule stops evaluating.',
      description: 'Delete one alert rule. Full access only. Requires confirm: true.',
      properties: { rule_id: ID('Alert rule') }, required: ['rule_id'],
    }),

    // ---- Access requests -------------------------------------------------------------------------------------
    def({
      name: 'access_requests_list', title: 'List access requests', method: 'GET', route: 'access-requests',
      query: [{ arg: 'mine', trueValue: '1' }, 'status', 'limit', { arg: 'summary', trueValue: '1' }], readOnly: true, paging: true,
      description: 'Access requests the caller may see: an API key sees only its own; a signed-in person who can decide sees everyone\'s. A long list is paged: pass offset/limit. Pass summary to cut each command, reason and result to a line (access_request_get returns one request in full).',
      properties: {
        mine: bool('Only my requests.'), summary: bool('One-line commands and no command output.'), status: str('Filter by status.', { enum: ['pending', 'approved', 'denied', 'expired', 'cancelled', 'failed'] }),
        ...paging(),
      },
    }),
    def({
      name: 'access_request_get', title: 'Get an access request', method: 'GET', route: 'access-requests/[id]',
      path: { id: 'request_id' }, query: ['wait'], readOnly: true,
      description: 'One access request. Pass wait (seconds, at most 50) to hold the call until it is decided.',
      properties: { request_id: ID('Request'), wait: int('Seconds to wait (at most 50).', { minimum: 1, maximum: 50 }) },
      required: ['request_id'],
    }),
    def({
      name: 'access_request_cancel', title: 'Cancel an access request', method: 'DELETE', route: 'access-requests/[id]',
      path: { id: 'request_id' },
      description: 'Cancel your own pending access request.',
      properties: { request_id: ID('Request') }, required: ['request_id'],
    }),

    // ---- Audit, permissions and groups -----------------------------------------------------------------------
    def({
      name: 'audit_logs_list', title: 'Audit log', method: 'GET', route: 'audit-logs',
      query: ['user_id', 'action', 'category', 'instance_id', 'limit', 'offset'], readOnly: true,
      description: 'Audit log entries, newest first. Full access only. Pass instance_id to see only the entries stamped with one test-lab instance id (secret, widget action and server provisioning entries carry instance_id in their details).',
      properties: {
        user_id: str('Filter by user id.'), action: str('Filter by action.'), category: str('Filter by category.'),
        instance_id: str('Filter by the exact instance_id in an entry\'s details.', { pattern: INSTANCE_ID_PATTERN, minLength: 1, maxLength: 64 }),
        limit: int('Page size (default 100).', { minimum: 1, maximum: 500 }), offset: int('Rows to skip.', { minimum: 0 }),
      },
    }),
    def({
      name: 'permissions_list', title: 'List permissions', method: 'GET', route: 'permissions', readOnly: true,
      description: 'Every permission that can be granted. Full access only (a Full access API key or a signed-in user).',
    }),
    def({
      name: 'permission_groups_list', title: 'List permission groups', method: 'GET', route: 'permission-groups',
      readOnly: true, description: 'Permission groups. Full access only (a Full access API key or a signed-in user).',
    }),
    def({
      name: 'permission_group_create', title: 'Create a permission group', method: 'POST', route: 'permission-groups',
      description: 'Create a permission group. Full access only (a Full access API key or a signed-in user).',
      properties: {
        name: str('Group name.', { minLength: 1, maxLength: 60 }), description: str('Description.'),
        grants: arr('Grants.', obj('A grant.')),
      },
      required: ['name'],
    }),
    def({
      name: 'permission_group_get', title: 'Get a permission group', method: 'GET', route: 'permission-groups/[groupId]',
      path: { groupId: 'group_id' }, readOnly: true,
      description: 'One permission group with its grants. Full access only (a Full access API key or a signed-in user).',
      properties: { group_id: ID('Group') }, required: ['group_id'],
    }),
    def({
      name: 'permission_group_update', title: 'Update a permission group', method: 'PATCH', route: 'permission-groups/[groupId]',
      path: { groupId: 'group_id' },
      description: 'Change a permission group\'s name, description or grants. Full access only (a Full access API key or a signed-in user).',
      properties: {
        group_id: ID('Group'), name: str('Group name.'), description: str('Description.'),
        grants: arr('Grants.', obj('A grant.')),
      },
      required: ['group_id'],
    }),
    def({
      name: 'permission_group_delete', title: 'Delete a permission group', method: 'DELETE', route: 'permission-groups/[groupId]',
      path: { groupId: 'group_id' }, destructive: true,
      confirmText: 'Deleting a permission group removes the grants it holds.',
      description: 'Delete a permission group. Full access only (a Full access API key or a signed-in user). Requires confirm: true.',
      properties: { group_id: ID('Group') }, required: ['group_id'],
    }),
    def({
      name: 'server_groups_list', title: 'List server groups', method: 'GET', route: 'server-groups',
      readOnly: true, description: 'Server groups. Full access only (a Full access API key or a signed-in user).',
    }),
    def({
      name: 'server_group_create', title: 'Create a server group', method: 'POST', route: 'server-groups',
      description: 'Create a server group. Full access only (a Full access API key or a signed-in user).',
      properties: {
        name: str('Group name.', { minLength: 1, maxLength: 60 }), description: str('Description.'),
        server_ids: arr('Server ids.', { type: 'string' }),
      },
      required: ['name'],
    }),
    def({
      name: 'server_group_update', title: 'Update a server group', method: 'PATCH', route: 'server-groups/[groupId]',
      path: { groupId: 'group_id' },
      description: 'Change a server group\'s name, description or members. Full access only (a Full access API key or a signed-in user).',
      properties: {
        group_id: ID('Group'), name: str('Group name.'), description: str('Description.'),
        server_ids: arr('Server ids.', { type: 'string' }),
      },
      required: ['group_id'],
    }),
    def({
      name: 'server_group_delete', title: 'Delete a server group', method: 'DELETE', route: 'server-groups/[groupId]',
      path: { groupId: 'group_id' }, destructive: true, confirmText: 'The group and its memberships are removed.',
      description: 'Delete a server group. Full access only (a Full access API key or a signed-in user). Requires confirm: true.',
      properties: { group_id: ID('Group') }, required: ['group_id'],
    }),

    // ---- SSH keys --------------------------------------------------------------------------------------------
    def({
      name: 'ssh_keys_list', title: 'List SSH keys', method: 'GET', route: 'ssh-keys', readOnly: true,
      description: 'SSH keys stored by Bosun. Full access only.',
    }),
    def({
      name: 'ssh_key_create', title: 'Add an SSH key', method: 'POST', route: 'ssh-keys',
      description: 'Add an SSH key pair. Full access only.',
      properties: {
        name: str('Key name.', { minLength: 1, maxLength: 100 }), public_key: str('Public key.'),
        private_key: str('Private key.'), passphrase: str('Passphrase, if any.'),
      },
      required: ['name', 'public_key', 'private_key'],
    }),
    def({
      name: 'ssh_key_get', title: 'Get an SSH key', method: 'GET', route: 'ssh-keys/[keyId]',
      path: { keyId: 'key_id' }, readOnly: true,
      description: 'One SSH key\'s public details. Full access only.',
      properties: { key_id: ID('Key') }, required: ['key_id'],
    }),
    def({
      name: 'ssh_key_delete', title: 'Delete an SSH key', method: 'DELETE', route: 'ssh-keys/[keyId]',
      path: { keyId: 'key_id' }, destructive: true, confirmText: 'Servers using this key lose their access.',
      description: 'Delete an SSH key. Full access only. Requires confirm: true.',
      properties: { key_id: ID('Key') }, required: ['key_id'],
    }),
    def({
      name: 'ssh_key_generate', title: 'Generate an SSH key', method: 'POST', route: 'ssh-keys/generate',
      description: 'Generate a new SSH key pair. Full access only.',
      properties: { name: str('Key name.') },
    }),

    // ---- Users and API keys ----------------------------------------------------------------------------------
    def({
      name: 'users_list', title: 'List users', method: 'GET', route: 'users', readOnly: true,
      description: 'User accounts. Full access only (a Full access API key or a signed-in user).',
    }),
    def({
      name: 'user_create', title: 'Create a user', method: 'POST', route: 'users',
      description: 'Create a user. Full access only (a Full access API key or a signed-in user).',
      properties: {
        username: str('Username.', { minLength: 1, maxLength: 64 }), password: str('Password.'),
        role: str('Access level.', { enum: ['viewer', 'operator', 'admin'] }), display_name: str('Display name.'), email: str('Email.'),
      },
      required: ['username', 'password'],
    }),
    def({
      name: 'user_update', title: 'Update a user', method: 'PATCH', route: 'users/[userId]',
      path: { userId: 'user_id' },
      description: 'Change a user\'s name, email, role, password or disabled state. Full access only (a Full access API key or a signed-in user).',
      properties: {
        user_id: ID('User'), display_name: str('Display name.'), email: str('Email.'), password: str('New password.'),
        role: str('Access level.', { enum: ['viewer', 'operator', 'admin'] }), disabled: bool('Disable the account.'),
      },
      required: ['user_id'],
    }),
    def({
      name: 'user_delete', title: 'Delete a user', method: 'DELETE', route: 'users/[userId]',
      path: { userId: 'user_id' }, destructive: true,
      confirmText: 'The account and its sessions are removed, and the API keys it created are revoked.',
      description: 'Delete a user and revoke the API keys they created. Full access only (a Full access API key or a signed-in user). Requires confirm: true.',
      properties: { user_id: ID('User') }, required: ['user_id'],
    }),
    def({
      name: 'user_set_groups', title: 'Set a user\'s permission groups', method: 'PUT', route: 'users/[userId]/groups',
      path: { userId: 'user_id' },
      description: 'Replace a user\'s permission groups. Full access only (a Full access API key or a signed-in user).',
      properties: { user_id: ID('User'), group_ids: arr('Group ids.', { type: 'string' }) },
      required: ['user_id', 'group_ids'],
    }),

    // ---- Dashboards ------------------------------------------------------------------------------------------
    def({
      name: 'dashboards_list', title: 'List dashboards', method: 'GET', route: 'dashboards',
      query: ['type'], readOnly: true, paging: true,
      description: 'Dashboards the caller may see. A long list is paged: pass offset/limit.',
      properties: { type: str('Filter by dashboard type.', { enum: ['home', 'server', 'custom'] }), ...paging() },
    }),
    def({
      name: 'dashboard_create', title: 'Create a dashboard', method: 'POST', route: 'dashboards',
      description: 'Create a custom dashboard. Needs dashboards.edit.',
      properties: { name: str('Name.', { minLength: 1 }), icon: str('Icon name.') },
      required: ['name'],
    }),
    def({
      name: 'dashboards_reorder', title: 'Reorder dashboards', method: 'PATCH', route: 'dashboards',
      description: 'Reorder custom dashboards (first id shown first). Home and server dashboards in the list are ignored; an id that does not exist is an error. Needs dashboards.edit.',
      properties: { order: arr('Dashboard ids, first shown first.', { type: 'string' }, { minItems: 1 }) },
      required: ['order'],
    }),
    def({
      name: 'dashboard_get', title: 'Get a dashboard', method: 'GET', route: 'dashboards/[dashboardId]',
      path: { dashboardId: 'dashboard_id' }, readOnly: true,
      description: 'One dashboard with its widgets.',
      properties: { dashboard_id: ID('Dashboard') }, required: ['dashboard_id'],
    }),
    def({
      name: 'dashboard_update', title: 'Update a dashboard', method: 'PATCH', route: 'dashboards/[dashboardId]',
      path: { dashboardId: 'dashboard_id' },
      description: 'Rename or re-icon a custom dashboard. Needs dashboards.edit.',
      properties: {
        dashboard_id: ID('Dashboard'), name: str('Name.'), icon: str('Icon name.'), sort_order: int('Sort order.'),
      },
      required: ['dashboard_id'],
    }),
    def({
      name: 'dashboard_delete', title: 'Delete a dashboard', method: 'DELETE', route: 'dashboards/[dashboardId]',
      path: { dashboardId: 'dashboard_id' }, destructive: true, confirmText: 'The dashboard and its widgets are removed.',
      description: 'Delete a custom dashboard. Needs dashboards.edit. Requires confirm: true.',
      properties: { dashboard_id: ID('Dashboard') }, required: ['dashboard_id'],
    }),
    def({
      name: 'dashboard_layout_update', title: 'Update a dashboard layout', method: 'PATCH', route: 'dashboards/[dashboardId]/layout',
      path: { dashboardId: 'dashboard_id' },
      description: 'Save widget positions for a breakpoint. Needs dashboards.edit.',
      properties: {
        dashboard_id: ID('Dashboard'), breakpoint: str('Breakpoint.', { enum: ['xxl', 'xl', 'lg', 'md', 'sm', 'xs', 'xxs'] }),
        layout: arr('Widget rects.', obj('A rect.', { properties: { widgetId: { type: 'string' }, x: { type: 'integer' }, y: { type: 'integer' }, w: { type: 'integer' }, h: { type: 'integer' } } })),
        mode: str('Update mode.', { enum: ['edit', 'everywhere', 'reset'] }),
      },
      required: ['dashboard_id'],
    }),
    def({
      name: 'dashboard_widgets_list', title: 'List a dashboard\'s widgets', method: 'GET', route: 'dashboards/[dashboardId]/widgets',
      path: { dashboardId: 'dashboard_id' }, readOnly: true,
      description: 'Widgets on one dashboard.',
      paging: true,
      properties: { ...paging(), dashboard_id: ID('Dashboard') }, required: ['dashboard_id'],
    }),
    def({
      name: 'dashboard_widget_add', title: 'Add a widget to a dashboard', method: 'POST', route: 'dashboards/[dashboardId]/widgets',
      path: { dashboardId: 'dashboard_id' },
      description: 'Add a widget instance to a dashboard. Needs dashboards.edit and the widget\'s data permission.',
      properties: {
        dashboard_id: ID('Dashboard'), widget_type: str('Widget type.'), server_id: SERVER_ID,
        config: obj('Widget config.'), title_override: str('Title.'), grid_x: int('X in fine grid columns (48 at lg).'), grid_y: int('Y in fine grid rows.'), grid_w: int('Width in fine grid columns (half the old step).'), grid_h: int('Height in fine grid rows (half the old step).'),
      },
      required: ['dashboard_id', 'widget_type', 'server_id'],
    }),

    // ---- Widget instances ------------------------------------------------------------------------------------
    def({
      name: 'widget_instances_list', title: 'List widget instances', method: 'GET', route: 'widgets/instances',
      query: ['type'], readOnly: true, paging: true,
      description: 'Every placement of one widget type that the caller may open, across the servers and dashboards they may see. A long list is paged: pass offset/limit.',
      properties: {
        type: str('The widget type whose placements to list (see widget_definitions_list).', { minLength: 1, maxLength: 64 }),
        ...paging(),
      },
      required: ['type'],
    }),
    def({
      name: 'widget_screens_list', title: 'List widget screens', method: 'GET', route: 'widgets/screens',
      readOnly: true, description: 'Screens declared by installed widget packages.',
    }),
    def({
      name: 'widget_get', title: 'Get a widget', method: 'GET', route: 'widgets/[widgetId]',
      path: { widgetId: 'widget_id' }, readOnly: true,
      description: 'One widget instance.',
      properties: { widget_id: ID('Widget') }, required: ['widget_id'],
    }),
    def({
      name: 'widget_update', title: 'Update a widget', method: 'PATCH', route: 'widgets/[widgetId]',
      path: { widgetId: 'widget_id' },
      description: 'Change a widget\'s config, title or size. Needs dashboards.edit.',
      properties: {
        widget_id: ID('Widget'), config: obj('Widget config.'), title_override: str('Title.'),
        grid_x: int('X in fine grid columns (48 at lg).'), grid_y: int('Y in fine grid rows.'), grid_w: int('Width in fine grid columns (half the old step).'), grid_h: int('Height in fine grid rows (half the old step).'),
      },
      required: ['widget_id'],
    }),
    def({
      name: 'widget_delete', title: 'Delete a widget', method: 'DELETE', route: 'widgets/[widgetId]',
      path: { widgetId: 'widget_id' }, destructive: true, confirmText: 'The widget is removed from its dashboard.',
      description: 'Delete a widget instance. Needs dashboards.edit. Requires confirm: true.',
      properties: { widget_id: ID('Widget') }, required: ['widget_id'],
    }),
    def({
      name: 'widget_settings_get', title: 'Get widget settings', method: 'GET', route: 'widgets/[widgetId]/settings',
      path: { widgetId: 'widget_id' }, readOnly: true,
      description: 'A widget\'s settings, including its config schema.',
      properties: { widget_id: ID('Widget') }, required: ['widget_id'],
    }),
    def({
      name: 'widget_settings_update', title: 'Update widget settings', method: 'PUT', route: 'widgets/[widgetId]/settings',
      path: { widgetId: 'widget_id' },
      description: 'Save a widget\'s settings. Needs dashboards.edit.',
      properties: {
        widget_id: ID('Widget'), config: obj('Widget config.'), display_name: str('Display name.'),
        poll_interval_sec: int('Server poll interval (Full access).', { minimum: 5, maximum: 3600 }),
        enabled: bool('Server polling (Full access).'), grid_w: int('Width in fine grid columns (half the old step).'), grid_h: int('Height in fine grid rows (half the old step).'),
      },
      required: ['widget_id'],
    }),
    def({
      name: 'widget_data_get', title: 'Get widget data', method: 'GET', route: 'widgets/[widgetId]/data',
      path: { widgetId: 'widget_id' }, query: [{ arg: 'force', trueValue: 'true' }], readOnly: true,
      description: 'The data a widget renders. Pass force=true to refresh (needs servers.refresh).',
      paging: true,
      properties: { ...paging(), widget_id: ID('Widget'), force: bool('Force a refresh.') },
      required: ['widget_id'],
    }),

    // ---- Package credentials (public fields only; secrets are write-only) -----------------------------------
    def({
      name: 'credentials_list', title: 'List package credentials', method: 'GET', route: 'widgets/[widgetId]/credentials',
      path: { widgetId: 'widget_type' }, query: ['kind', 'server_id'], readOnly: true,
      description: 'Credential entries of a widget package (for example Git access or backup destinations): public fields, whether each secret is set, the server scope and last use. Never a secret value.',
      paging: true,
      properties: { ...paging(),
        widget_type: str('The widget type of the package (see widget_instances_list).', { minLength: 1, maxLength: 64 }),
        kind: str('One credential kind; leave out for every kind you may view.'),
        server_id: SERVER_ID,
      },
      required: ['widget_type'],
    }),
    def({
      name: 'credentials_servers_list', title: 'List credential server choices', method: 'GET', route: 'widgets/[widgetId]/credentials/servers',
      path: { widgetId: 'widget_type' }, readOnly: true,
      description: 'The servers a credential entry may be scoped to (the ones the caller may see).',
      paging: true,
      properties: { ...paging(), widget_type: str('The widget type of the package.', { minLength: 1, maxLength: 64 }) },
      required: ['widget_type'],
    }),
    def({
      name: 'credentials_create', title: 'Create a package credential', method: 'POST', route: 'widgets/[widgetId]/credentials',
      path: { widgetId: 'widget_type' },
      description: 'Create one credential entry. Needs the credential kind\'s permission on every server it applies to. Secrets are write-only and never returned.',
      properties: {
        widget_type: str('The widget type of the package.', { minLength: 1, maxLength: 64 }),
        kind: str('Credential kind id.', { minLength: 1, maxLength: 40 }),
        name: str('Display name.', { minLength: 1, maxLength: 80 }),
        fields: obj('Public field id -> value.'),
        secrets: obj('Secret field id -> value (write-only).'),
        servers: arr('Servers the entry applies to (empty: every server, where the kind allows it).', { type: 'string' }),
        isDefault: bool('Make it the default for its servers (when the kind has a per-server default).'),
      },
      required: ['widget_type', 'kind', 'name'],
    }),
    def({
      name: 'credentials_update', title: 'Update a package credential', method: 'PUT', route: 'widgets/[widgetId]/credentials',
      path: { widgetId: 'widget_type' },
      description: 'Edit one credential entry. Leave a secret out (or send "") to keep it unchanged. Needs the credential kind\'s permission.',
      properties: {
        widget_type: str('The widget type of the package.', { minLength: 1, maxLength: 64 }),
        kind: str('Credential kind id.', { minLength: 1, maxLength: 40 }),
        id: ID('Credential'),
        name: str('Display name.', { minLength: 1, maxLength: 80 }),
        fields: obj('Public field id -> value.'),
        secrets: obj('Secret field id -> value (write-only).'),
        servers: arr('Servers the entry applies to.', { type: 'string' }),
        isDefault: bool('Make it the default for its servers.'),
      },
      required: ['widget_type', 'kind', 'id'],
    }),
    def({
      name: 'credentials_delete', title: 'Delete a package credential', method: 'DELETE', route: 'widgets/[widgetId]/credentials',
      path: { widgetId: 'widget_type' }, query: ['kind', 'id'], destructive: true,
      confirmText: 'The credential entry and its stored secrets are removed.',
      description: 'Delete one credential entry. Needs the credential kind\'s permission. Requires confirm: true.',
      properties: {
        widget_type: str('The widget type of the package.', { minLength: 1, maxLength: 64 }),
        kind: str('Credential kind id.', { minLength: 1, maxLength: 40 }),
        id: ID('Credential'),
      },
      required: ['widget_type', 'kind', 'id'],
    }),

    // ---- Widget definitions and runtime ----------------------------------------------------------------------
    def({
      name: 'widget_definitions_list', title: 'List widget definitions', method: 'GET', route: 'widget-definitions',
      query: ['serverId'], readOnly: true, paging: true,
      description: 'Built-in and custom widget definitions (optionally for one server\'s platform). A long list is paged: pass offset/limit.',
      properties: { serverId: str('Optional server id.'), ...paging() },
    }),
    def({
      name: 'widget_definition_get', title: 'Get a widget definition', method: 'GET', route: 'widget-definitions/[type]',
      path: { type: 'widget_type' }, readOnly: true,
      description: 'One custom widget definition.',
      properties: { widget_type: ID('Widget type') }, required: ['widget_type'],
    }),
    def({
      name: 'widget_definition_update', title: 'Update a widget definition', method: 'PATCH', route: 'widget-definitions/[type]',
      path: { type: 'widget_type' },
      description: 'Change a custom widget definition. Full access only.',
      properties: { widget_type: ID('Widget type') }, required: ['widget_type'],
    }),
    def({
      name: 'widget_definition_delete', title: 'Delete a widget definition', method: 'DELETE', route: 'widget-definitions/[type]',
      path: { type: 'widget_type' }, destructive: true, confirmText: 'The custom widget type is removed.',
      description: 'Delete a custom widget definition. Full access only. Requires confirm: true.',
      properties: { widget_type: ID('Widget type') }, required: ['widget_type'],
    }),
    def({
      name: 'widget_runtime_get', title: 'Get a widget runtime spec', method: 'GET', route: 'widget-runtime/[type]',
      path: { type: 'widget_type' }, readOnly: true,
      description: 'The public runtime spec of a package widget (how to draw it and its actions).',
      properties: { widget_type: ID('Widget type') }, required: ['widget_type'],
    }),

    // ---- Widget jobs -----------------------------------------------------------------------------------------
    def({
      name: 'widget_jobs_list', title: 'List widget jobs', method: 'GET', route: 'widget-jobs',
      readOnly: true, paging: true,
      description: 'Recent widget jobs (tasks) the caller may see. A long list is paged: pass offset/limit.',
      properties: { ...paging() },
    }),
    def({
      name: 'widget_job_get', title: 'Get a widget job', method: 'GET', route: 'widget-jobs/[jobId]',
      path: { jobId: 'job_id' }, readOnly: true,
      description: 'One widget job.',
      properties: { job_id: ID('Job') }, required: ['job_id'],
    }),
    def({
      name: 'widget_job_update', title: 'Update a widget job', method: 'PATCH', route: 'widget-jobs/[jobId]',
      path: { jobId: 'job_id' },
      description: 'Dismiss or restore a finished widget job in the caller\'s task list.',
      properties: { job_id: ID('Job'), dismissed: bool('Dismiss it.') },
      required: ['job_id'],
    }),
    def({
      name: 'widget_job_origin', title: 'Widget job origin', method: 'GET', route: 'widget-jobs/[jobId]/origin',
      path: { jobId: 'job_id' }, readOnly: true,
      description: 'Which widget, dashboard and screen started a widget job.',
      properties: { job_id: ID('Job') }, required: ['job_id'],
    }),
    def({
      name: 'widget_job_latest', title: 'Widget job for a widget', method: 'GET', route: 'servers/[serverId]/widget-jobs/[widgetType]',
      path: { serverId: 'server_id', widgetType: 'widget_type' }, query: ['id'], readOnly: true,
      description: 'The newest job (running or finished) for one widget on a server, or ?id=... for a specific job. Needs the widget\'s data permission.',
      properties: { server_id: SERVER_ID, widget_type: ID('Widget type'), id: ID('Job') },
      required: ['server_id', 'widget_type'],
    }),
    def({
      name: 'widget_job_cancel', title: 'Cancel a widget job', method: 'POST', route: 'servers/[serverId]/widget-jobs/[widgetType]/[jobId]/cancel',
      path: { serverId: 'server_id', widgetType: 'widget_type', jobId: 'job_id' }, destructive: true,
      confirmText: 'Stopping the job may leave the action half done.',
      description: 'Cancel a running widget job. Whoever started it may cancel it; anyone else needs the action\'s permission. Requires confirm: true.',
      properties: { server_id: SERVER_ID, widget_type: ID('Widget type'), job_id: ID('Job') },
      required: ['server_id', 'widget_type', 'job_id'],
    }),

    // ---- Widget packages -------------------------------------------------------------------------------------
    def({
      name: 'widget_packages_list', title: 'List widget packages', method: 'GET', route: 'widget-packages',
      readOnly: true, description: 'Installed widget packages and where packages are listed from. Full access (a Full access API key or a signed-in user).',
    }),
    def({
      name: 'widget_package_delete', title: 'Remove a widget package', method: 'DELETE', route: 'widget-packages/[id]',
      path: { id: 'package_id' }, query: [{ arg: 'remove_widgets', trueValue: '1' }], destructive: true,
      confirmText: 'The package and its code are removed; pass remove_widgets=true to remove its widgets too.',
      description: 'Remove an installed widget package. Full access (a Full access API key or a signed-in user). Requires confirm: true.',
      properties: { package_id: ID('Package'), remove_widgets: bool('Remove its widgets too.') },
      required: ['package_id'],
    }),
    def({
      name: 'widget_package_export', title: 'Export a widget package', method: 'GET', route: 'widget-packages/[id]/export',
      path: { id: 'package_id' }, readOnly: true, binary: 'raw',
      description: 'Export an installed package as a zip, returned as base64 text (content_base64). Full access (a Full access API key or a signed-in user).',
      properties: { package_id: ID('Package') }, required: ['package_id'],
    }),
    def({
      name: 'widget_package_secrets_list', title: 'List a package\'s secrets', method: 'GET', route: 'widget-packages/[id]/secrets',
      path: { id: 'package_id' }, readOnly: true,
      description: 'The secrets a widget package declares and whether each is set. Values are never returned. Full access (a Full access API key or a signed-in user).',
      paging: true,
      properties: { ...paging(), package_id: ID('Package') }, required: ['package_id'],
    }),
    def({
      name: 'widget_package_secret_set', title: 'Set a package secret', method: 'PUT', route: 'widget-packages/[id]/secrets',
      path: { id: 'package_id' },
      description: 'Set one of a widget package\'s declared secrets. The value is stored encrypted and is never returned by any tool. Full access (a Full access API key or a signed-in user).',
      properties: {
        package_id: ID('Package'), id: str('Secret id declared by the package.', { minLength: 1 }),
        value: str('Secret value. It is never echoed back.'),
      },
      required: ['package_id', 'id', 'value'],
    }),
    def({
      name: 'widget_package_secret_delete', title: 'Delete a package secret', method: 'DELETE', route: 'widget-packages/[id]/secrets',
      path: { id: 'package_id' }, query: ['id'], destructive: true,
      confirmText: 'The stored secret is removed.',
      description: 'Remove one of a widget package\'s declared secrets. Full access (a Full access API key or a signed-in user). Requires confirm: true.',
      properties: { package_id: ID('Package'), id: str('Secret id declared by the package.', { minLength: 1 }) },
      required: ['package_id', 'id'],
    }),
    def({
      name: 'widget_packages_available', title: 'List available widget packages', method: 'GET', route: 'widget-packages/available',
      query: [{ arg: 'refresh', trueValue: '1' }], readOnly: true,
      description: 'Packages offered by the configured repository and branch, with install/upgrade state, required widget API levels, blocked updates and the cluster level. Full access (a Full access API key or a signed-in user).',
      properties: { refresh: bool('Skip the 5-minute cache.') },
    }),
    def({
      name: 'widget_package_import', title: 'Import a widget package', method: 'POST', route: 'widget-packages/import',
      query: [{ arg: 'replace', trueValue: '1' }, { arg: 'dry_run', trueValue: '1' }], binary: 'raw', destructive: true,
      confirmText: 'Importing installs the package\'s code and widgets on this Bosun.',
      description: 'Import a widget package zip. Send the zip as base64 in content_base64. Full access (a Full access API key or a signed-in user). Requires confirm: true.',
      properties: {
        content_base64: str('The package zip, base64-encoded.', { minLength: 1 }), replace: bool('Replace an installed version.'),
        dry_run: bool('Validate and review without installing.'),
      },
      required: ['content_base64'],
    }),
    def({
      name: 'widget_package_install', title: 'Install a widget package', method: 'POST', route: 'widget-packages/install',
      destructive: true, confirmText: 'Installing runs the package\'s code on this Bosun.',
      description: 'Install or upgrade a package from the configured branch, after reviewing it. Full access (a Full access API key or a signed-in user). Requires confirm: true.',
      properties: {
        id: str('Package id.'), version: str('Reviewed version.'), manifestHash: str('Reviewed manifest hash (64 hex).'),
        replace: bool('Replace an installed package that came from another repository.'),
      },
      required: ['id', 'version', 'manifestHash'],
    }),
    def({
      name: 'widget_packages_settings_update', title: 'Set the widget package source', method: 'PUT', route: 'widget-packages/settings',
      description: 'Choose the repository and/or branch packages are listed from. Full access (a Full access API key or a signed-in user).',
      properties: {
        repo_id: str('Repository id (see widget_repositories_list).'),
        ref: str('Branch to list packages from.'),
      },
    }),
    def({
      name: 'widget_repositories_list', title: 'List widget repositories', method: 'GET', route: 'widget-repositories',
      readOnly: true, description: 'The repositories widget packages can be listed from. Full access (a Full access API key or a signed-in user).',
    }),
    def({
      name: 'widget_repository_create', title: 'Add a widget repository', method: 'POST', route: 'widget-repositories',
      openWorld: true,
      description: 'Add a GitHub repository to the widget package sources. Public repositories work as they are; a private repository needs an access token set from Settings, Widgets (a signed-in user writes the token, never an API key). Full access (a Full access API key or a signed-in user).',
      properties: {
        name: str('Display name (defaults to owner/name).'), repo: str('GitHub repository as owner/name or a github.com URL.'),
        path: str('Folder holding the packages (default widgets).'),
        stable_ref: str('Branch behind the Stable channel (default main).'), dev_ref: str('Branch behind the Dev channel (default dev).'),
      },
      required: ['repo'],
    }),
    def({
      name: 'widget_repositories_import', title: 'Import widget repositories', method: 'POST', route: 'widget-repositories/import',
      openWorld: true,
      description: 'Add repositories from text, one `[name =] owner/name-or-URL [path] [stable] [dev]` per line. Full access (a Full access API key or a signed-in user).',
      properties: { text: str('Repository list.', { minLength: 1 }) }, required: ['text'],
    }),
    def({
      name: 'widget_repository_delete', title: 'Remove a widget repository', method: 'DELETE', route: 'widget-repositories/[id]',
      path: { id: 'repository_id' }, destructive: true,
      confirmText: 'The repository leaves the list; packages already installed from it stay installed.',
      description: 'Remove a repository from the widget package sources. The built-in Bosun repository cannot be removed. Full access (a Full access API key or a signed-in user). Requires confirm: true.',
      properties: { repository_id: ID('Repository') }, required: ['repository_id'],
    }),

    // ---- Settings, system, database and cluster --------------------------------------------------------------
    def({
      name: 'collection_mode_get', title: 'Get the metric collection mode', method: 'GET', route: 'os-packages/collection-mode',
      readOnly: true, description: 'How the poller collects metrics: legacy (default), shadow (compare both) or package. Admin only.',
    }),
    def({
      name: 'collection_mode_update', title: 'Set the metric collection mode', method: 'PUT', route: 'os-packages/collection-mode',
      description: 'Change how the poller collects metrics. Shadow writes the legacy result and also runs the package path on the same poll, which doubles the SSH commands per poll. Admin only.',
      properties: { mode: str('Collection mode.', { enum: ['legacy', 'shadow', 'package'] }) }, required: ['mode'],
    }),
    def({
      name: 'smtp_settings_get', title: 'Get SMTP settings', method: 'GET', route: 'settings/smtp',
      readOnly: true, description: 'SMTP settings (the password is not returned). Full access only.',
    }),
    def({
      name: 'smtp_settings_update', title: 'Update SMTP settings', method: 'PUT', route: 'settings/smtp',
      description: 'Update SMTP settings. Full access only.',
      properties: {
        enabled: bool('Enable email.'), host: str('SMTP host.'), port: int('Port.', { minimum: 1, maximum: 65535 }),
        security: str('Connection security.', { enum: ['none', 'starttls', 'tls'] }),
        user: str('SMTP username.'), password: str('Password (never returned).'), clear_password: bool('Remove the stored password.'),
        from: str('From address.'), app_url: str('App URL used in links.'),
      },
    }),
    def({
      name: 'smtp_test', title: 'Send a test email', method: 'POST', route: 'settings/smtp/test',
      openWorld: true, description: 'Send a test email to verify SMTP settings. Full access only.',
      properties: { to: str('Recipient address.') },
    }),
    def({
      name: 'wol_settings_get', title: 'Get Wake-on-LAN settings', method: 'GET', route: 'settings/wol',
      readOnly: true, description: 'Wake-on-LAN settings. Full access only.',
    }),
    def({
      name: 'wol_settings_update', title: 'Update Wake-on-LAN settings', method: 'PUT', route: 'settings/wol',
      description: 'Update where magic packets are sent from. Full access only.',
      properties: {
        sender: str('Sender mode.', { enum: ['auto', 'local_server', 'container'] }),
        local_server_id: str('Local server id.'), node_host_server_id: str('Node host server id.'),
      },
    }),
    def({
      name: 'os_provisioning_mode_get', title: 'Get the OS provisioning mode', method: 'GET', route: 'os-packages/provisioning-mode',
      readOnly: true, description: 'How new servers are provisioned: legacy code or the steps in the OS package. Admin only.',
    }),
    def({
      name: 'os_provisioning_mode_update', title: 'Set the OS provisioning mode', method: 'PUT', route: 'os-packages/provisioning-mode',
      description: 'Switch how new servers are provisioned. Test on a throwaway host first. Admin only.',
      properties: { mode: str('Provisioning mode.', { enum: ['legacy', 'package'] }) },
      required: ['mode'],
    }),
    def({
      name: 'system_health', title: 'System health', method: 'GET', route: 'system/health',
      readOnly: true, description: 'Bosun host health: disk, memory, database and services.',
    }),
    def({
      name: 'update_config', title: 'Configure updates', method: 'PUT', route: 'system/update',
      description: 'Change the update channel, image or web port. Full access (a Full access API key or a signed-in user).',
      properties: {
        image: str('Image.'), channel: str('Channel.'), web_port: int('Web port.', { minimum: 1, maximum: 65535 }),
      },
    }),
    def({
      name: 'update_action', title: 'Check, re-check, start or roll back an update', method: 'POST', route: 'system/update',
      destructive: true, keepConfirm: true,
      confirmText: 'Starting a rollout restarts Bosun nodes; a rollback replaces the running version.',
      description: 'Check for an update, ask every node to look again for the server its container runs on, start a rollout or roll back. Full access (a Full access API key or a signed-in user). Requires confirm: true (check and recheck ignore it). A rollback may also roll widget packages back: packages is "none" (default), "all", or a list of package ids (GET system/update lists the incompatible ones).',
      properties: {
        action: str('What to do.', { enum: ['check', 'recheck', 'start', 'rollback'] }), target: str('Target commit or version for a rollout.'),
        packages: {
          description: 'Widget packages to roll back: "none" (default), "all", or a list of package ids.',
          anyOf: [
            { type: 'string', enum: ['none', 'all'] },
            { type: 'array', items: { type: 'string' }, maxItems: 100 },
          ],
        },
      },
      required: ['action'],
    }),
    def({
      name: 'cluster_status', title: 'Cluster status', method: 'GET', route: 'cluster/status',
      readOnly: true, description: 'Cluster status: nodes, leader and reachability.',
    }),
    def({
      name: 'cluster_nodes', title: 'Cluster nodes', method: 'GET', route: 'cluster/nodes',
      readOnly: true, description: 'Cluster nodes.',
    }),
    def({
      name: 'cluster_config', title: 'Cluster configuration', method: 'GET', route: 'cluster/config',
      readOnly: true, description: 'Cluster configuration. Full access (a Full access API key or a signed-in user).',
    }),
    def({
      name: 'cluster_action', title: 'Change the cluster', method: 'POST', route: 'cluster/actions',
      destructive: true, keepConfirm: true, openWorld: true,
      confirmText: 'Enabling clustering or removing a node changes which database nodes serve requests.',
      description: 'Enable clustering, add or remove a node. action and confirm: true required. Full access (a Full access API key or a signed-in user).',
      properties: {
        action: str('Action.', { enum: ['enable', 'add_node', 'remove_node'] }), adv_host: str('Advertise host.'),
        node_id: str('Node id.'), join_token: str('Join token.'),
      },
      required: ['action'],
    }),
    def({
      name: 'db_health', title: 'Database health', method: 'GET', route: 'db/health',
      readOnly: true, description: 'Database health and replication state.',
    }),
    def({
      name: 'db_settings_get', title: 'Get database settings', method: 'GET', route: 'db/settings',
      readOnly: true, description: 'Editable database and application settings.',
    }),
    def({
      name: 'db_settings_update', title: 'Update database settings', method: 'PUT', route: 'db/settings',
      bodyRoot: 'settings',
      description: 'Update editable application settings (the settings object is sent as the body). Full access only.',
      properties: { settings: obj('Map of setting key to value.') }, required: ['settings'],
    }),
    def({
      name: 'db_export_options', title: 'Database export options', method: 'GET', route: 'db/export/options',
      readOnly: true, description: 'Available backup formats, tables and schema versions.',
    }),
    def({
      name: 'db_export', title: 'Export the database', method: 'GET', route: 'db/export',
      query: ['format', 'tables', { arg: 'includeSecrets', trueValue: 'true' }, { arg: 'excludeLarge', trueValue: 'true' }], readOnly: true, binary: 'raw',
      description: 'Export a database backup, returned as base64 text (content_base64) with its content type. includeSecrets=true includes credentials and keys, so treat the result as sensitive. Full access (a Full access API key or a signed-in user).',
      properties: {
        format: str('Format.', { enum: ['json', 'sqlite', 'sql'] }), tables: str('Comma-separated table names (JSON only).'),
        includeSecrets: bool('Include secrets (JSON only).'), excludeLarge: bool('Exclude large tables.'),
      },
      required: ['format'],
    }),
    def({
      name: 'db_import', title: 'Import a database backup', method: 'POST', route: 'db/import',
      binary: 'form-file', destructive: true,
      confirmText: 'Restoring a backup can rewrite users, keys and every other table.',
      description: 'Restore a backup from base64 content (content_base64), as a multipart upload. replace=true is required for sqlite/sql. Full access (a Full access API key or a signed-in user). Requires confirm: true.',
      properties: {
        content_base64: str('The backup file, base64-encoded.', { minLength: 1 }), filename: str('File name (optional).'),
        replace: bool('Clear each table first (required for sqlite/sql).'),
      },
      required: ['content_base64'],
    }),

    // ---- Metrics ---------------------------------------------------------------------------------------------
    def({
      name: 'metrics_history', title: 'Metric history', method: 'GET', route: 'metrics',
      query: ['serverId', 'metrics', 'range'], readOnly: true,
      description: 'Downsampled metric history for one server. Without metrics it lists the metrics that have data.',
      properties: {
        serverId: SERVER_ID, metrics: str('Comma-separated metric ids.'), range: str('Range, e.g. 1h, 24h, 7d, 30d.'),
      },
      required: ['serverId'],
    }),

    // ---- Custom widgets --------------------------------------------------------------------------------------
    def({
      name: 'custom_widgets_list', title: 'List custom widgets', method: 'GET', route: 'custom-widgets',
      readOnly: true, paging: true, properties: { ...paging() }, description: 'Custom widget definitions.',
    }),
  ];
}
