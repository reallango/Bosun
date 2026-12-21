export type SettingType = 'string' | 'number' | 'boolean';

export interface SettingDef {
  key: string;
  label: string;
  type: SettingType;
  description: string;
  options?: string[];
}

/**
 * Whitelist of `app_config` keys that may be read and edited from the Database
 * settings page. Any key not listed here is rejected by the settings API, which
 * keeps credentials and operational data (servers, SSH keys) out of reach.
 */
export const EDITABLE_SETTINGS: SettingDef[] = [
  { key: 'app.theme', label: 'Theme', type: 'string', description: 'Default UI theme', options: ['light', 'dark', 'system'] },
  { key: 'app.timezone', label: 'Timezone', type: 'string', description: 'Default timezone' },
  { key: 'app.date_format', label: 'Date format', type: 'string', description: 'Default date format' },
  { key: 'app.refresh_interval', label: 'Widget refresh interval (s)', type: 'number', description: 'Default widget refresh interval in seconds' },
  { key: 'ssh.timeout', label: 'SSH timeout (s)', type: 'number', description: 'SSH connection timeout in seconds' },
  { key: 'ssh.keepalive_interval', label: 'SSH keepalive interval (s)', type: 'number', description: 'SSH keepalive interval in seconds' },
  { key: 'alerts.enabled', label: 'Alerts enabled', type: 'boolean', description: 'Whether the alerting system is enabled' },
  { key: 'alerts.check_interval', label: 'Alert check interval (s)', type: 'number', description: 'Alert check interval in seconds' },
  { key: 'cleanup.audit_log_days', label: 'Audit log retention (days)', type: 'number', description: 'Days to keep audit log entries' },
  { key: 'cleanup.notification_days', label: 'Notification retention (days)', type: 'number', description: 'Days to keep notifications' },
  { key: 'cleanup.session_days', label: 'Session retention (days)', type: 'number', description: 'Days to keep expired sessions' },
  { key: 'poller.default_interval_sec', label: 'Default poll interval (s)', type: 'number', description: 'Poll interval for newly added servers (per-server setting after that)' },
  { key: 'terminal.api.token_ttl_sec', label: 'API terminal token lifetime (s)', type: 'number', description: 'How long an API terminal token can be used to open its WebSocket (10-300, default 60). Tokens work once.' },
  { key: 'terminal.api.session_max_min', label: 'API terminal maximum session (min)', type: 'number', description: 'An open API terminal is closed after this long, however active it is (1-1440, default 60)' },
  { key: 'terminal.api.idle_min', label: 'API terminal idle timeout (min)', type: 'number', description: 'An API terminal with no input or output for this long is closed (1-240, default 10)' },
  { key: 'terminal.api.max_per_key', label: 'API terminals per API key', type: 'number', description: 'Most API terminals one API key can have open at once (1-20, default 3)' },
  { key: 'transfer.max_bytes', label: 'Largest cross-server transfer (bytes)', type: 'number', description: 'Largest total size of one File Manager cross-server transfer (default 214748364800, 200 GiB)' },
  { key: 'transfer.max_files', label: 'Most files in a cross-server transfer', type: 'number', description: 'Most files in one cross-server transfer (default 200000)' },
  { key: 'transfer.max_file_bytes', label: 'Largest file in a cross-server transfer (bytes)', type: 'number', description: 'Largest single file (default 2147483648, 2 GiB; the upload action caps it)' },
  { key: 'transfer.max_concurrent', label: 'Concurrent transfers per server', type: 'number', description: 'Most cross-server transfers running at once per source or destination server (default 3)' },
  { key: 'transfer.streams', label: 'Streams per transfer', type: 'number', description: 'Concurrent file streams inside one cross-server transfer (default 2)' },
  { key: 'transfer.windows_max_path', label: 'Windows destination path limit', type: 'number', description: 'Longest destination path on a Windows host (default 260)' },
  { key: 'transfer.posix_max_path', label: 'POSIX destination path limit', type: 'number', description: 'Longest destination path on a POSIX host (default 4096)' },
  { key: 'metrics.raw_retention_hours', label: 'Raw metric retention (h)', type: 'number', description: 'Hours to keep raw metric samples' },
  { key: 'metrics.rollup_5m_retention_days', label: '5-minute rollup retention (days)', type: 'number', description: 'Days to keep 5-minute metric aggregates' },
  { key: 'metrics.rollup_1h_retention_days', label: '1-hour rollup retention (days)', type: 'number', description: 'Days to keep 1-hour metric aggregates' },
];

export const EDITABLE_SETTING_KEYS = EDITABLE_SETTINGS.map(s => s.key);
