import crypto from 'crypto';
import { rqlite } from '../db/rqlite-client';

export interface AuditLogEntry {
  userId?: string;
  serverId?: string;
  action: string;
  category?: string;
  details?: string;
  status: 'success' | 'failure' | 'pending' | 'cancelled';
  ipAddress?: string;
  durationMs?: number;
}

/**
 * Append an audit record. Never throws: a failed audit write is logged but
 * must not fail the action being audited.
 */
export async function logAudit(entry: AuditLogEntry): Promise<void> {
  try {
    await rqlite.execute(
      `INSERT INTO audit_log (id, user_id, server_id, action, category, details, status, ip_address, duration_ms)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [
        crypto.randomUUID(),
        entry.userId || null,
        entry.serverId || null,
        entry.action,
        entry.category || entry.action.split('.')[0] || 'general',
        entry.details || null,
        entry.status,
        entry.ipAddress || null,
        entry.durationMs ?? null
      ]
    );
  } catch (err) {
    console.error('Audit log write failed:', err);
  }
}

export const AuditActions = {
  LOGIN: 'auth.login',
  LOGOUT: 'auth.logout',
  LOGIN_FAILED: 'auth.login_failed',
  SERVER_CREATE: 'server.create',
  SERVER_UPDATE: 'server.update',
  SERVER_DELETE: 'server.delete',
  SERVER_TEST: 'server.test',
  SERVER_DETECT: 'server.detect',
  SERVER_WAKE: 'server.wake',
  SERVER_WOL_INSTALL: 'server.wol_install',
  SSH_KEY_CREATE: 'ssh_key.create',
  SSH_KEY_DELETE: 'ssh_key.delete',
  CONFIG_UPDATE: 'config.update',
  CONTAINER_ACTION: 'docker.container_action',
  USER_CREATE: 'user.create',
  USER_UPDATE: 'user.update',
  USER_DISABLE: 'user.disable',
  USER_ENABLE: 'user.enable',
  USER_PASSWORD_RESET: 'user.password_reset',
  USER_DELETE: 'user.delete',
  API_KEY_CREATE: 'api_key.create',
  API_KEY_REVOKE: 'api_key.revoke',
  API_KEY_DELETE: 'api_key.delete',
  SERVER_EXEC: 'server.exec',
  SERVER_SHELL_EXEC: 'server.shell_exec',
  SERVER_PROVISION_KEYS: 'server.provision_keys',
  TERMINAL_API_TOKEN: 'terminal.api_token',
  TERMINAL_API_OPEN: 'terminal.api_open',
  TERMINAL_API_CLOSE: 'terminal.api_close',
  TERMINAL_MCP_OPEN: 'terminal.mcp_open',
  TERMINAL_MCP_CLOSE: 'terminal.mcp_close',
  TERMINAL_MCP_INPUT: 'terminal.mcp_input',
  WIDGET_ACTION: 'widget.action',
  WIDGET_STREAM: 'widget.stream',
  WIDGET_CAMERA: 'widget.camera',
  TRANSFER_START: 'transfer.start',
  TRANSFER_COMPLETE: 'transfer.complete',
  TRANSFER_CANCEL: 'transfer.cancel',
  TRANSFER_DELETE_SOURCE: 'transfer.delete_source',
  TRANSFER_INTERRUPTED: 'transfer.interrupted',
  WIDGET_DATASET: 'widget.dataset',
  WIDGET_SETTINGS: 'widget.settings',
  WIDGET_SECRETS_REVEAL: 'widget.secrets_reveal',
  WIDGET_PACKAGE_INSTALL: 'widget_package.install',
  WIDGET_PACKAGE_REMOVE: 'widget_package.remove',
  WIDGET_PACKAGE_EXPORT: 'widget_package.export',
  WIDGET_PACKAGE_SETTINGS: 'widget_package.settings',
  OS_PACKAGE_INSTALL: 'os_package.install',
  OS_PACKAGE_IMPORT: 'os_package.import',
  OS_PACKAGE_REMOVE: 'os_package.remove',
  WIDGET_REPOSITORY_CREATE: 'widget_repository.create',
  WIDGET_REPOSITORY_IMPORT: 'widget_repository.import',
  WIDGET_REPOSITORY_DELETE: 'widget_repository.delete',
  WIDGET_REPOSITORY_TOKEN_SET: 'widget_repository.token_set',
  WIDGET_REPOSITORY_TOKEN_REMOVE: 'widget_repository.token_remove',
  WIDGET_CREDENTIAL: 'widget_credential.change',
  SECRET_CREATE: 'secret.create',
  SECRET_GENERATE: 'secret.generate',
  SECRET_DELETE: 'secret.delete',
  SECRET_EXPIRE: 'secret.expire',
  SECRET_UPDATE: 'secret.update',
  SECRET_REVEAL: 'secret.reveal',
  SECRET_USE: 'secret.use',
  SECRET_USE_DENIED: 'secret.use_denied',
  SECRET_STANDING_GRANT_CREATE: 'secret.standing_grant_create',
  SECRET_STANDING_GRANT_DELETE: 'secret.standing_grant_delete',
  SERVER_POWER: 'server.power',
  PERMISSION_GROUP_CREATE: 'permission_group.create',
  PERMISSION_GROUP_UPDATE: 'permission_group.update',
  PERMISSION_GROUP_DELETE: 'permission_group.delete',
  SERVER_GROUP_CREATE: 'server_group.create',
  SERVER_GROUP_UPDATE: 'server_group.update',
  SERVER_GROUP_DELETE: 'server_group.delete',
  ACCESS_GROUPS_SET: 'access.groups_set',
  GATE_CREATE: 'gate.create',
  GATE_UPDATE: 'gate.update',
  GATE_DELETE: 'gate.delete',
  GATE_STOP: 'gate.stop',
  GATE_START: 'gate.start',
  GATE_PAUSE: 'gate.pause',
  OIDC_START: 'auth.oidc_start',
  OIDC_LOGIN_FAILED: 'auth.oidc_login_failed',
  OIDC_LINK: 'auth.oidc_link',
  OIDC_TEST: 'auth.oidc_test',
} as const;
