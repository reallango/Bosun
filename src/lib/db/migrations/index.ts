/**
 * Versioned schema management.
 *
 * The schema is a list of numbered migrations. Version 1 is a complete
 * baseline (the pre-2.0 incremental migrations 001-007 were folded into it).
 * Applied versions are recorded in `schema_migrations`; each migration runs as
 * one atomic rqlite transaction together with its bookkeeping row, so a
 * migration is either fully applied or not at all.
 *
 * Databases created by the old migration system (a `migrations` table with
 * string ids) are not upgraded in place. Start with an empty data volume, or
 * set BOSUN_DB_RESET=1 once to drop every table and re-create the schema.
 */
import { rqlite } from '@/lib/db/rqlite-client';
import { widgetGridUpdateStatements } from '@/lib/db/grid-scale';
import { TRANSFER_LIMIT_DEFAULTS } from '@/lib/transfer/limit-defaults';

export interface MigrationStatement {
    sql: string;
    params?: unknown[];
}

export interface Migration {
    version: number;
    name: string;
    statements: string[];
    /**
     * A data step: reads the rows it must rewrite and returns the statements for them. The runner executes these in
     * the same transaction as `statements` and the version row, so a crash or a losing cluster race cannot double-apply it.
     */
    data?: () => Promise<MigrationStatement[]>;
}

// ---- Version 1: baseline ----
const BASELINE: string[] = [
    `CREATE TABLE IF NOT EXISTS app_config (
        key TEXT PRIMARY KEY,
        value TEXT,
        description TEXT,
        updated_at DATETIME DEFAULT CURRENT_TIMESTAMP
    )`,

    `CREATE TABLE IF NOT EXISTS users (
        id TEXT PRIMARY KEY,
        username TEXT NOT NULL UNIQUE,
        display_name TEXT,
        email TEXT,
        password_hash TEXT NOT NULL,
        role TEXT NOT NULL DEFAULT 'admin' CHECK (role IN ('admin', 'operator', 'viewer')),
        totp_secret TEXT,
        totp_enabled INTEGER NOT NULL DEFAULT 0,
        preferences TEXT NOT NULL DEFAULT '{}',
        last_login DATETIME,
        created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
        updated_at DATETIME DEFAULT CURRENT_TIMESTAMP
    )`,

    `CREATE TABLE IF NOT EXISTS sessions (
        id TEXT PRIMARY KEY,
        user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        token_hash TEXT NOT NULL,
        ip_address TEXT,
        user_agent TEXT,
        expires_at DATETIME NOT NULL,
        created_at DATETIME DEFAULT CURRENT_TIMESTAMP
    )`,

    `CREATE TABLE IF NOT EXISTS ssh_keys (
        id TEXT PRIMARY KEY,
        name TEXT NOT NULL,
        public_key TEXT NOT NULL,
        private_key_enc TEXT NOT NULL,
        passphrase_enc TEXT,
        fingerprint TEXT NOT NULL,
        key_type TEXT NOT NULL DEFAULT 'ed25519',
        created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
        updated_at DATETIME DEFAULT CURRENT_TIMESTAMP
    )`,

    // Monitored hosts. Polling settings live here: one persistent SSH session
    // and one batched collection command per host per poll.
    `CREATE TABLE IF NOT EXISTS servers (
        id TEXT PRIMARY KEY,
        name TEXT NOT NULL UNIQUE,
        hostname TEXT NOT NULL,
        ssh_port INTEGER NOT NULL DEFAULT 22,
        ssh_user TEXT NOT NULL,
        ssh_key_id TEXT REFERENCES ssh_keys(id) ON DELETE SET NULL,
        platform TEXT NOT NULL DEFAULT 'linux' CHECK (platform IN ('linux', 'windows')),
        os_type TEXT,
        os_version TEXT,
        os_codename TEXT,
        kernel_version TEXT,
        cpu_model TEXT,
        cpu_cores INTEGER,
        total_ram_mb INTEGER,
        notes TEXT,
        tags TEXT NOT NULL DEFAULT '[]',
        capabilities TEXT NOT NULL DEFAULT '{}',
        poll_enabled INTEGER NOT NULL DEFAULT 1,
        poll_interval_sec INTEGER NOT NULL DEFAULT 15,
        is_online INTEGER NOT NULL DEFAULT 0,
        last_seen DATETIME,
        last_error TEXT,
        host_key_fingerprint TEXT,
        poll_requested_at INTEGER,
        created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
        updated_at DATETIME DEFAULT CURRENT_TIMESTAMP
    )`,

    `CREATE TABLE IF NOT EXISTS dashboards (
        id TEXT PRIMARY KEY,
        name TEXT NOT NULL,
        type TEXT NOT NULL CHECK (type IN ('home', 'server', 'custom')),
        server_id TEXT REFERENCES servers(id) ON DELETE CASCADE,
        sort_order INTEGER NOT NULL DEFAULT 0,
        icon TEXT,
        is_default INTEGER NOT NULL DEFAULT 0,
        created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
        updated_at DATETIME DEFAULT CURRENT_TIMESTAMP
    )`,

    // grid_* is the lg layout; `layouts` holds the other breakpoints as JSON
    // ({"md":{"x":0,"y":0,"w":10,"h":6}, ...}).
    `CREATE TABLE IF NOT EXISTS widgets (
        id TEXT PRIMARY KEY,
        dashboard_id TEXT NOT NULL REFERENCES dashboards(id) ON DELETE CASCADE,
        widget_type TEXT NOT NULL,
        server_id TEXT NOT NULL REFERENCES servers(id) ON DELETE CASCADE,
        title_override TEXT,
        display_name TEXT,
        config TEXT NOT NULL DEFAULT '{}',
        grid_x INTEGER NOT NULL DEFAULT 0,
        grid_y INTEGER NOT NULL DEFAULT 0,
        grid_w INTEGER NOT NULL DEFAULT 4,
        grid_h INTEGER NOT NULL DEFAULT 3,
        grid_min_w INTEGER NOT NULL DEFAULT 2,
        grid_min_h INTEGER NOT NULL DEFAULT 2,
        layouts TEXT NOT NULL DEFAULT '{}',
        created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
        updated_at DATETIME DEFAULT CURRENT_TIMESTAMP
    )`,

    // Latest collected data per host and section (cpu, memory, disks, gpu,
    // docker, ollama, ...). Written by the poller, read by widgets.
    `CREATE TABLE IF NOT EXISTS host_snapshots (
        server_id TEXT NOT NULL REFERENCES servers(id) ON DELETE CASCADE,
        section TEXT NOT NULL,
        data TEXT NOT NULL,
        data_hash TEXT,
        collected_at INTEGER NOT NULL,
        PRIMARY KEY (server_id, section)
    )`,

    // Raw numeric samples (epoch seconds), kept for a short window.
    `CREATE TABLE IF NOT EXISTS metric_samples (
        server_id TEXT NOT NULL REFERENCES servers(id) ON DELETE CASCADE,
        metric TEXT NOT NULL,
        ts INTEGER NOT NULL,
        value REAL NOT NULL,
        PRIMARY KEY (server_id, metric, ts)
    )`,

    // Downsampled aggregates (resolution in seconds: 300 and 3600), maintained
    // incrementally by the poller on every sample.
    `CREATE TABLE IF NOT EXISTS metric_rollups (
        server_id TEXT NOT NULL REFERENCES servers(id) ON DELETE CASCADE,
        metric TEXT NOT NULL,
        resolution INTEGER NOT NULL,
        bucket INTEGER NOT NULL,
        avg REAL NOT NULL,
        min REAL NOT NULL,
        max REAL NOT NULL,
        n INTEGER NOT NULL,
        PRIMARY KEY (server_id, metric, resolution, bucket)
    )`,

    `CREATE TABLE IF NOT EXISTS audit_log (
        id TEXT PRIMARY KEY,
        user_id TEXT REFERENCES users(id) ON DELETE SET NULL,
        server_id TEXT REFERENCES servers(id) ON DELETE SET NULL,
        action TEXT NOT NULL,
        category TEXT NOT NULL DEFAULT 'general',
        details TEXT,
        status TEXT,
        ip_address TEXT,
        duration_ms INTEGER,
        created_at DATETIME DEFAULT CURRENT_TIMESTAMP
    )`,

    `CREATE TABLE IF NOT EXISTS alert_rules (
        id TEXT PRIMARY KEY,
        name TEXT NOT NULL,
        description TEXT,
        server_id TEXT REFERENCES servers(id) ON DELETE CASCADE,
        metric TEXT NOT NULL,
        condition TEXT NOT NULL CHECK (condition IN ('gt', 'gte', 'lt', 'lte')),
        threshold REAL NOT NULL DEFAULT 0,
        severity TEXT NOT NULL DEFAULT 'warning',
        channels TEXT NOT NULL DEFAULT '["in_app"]',
        channel_config TEXT NOT NULL DEFAULT '{}',
        cooldown_sec INTEGER NOT NULL DEFAULT 300,
        enabled INTEGER NOT NULL DEFAULT 1,
        last_triggered DATETIME,
        trigger_count INTEGER NOT NULL DEFAULT 0,
        created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
        updated_at DATETIME DEFAULT CURRENT_TIMESTAMP
    )`,

    `CREATE TABLE IF NOT EXISTS notifications (
        id TEXT PRIMARY KEY,
        alert_rule_id TEXT REFERENCES alert_rules(id) ON DELETE SET NULL,
        server_id TEXT REFERENCES servers(id) ON DELETE CASCADE,
        severity TEXT,
        title TEXT NOT NULL,
        message TEXT NOT NULL,
        is_read INTEGER NOT NULL DEFAULT 0,
        is_dismissed INTEGER NOT NULL DEFAULT 0,
        delivered_via TEXT NOT NULL DEFAULT '["in_app"]',
        created_at DATETIME DEFAULT CURRENT_TIMESTAMP
    )`,

    `CREATE TABLE IF NOT EXISTS notification_channels (
        id TEXT PRIMARY KEY,
        name TEXT NOT NULL,
        type TEXT NOT NULL,
        config TEXT NOT NULL DEFAULT '{}',
        enabled INTEGER NOT NULL DEFAULT 1,
        test_status TEXT,
        tested_at DATETIME,
        created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
        updated_at DATETIME DEFAULT CURRENT_TIMESTAMP
    )`,

    `CREATE INDEX IF NOT EXISTS idx_widgets_dashboard ON widgets(dashboard_id)`,
    `CREATE INDEX IF NOT EXISTS idx_widgets_server ON widgets(server_id)`,
    `CREATE INDEX IF NOT EXISTS idx_dashboards_server ON dashboards(server_id)`,
    `CREATE INDEX IF NOT EXISTS idx_dashboards_type ON dashboards(type)`,
    `CREATE INDEX IF NOT EXISTS idx_metric_samples_ts ON metric_samples(ts)`,
    `CREATE INDEX IF NOT EXISTS idx_metric_rollups_bucket ON metric_rollups(resolution, bucket)`,
    `CREATE INDEX IF NOT EXISTS idx_audit_log_server ON audit_log(server_id)`,
    `CREATE INDEX IF NOT EXISTS idx_audit_log_created ON audit_log(created_at)`,
    `CREATE INDEX IF NOT EXISTS idx_audit_log_action ON audit_log(action)`,
    `CREATE INDEX IF NOT EXISTS idx_notifications_read ON notifications(is_read)`,
    `CREATE INDEX IF NOT EXISTS idx_notifications_created ON notifications(created_at)`,
    `CREATE INDEX IF NOT EXISTS idx_alert_rules_server ON alert_rules(server_id)`,
    `CREATE INDEX IF NOT EXISTS idx_sessions_user ON sessions(user_id)`,
    `CREATE INDEX IF NOT EXISTS idx_sessions_expires ON sessions(expires_at)`,

    `INSERT OR IGNORE INTO dashboards (id, name, type, sort_order, is_default) VALUES ('home', 'Home', 'home', 0, 1)`,
];

/** Seeded `app_config` defaults: [key, value, description]. */
export const DEFAULT_CONFIG: [string, string, string][] = [
    ['app.setup_complete', 'false', 'Whether initial setup has been completed'],
    ['app.theme', 'dark', 'Default UI theme'],
    ['app.timezone', 'UTC', 'Default timezone'],
    ['app.date_format', 'YYYY-MM-DD HH:mm:ss', 'Default date format'],
    ['app.refresh_interval', '15', 'Default widget refresh interval in seconds'],
    ['ssh.timeout', '10', 'SSH connection timeout in seconds'],
    ['ssh.keepalive_interval', '30', 'SSH keepalive interval in seconds'],
    ['alerts.enabled', 'true', 'Whether alerting system is enabled'],
    ['alerts.check_interval', '60', 'Alert check interval in seconds'],
    ['cleanup.audit_log_days', '90', 'Days to keep audit log entries'],
    ['cleanup.notification_days', '30', 'Days to keep notifications'],
    ['cleanup.session_days', '7', 'Days to keep expired sessions'],
    ['poller.default_interval_sec', '15', 'Default host poll interval in seconds for new servers'],
    ['metrics.raw_retention_hours', '48', 'Hours to keep raw metric samples'],
    ['metrics.rollup_5m_retention_days', '30', 'Days to keep 5-minute metric rollups'],
    ['metrics.rollup_1h_retention_days', '400', 'Days to keep 1-hour metric rollups'],
];

// ---- Version 2: Wake-on-LAN and database-defined widget types (from dev) ----
const V2_WOL_AND_CUSTOM_WIDGETS: string[] = [
    // MAC address of the NIC to wake (nullable: hosts without WoL leave it blank).
    `ALTER TABLE servers ADD COLUMN mac_address TEXT`,
    // Set by "Check for updates"; the poller then runs the 6-hourly update probe once.
    `ALTER TABLE servers ADD COLUMN updates_requested_at INTEGER`,

    // A magic packet must originate on the target's L2 segment, which the Bosun
    // container usually is not. wol.local_server_id names a managed server
    // (typically the Docker host) that sends it with the `wakeonlan` utility.
    `INSERT OR IGNORE INTO app_config (key, value, description) VALUES ('wol.local_server_id', NULL, 'Server id whose host sends Wake-on-LAN packets on its own subnet')`,
    `INSERT OR IGNORE INTO app_config (key, value, description) VALUES ('wol.use_local_server', 'false', 'Send Wake-on-LAN via the local server instead of from the Bosun container')`,
    `INSERT OR IGNORE INTO app_config (key, value, description) VALUES ('wol.remote_wol_installed', 'false', 'Whether the Wake-on-LAN utility is installed on the local server')`,

    // Widget types defined in the database rather than the compiled registry,
    // so an admin can rename them, resize defaults, restrict platforms or
    // disable them without a rebuild. Data comes from the poller's snapshot
    // sections; the view from components/widgets/custom-registry.
    `CREATE TABLE IF NOT EXISTS custom_widgets (
        id TEXT PRIMARY KEY,
        type TEXT NOT NULL UNIQUE,
        display_name TEXT NOT NULL,
        description TEXT NOT NULL DEFAULT '',
        icon TEXT NOT NULL DEFAULT 'puzzle',
        category TEXT NOT NULL DEFAULT 'custom',
        default_size TEXT NOT NULL DEFAULT '{"w":8,"h":6}',
        min_size TEXT NOT NULL DEFAULT '{"w":4,"h":4}',
        refresh_interval INTEGER NOT NULL DEFAULT 30,
        supports_linux INTEGER NOT NULL DEFAULT 1,
        supports_windows INTEGER NOT NULL DEFAULT 1,
        config_schema TEXT NOT NULL DEFAULT '[]',
        enabled INTEGER NOT NULL DEFAULT 1,
        builtin INTEGER NOT NULL DEFAULT 0,
        created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
        updated_at DATETIME DEFAULT CURRENT_TIMESTAMP
    )`,
    // Ollama Status is the first widget moved out of the compiled registry.
    `INSERT OR IGNORE INTO custom_widgets
        (id, type, display_name, description, icon, category, default_size, min_size, refresh_interval, supports_linux, supports_windows, config_schema, enabled, builtin)
     VALUES ('custom-ollama-status', 'ollama_status', 'Ollama Status',
        'Models, loaded models and their CPU/GPU memory split; pull and delete (admin)',
        'bot', 'ai', '{"w":8,"h":8}', '{"w":6,"h":5}', 30, 1, 1, '[]', 1, 1)`,
];

// ---- Version 3: second WoL MAC and per-node WoL sender ----
const V3_WOL_HOSTS: string[] = [
    // Machines that move between wired and wireless have two NICs to wake.
    // NULL = not known yet (the poller fills both from the host's NICs);
    // '' = deliberately empty.
    `ALTER TABLE servers ADD COLUMN mac_address_alt TEXT`,
    // How magic packets are sent: 'auto' = over SSH from the managed server
    // this Bosun node's container runs on (mapped or detected), falling back to
    // the container; 'local_server' = always from wol.local_server_id;
    // 'container' = from the Bosun container itself.
    `INSERT OR IGNORE INTO app_config (key, value, description) VALUES ('wol.sender', 'auto', 'How Wake-on-LAN packets are sent: auto, local_server or container')`,
    `UPDATE app_config SET value = 'local_server' WHERE key = 'wol.sender' AND EXISTS (SELECT 1 FROM app_config WHERE key = 'wol.use_local_server' AND value = 'true')`,
];

// ---- Version 4: accounts, API keys, password reset, MFA ----
// Access levels (stored role values): viewer = read only (statistics and live
// data); operator = read + actions (widget actions such as container
// start/stop, model pull/delete, updates, wake; no shells or arbitrary
// commands); admin = full access.
const V4_ACCESS: string[] = [
    `ALTER TABLE users ADD COLUMN disabled INTEGER NOT NULL DEFAULT 0`,
    // 'none' | 'totp' | 'email'. totp_secret holds the encrypted TOTP seed.
    `ALTER TABLE users ADD COLUMN mfa_method TEXT NOT NULL DEFAULT 'none'`,
    // JSON array of SHA-256 hashes of unused one-time backup codes.
    `ALTER TABLE users ADD COLUMN mfa_backup_codes TEXT`,
    `ALTER TABLE users ADD COLUMN password_changed_at DATETIME`,

    // API-only access keys. The secret is shown once; only its hash is kept.
    `CREATE TABLE IF NOT EXISTS api_keys (
        id TEXT PRIMARY KEY,
        name TEXT NOT NULL,
        key_prefix TEXT NOT NULL UNIQUE,
        key_hash TEXT NOT NULL,
        role TEXT NOT NULL CHECK (role IN ('admin', 'operator', 'viewer')),
        created_by TEXT REFERENCES users(id) ON DELETE SET NULL,
        created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
        last_used_at DATETIME,
        last_used_ip TEXT,
        expires_at DATETIME,
        revoked_at DATETIME
    )`,

    `CREATE TABLE IF NOT EXISTS password_resets (
        id TEXT PRIMARY KEY,
        user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        token_hash TEXT NOT NULL UNIQUE,
        expires_at DATETIME NOT NULL,
        used_at DATETIME,
        ip_address TEXT,
        created_at DATETIME DEFAULT CURRENT_TIMESTAMP
    )`,
    `CREATE INDEX IF NOT EXISTS idx_password_resets_user ON password_resets(user_id)`,

    // Short-lived second-factor challenges (login step 2; email codes).
    `CREATE TABLE IF NOT EXISTS mfa_challenges (
        id TEXT PRIMARY KEY,
        user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        method TEXT NOT NULL,
        code_hash TEXT,
        attempts INTEGER NOT NULL DEFAULT 0,
        expires_at DATETIME NOT NULL,
        used_at DATETIME,
        created_at DATETIME DEFAULT CURRENT_TIMESTAMP
    )`,

    // SMTP (smtp.*) and the public URL used in emailed links.
    `INSERT OR IGNORE INTO app_config (key, value, description) VALUES ('app.url', '', 'Public URL of Bosun, used in emailed links (e.g. password reset)')`,
    `INSERT OR IGNORE INTO app_config (key, value, description) VALUES ('smtp.enabled', 'false', 'Whether outgoing email is configured')`,
];

// ---- Version 5: permission groups ----
// Additive only (new tables), so a node still running the previous version keeps working
// against a database that already has them. The users.role / api_keys.role access levels
// stay: they are the base level, and groups add individual permissions on top.
const V5_PERMISSIONS: string[] = [
    `CREATE TABLE IF NOT EXISTS permission_groups (
        id TEXT PRIMARY KEY,
        name TEXT NOT NULL UNIQUE,
        description TEXT,
        created_by TEXT REFERENCES users(id) ON DELETE SET NULL,
        created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
        updated_at DATETIME DEFAULT CURRENT_TIMESTAMP
    )`,

    // One permission granted to a group for all servers, one server or a server group.
    // scope_id is '' for scope_type 'all' (so the UNIQUE constraint works).
    `CREATE TABLE IF NOT EXISTS permission_grants (
        id TEXT PRIMARY KEY,
        group_id TEXT NOT NULL REFERENCES permission_groups(id) ON DELETE CASCADE,
        permission TEXT NOT NULL,
        scope_type TEXT NOT NULL DEFAULT 'all' CHECK (scope_type IN ('all', 'server', 'server_group')),
        scope_id TEXT NOT NULL DEFAULT '',
        UNIQUE (group_id, permission, scope_type, scope_id)
    )`,
    `CREATE INDEX IF NOT EXISTS idx_permission_grants_group ON permission_grants(group_id)`,

    // Optional named sets of servers, for granting to many hosts at once. A server can be in several.
    `CREATE TABLE IF NOT EXISTS server_groups (
        id TEXT PRIMARY KEY,
        name TEXT NOT NULL UNIQUE,
        description TEXT,
        created_at DATETIME DEFAULT CURRENT_TIMESTAMP
    )`,
    `CREATE TABLE IF NOT EXISTS server_group_members (
        server_group_id TEXT NOT NULL REFERENCES server_groups(id) ON DELETE CASCADE,
        server_id TEXT NOT NULL REFERENCES servers(id) ON DELETE CASCADE,
        PRIMARY KEY (server_group_id, server_id)
    )`,
    `CREATE INDEX IF NOT EXISTS idx_server_group_members_server ON server_group_members(server_id)`,

    // Who holds which groups.
    `CREATE TABLE IF NOT EXISTS user_groups (
        user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        group_id TEXT NOT NULL REFERENCES permission_groups(id) ON DELETE CASCADE,
        PRIMARY KEY (user_id, group_id)
    )`,
    `CREATE TABLE IF NOT EXISTS api_key_groups (
        api_key_id TEXT NOT NULL REFERENCES api_keys(id) ON DELETE CASCADE,
        group_id TEXT NOT NULL REFERENCES permission_groups(id) ON DELETE CASCADE,
        PRIMARY KEY (api_key_id, group_id)
    )`,

    // Permissions registered by installed widget packages. System and core permissions are
    // declared in code (lib/permissions/catalog.ts); readers merge the two.
    `CREATE TABLE IF NOT EXISTS permission_definitions (
        id TEXT PRIMARY KEY,
        source TEXT NOT NULL,
        label TEXT NOT NULL,
        description TEXT NOT NULL,
        group_name TEXT NOT NULL,
        default_level TEXT NOT NULL CHECK (default_level IN ('operator', 'admin')),
        risk TEXT NOT NULL CHECK (risk IN ('low', 'medium', 'high')),
        scope TEXT NOT NULL CHECK (scope IN ('server', 'global')),
        implies TEXT NOT NULL DEFAULT '[]',
        registered_at DATETIME DEFAULT CURRENT_TIMESTAMP
    )`,
];

// ---- Version 6: non-admin shell account ----
// Each host can have a second, unprivileged SSH account (no sudo, no docker group) with its
// own key. It is what API terminals and API shell commands log in as; the privileged
// service account (servers.ssh_user / ssh_key_id) is never used for those. Additive columns.
const V6_SHELL_ACCOUNT: string[] = [
    `ALTER TABLE servers ADD COLUMN shell_user TEXT`,
    `ALTER TABLE servers ADD COLUMN shell_key_id TEXT`,
];

// ---- Version 7: widget packages ----
// Installed widget packages (System widgets are declared in code and have no row here).
// A package's widget types live in custom_widgets (package_id set); its permissions in
// permission_definitions (source package:<id>). `manifest` is the validated manifest, `files`
// its extra text files, kept so a package can be exported and upgraded without the network.
const V7_WIDGET_PACKAGES: string[] = [
    `CREATE TABLE IF NOT EXISTS widget_packages (
        id TEXT PRIMARY KEY,
        name TEXT NOT NULL,
        version TEXT NOT NULL,
        description TEXT NOT NULL DEFAULT '',
        author TEXT NOT NULL DEFAULT '',
        source TEXT NOT NULL CHECK (source IN ('github', 'upload')),
        source_ref TEXT,
        manifest TEXT NOT NULL,
        files TEXT NOT NULL DEFAULT '{}',
        installed_by TEXT,
        installed_at DATETIME DEFAULT CURRENT_TIMESTAMP,
        updated_at DATETIME DEFAULT CURRENT_TIMESTAMP
    )`,
    `ALTER TABLE custom_widgets ADD COLUMN package_id TEXT`,
    `ALTER TABLE custom_widgets ADD COLUMN spec TEXT`,
    `INSERT OR IGNORE INTO app_config (key, value, description) VALUES ('widgets.source_ref', 'main', 'Branch of the Bosun repository that widget packages are listed from: main or dev')`,
];

// ---- Version 8: deny grants, and widgets that need a data permission ----
// A grant can now deny instead of allow ("set to false"): a deny beats every allow. Denying
// `servers.view` hides a server from that group.
const V8_DENY_GRANTS: string[] = [
    `ALTER TABLE permission_grants ADD COLUMN effect TEXT NOT NULL DEFAULT 'allow'`,
];

// ---- Version 9: package permissions can be held by everyone; bundled packages ----
// permission_definitions.default_level gains 'viewer' (every access level holds it, so Read only users
// still see dashboards), and widget_packages.source gains 'bundled' (shipped inside the image and
// installed automatically). SQLite cannot change a CHECK in place, so both tables are rebuilt.
const V9_BUNDLED: string[] = [
    `CREATE TABLE permission_definitions_v9 (
        id TEXT PRIMARY KEY,
        source TEXT NOT NULL,
        label TEXT NOT NULL,
        description TEXT NOT NULL,
        group_name TEXT NOT NULL,
        default_level TEXT NOT NULL CHECK (default_level IN ('viewer', 'operator', 'admin')),
        risk TEXT NOT NULL CHECK (risk IN ('low', 'medium', 'high')),
        scope TEXT NOT NULL CHECK (scope IN ('server', 'global')),
        implies TEXT NOT NULL DEFAULT '[]',
        registered_at DATETIME DEFAULT CURRENT_TIMESTAMP
    )`,
    `INSERT INTO permission_definitions_v9 (id, source, label, description, group_name, default_level, risk, scope, implies, registered_at)
        SELECT id, source, label, description, group_name, default_level, risk, scope, implies, registered_at FROM permission_definitions`,
    `DROP TABLE permission_definitions`,
    `ALTER TABLE permission_definitions_v9 RENAME TO permission_definitions`,
    `CREATE TABLE widget_packages_v9 (
        id TEXT PRIMARY KEY,
        name TEXT NOT NULL,
        version TEXT NOT NULL,
        description TEXT NOT NULL DEFAULT '',
        author TEXT NOT NULL DEFAULT '',
        source TEXT NOT NULL CHECK (source IN ('github', 'upload', 'bundled')),
        source_ref TEXT,
        manifest TEXT NOT NULL,
        files TEXT NOT NULL DEFAULT '{}',
        installed_by TEXT,
        installed_at DATETIME DEFAULT CURRENT_TIMESTAMP,
        updated_at DATETIME DEFAULT CURRENT_TIMESTAMP
    )`,
    `INSERT INTO widget_packages_v9 (id, name, version, description, author, source, source_ref, manifest, files, installed_by, installed_at, updated_at)
        SELECT id, name, version, description, author, source, source_ref, manifest, files, installed_by, installed_at, updated_at FROM widget_packages`,
    `DROP TABLE widget_packages`,
    `ALTER TABLE widget_packages_v9 RENAME TO widget_packages`,
    // Bundled packages the person removed stay removed (a JSON list of package ids).
    `INSERT OR IGNORE INTO app_config (key, value, description) VALUES ('widgets.bundled_removed', '[]', 'Bundled widget packages that were removed and must not be installed again automatically')`,
];

// ---- Version 10: statistics that widgets track, and how long their history is kept ----
// One row per metric a package widget declares (see `metrics` in the widget spec). `pattern` is the metric name
// (`*` matches anything); a missing retention uses the global settings.
const V10_METRIC_DEFINITIONS: string[] = [
    `CREATE TABLE IF NOT EXISTS metric_definitions (
        package_id TEXT NOT NULL,
        widget_type TEXT NOT NULL,
        pattern TEXT NOT NULL,
        label TEXT,
        unit TEXT,
        raw_hours INTEGER,
        rollup_5m_days INTEGER,
        rollup_1h_days INTEGER,
        PRIMARY KEY (package_id, widget_type, pattern)
    )`,
];

// ---- Version 11: content hash of a widget package ----
// A hash over the manifest and all files of a package. Every node compares it with the copy it has on disk and
// rewrites the files when it differs (see lib/widgets/materialize*.ts); rows from before this version get theirs
// at the next start.
const V11_PACKAGE_HASH: string[] = [
    `ALTER TABLE widget_packages ADD COLUMN content_hash TEXT`,
];

// ---- Version 12: jobs of package widgets ----
// A long-running action of a package widget (an install, an update, a download) is a job: its state lives here so it
// survives a restart and is visible on every node. The partial unique index allows one running job per widget type on
// a server, whichever node starts it. `updated_at` is a heartbeat: a job nobody has updated for a while is `lost`.
const V12_PACKAGE_JOBS: string[] = [
    `CREATE TABLE IF NOT EXISTS package_jobs (
        id TEXT PRIMARY KEY,
        package_id TEXT NOT NULL,
        widget_type TEXT NOT NULL,
        action_id TEXT NOT NULL,
        server_id TEXT NOT NULL,
        user_id TEXT,
        status TEXT NOT NULL DEFAULT 'running',
        params TEXT NOT NULL DEFAULT '{}',
        steps TEXT NOT NULL DEFAULT '[]',
        percent INTEGER,
        message TEXT,
        cancel_requested INTEGER NOT NULL DEFAULT 0,
        node TEXT,
        started_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL,
        finished_at INTEGER
    )`,
    // V14 replaces the one-running-job-per-widget-type index with one that also covers action_id. It is not created
    // here: on a database whose package_jobs is already newer (a dump restore re-runs this migration) rows a later
    // version allows - two actions of one widget type running at once - would make the unique index fail. V14 still
    // drops it for a database that applied this version.
    `CREATE INDEX IF NOT EXISTS idx_package_jobs_lookup ON package_jobs(server_id, widget_type, started_at)`,
];

// ---- Version 13: the ad-hoc command API gets a permission of its own ----
// `commands.run` belongs to the Custom Command package (it guards the command of that widget); the API that runs an ad-hoc
// command as the service account must not depend on a widget package, so it has the core permission `exec.service`. Everyone
// who was granted (or denied) `commands.run` gets the same for `exec.service`, so nobody gains or loses access.
const V13_EXEC_PERMISSION: string[] = [
    `INSERT OR IGNORE INTO permission_grants (id, group_id, permission, scope_type, scope_id, effect)
       SELECT lower(hex(randomblob(16))), group_id, 'exec.service', scope_type, scope_id, effect FROM permission_grants WHERE permission = 'commands.run'`,
];

// ---- Version 14: jobs know the widget and the screen they came from, keep their log, and different actions may run side by side ----
const V14_JOB_TASKS: string[] = [
    `ALTER TABLE package_jobs ADD COLUMN widget_id TEXT`,
    `ALTER TABLE package_jobs ADD COLUMN origin_enc TEXT`,
    `ALTER TABLE package_jobs ADD COLUMN log TEXT`,
    `DROP INDEX IF EXISTS idx_package_jobs_running`,
    `CREATE UNIQUE INDEX IF NOT EXISTS idx_package_jobs_running_action ON package_jobs(server_id, widget_type, action_id) WHERE status = 'running'`,
    `CREATE INDEX IF NOT EXISTS idx_package_jobs_recent ON package_jobs(started_at)`,
];

// ---- Version 15: notifications that are not metric alerts ----
// `kind` says what raised it (alert, widget_update, widget_upgraded, ...), `link` is where clicking it goes,
// `dedupe_key` makes "raise once" notices idempotent (INSERT OR IGNORE), `audience` limits who sees it
// (NULL = everyone, otherwise the lowest access level) and `data` holds kind-specific JSON. Additive columns.
const V15_NOTIFICATION_KINDS: string[] = [
    `ALTER TABLE notifications ADD COLUMN kind TEXT NOT NULL DEFAULT 'alert'`,
    `ALTER TABLE notifications ADD COLUMN link TEXT`,
    `ALTER TABLE notifications ADD COLUMN dedupe_key TEXT`,
    `ALTER TABLE notifications ADD COLUMN audience TEXT`,
    `ALTER TABLE notifications ADD COLUMN data TEXT`,
    `CREATE UNIQUE INDEX IF NOT EXISTS idx_notifications_dedupe ON notifications(dedupe_key) WHERE dedupe_key IS NOT NULL`,
];

// V16: a grant can be limited to one stack or container (resource_kind/resource_name, a name or a prefix ending in *)
// and can expire (expires_at, ISO time; NULL = never). The unique key now includes the resource, so the table is
// rebuilt (SQLite cannot change a constraint); existing grants keep their ids and become unlimited, never-expiring.
const V16_RESOURCE_GRANTS: string[] = [
    `CREATE TABLE permission_grants_v16 (
        id TEXT PRIMARY KEY,
        group_id TEXT NOT NULL REFERENCES permission_groups(id) ON DELETE CASCADE,
        permission TEXT NOT NULL,
        scope_type TEXT NOT NULL DEFAULT 'all' CHECK (scope_type IN ('all', 'server', 'server_group')),
        scope_id TEXT NOT NULL DEFAULT '',
        effect TEXT NOT NULL DEFAULT 'allow',
        resource_kind TEXT NOT NULL DEFAULT '' CHECK (resource_kind IN ('', 'stack', 'container')),
        resource_name TEXT NOT NULL DEFAULT '',
        expires_at TEXT,
        UNIQUE (group_id, permission, scope_type, scope_id, resource_kind, resource_name)
    )`,
    `INSERT INTO permission_grants_v16 (id, group_id, permission, scope_type, scope_id, effect)
        SELECT id, group_id, permission, scope_type, scope_id, effect FROM permission_grants`,
    `DROP TABLE permission_grants`,
    `ALTER TABLE permission_grants_v16 RENAME TO permission_grants`,
    `CREATE INDEX IF NOT EXISTS idx_permission_grants_group ON permission_grants(group_id)`,
];

// V17: access requests. An API key or user asks for a permission (a grant, permanent or for some hours, optionally
// limited to one server and stack/container) or for one widget action to be run once; someone who holds that
// permission approves or denies it from the bell or Settings > Access requests.
const V17_ACCESS_REQUESTS: string[] = [
    `CREATE TABLE IF NOT EXISTS access_requests (
        id TEXT PRIMARY KEY,
        requester_type TEXT NOT NULL CHECK (requester_type IN ('user', 'api_key')),
        requester_id TEXT NOT NULL,
        requester_name TEXT NOT NULL,
        kind TEXT NOT NULL CHECK (kind IN ('grant', 'one_time')),
        permission TEXT NOT NULL,
        server_id TEXT,
        resource_kind TEXT NOT NULL DEFAULT '',
        resource_name TEXT NOT NULL DEFAULT '',
        duration_hours INTEGER,
        action TEXT,
        reason TEXT,
        status TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'approved', 'denied', 'expired', 'cancelled', 'failed')),
        created_at TEXT NOT NULL,
        expires_at TEXT NOT NULL,
        decided_by TEXT,
        decided_by_name TEXT,
        decided_at TEXT,
        decision_note TEXT,
        result TEXT
    )`,
    `CREATE INDEX IF NOT EXISTS idx_access_requests_status ON access_requests(status, created_at)`,
    `CREATE INDEX IF NOT EXISTS idx_access_requests_requester ON access_requests(requester_type, requester_id)`,
];

// V18: per-person task dismissal. The bell is shared by everyone, but a finished task can be hidden from one person's
// bell without affecting anyone else's. The Activity page still lists it (and can restore it).
const V18_TASK_DISMISSALS: string[] = [
    `CREATE TABLE IF NOT EXISTS task_dismissals (
        job_id TEXT NOT NULL,
        user_id TEXT NOT NULL,
        dismissed_at INTEGER NOT NULL,
        PRIMARY KEY (job_id, user_id)
    )`,
    `CREATE INDEX IF NOT EXISTS idx_task_dismissals_user ON task_dismissals(user_id)`,
];

// V19: optional widget size hints. `max_size` caps a widget's size (base columns/rows, scaled per breakpoint like
// `min_size`); `phone_height` is the row count used when widgets stack on phones. NULL = the old behaviour.
const V19_WIDGET_SIZE_HINTS: string[] = [
    `ALTER TABLE custom_widgets ADD COLUMN max_size TEXT`,
    `ALTER TABLE custom_widgets ADD COLUMN phone_height INTEGER`,
];

// V20: schedules. A schedule is one run a widget package declares (`schedule_kind`), kept for one server (and
// optionally one stack/container), with the person or API key that made it (`created_by_*`, like an access request's
// requester). `options` is the JSON the kind declares (dataset arguments and history size). `next_run_at` is the
// compare-and-set token the cluster leader claims a due run with; `paused_reason` says why it stopped (a removed
// requester, a revoked permission, a missing widget). Each attempt is one `schedule_runs` row.
const V20_SCHEDULES: string[] = [
    `CREATE TABLE IF NOT EXISTS schedules (
        id TEXT PRIMARY KEY,
        name TEXT NOT NULL,
        widget_type TEXT NOT NULL,
        schedule_kind TEXT NOT NULL,
        server_id TEXT NOT NULL REFERENCES servers(id) ON DELETE CASCADE,
        resource_kind TEXT NOT NULL DEFAULT '' CHECK (resource_kind IN ('', 'stack', 'container')),
        resource_name TEXT NOT NULL DEFAULT '',
        cron TEXT NOT NULL,
        timezone TEXT NOT NULL,
        enabled INTEGER NOT NULL DEFAULT 1,
        options TEXT NOT NULL DEFAULT '{}',
        created_by_type TEXT NOT NULL CHECK (created_by_type IN ('user', 'api_key')),
        created_by_id TEXT NOT NULL,
        created_by_name TEXT NOT NULL,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        last_run_at TEXT,
        next_run_at TEXT,
        paused_reason TEXT
    )`,
    `CREATE INDEX IF NOT EXISTS idx_schedules_server ON schedules(server_id)`,
    `CREATE INDEX IF NOT EXISTS idx_schedules_due ON schedules(enabled, next_run_at)`,
    `CREATE TABLE IF NOT EXISTS schedule_runs (
        id TEXT PRIMARY KEY,
        schedule_id TEXT NOT NULL REFERENCES schedules(id) ON DELETE CASCADE,
        started_at TEXT NOT NULL,
        finished_at TEXT,
        status TEXT NOT NULL DEFAULT 'running' CHECK (status IN ('running', 'success', 'failed', 'skipped')),
        message TEXT,
        job_id TEXT,
        matched_count INTEGER
    )`,
    `CREATE INDEX IF NOT EXISTS idx_schedule_runs_schedule ON schedule_runs(schedule_id, started_at)`,
    // One run per schedule at a time, enforced by the database as well as by startRunRow.
    `CREATE UNIQUE INDEX IF NOT EXISTS idx_schedule_runs_one_running ON schedule_runs(schedule_id) WHERE status = 'running'`,
];
// V23: container gates. A gate keeps one container running only while a URL answers: it holds the check settings,
// the consecutive counters and the last answer, and the person or API key that made it (like a schedule's creator).
// `widget_type` names the installed package whose spec declares the check dataset and the start/stop actions.
const V23_CONTAINER_GATES: string[] = [
    `CREATE TABLE IF NOT EXISTS container_gates (
        id TEXT PRIMARY KEY,
        server_id TEXT NOT NULL REFERENCES servers(id) ON DELETE CASCADE,
        widget_type TEXT NOT NULL,
        resource_kind TEXT NOT NULL DEFAULT 'container' CHECK (resource_kind IN ('container')),
        resource_name TEXT NOT NULL,
        url TEXT NOT NULL,
        network TEXT NOT NULL DEFAULT '',
        interval_s INTEGER NOT NULL DEFAULT 30,
        timeout_s INTEGER NOT NULL DEFAULT 5,
        fail_after INTEGER NOT NULL DEFAULT 3,
        recover_after INTEGER NOT NULL DEFAULT 2,
        accept TEXT NOT NULL DEFAULT '200-399',
        enabled INTEGER NOT NULL DEFAULT 1,
        consecutive_fail INTEGER NOT NULL DEFAULT 0,
        consecutive_ok INTEGER NOT NULL DEFAULT 0,
        last_checked_at TEXT,
        last_ok_at TEXT,
        last_result TEXT,
        held INTEGER NOT NULL DEFAULT 0,
        held_at TEXT,
        paused_reason TEXT,
        created_by_type TEXT NOT NULL CHECK (created_by_type IN ('user', 'api_key')),
        created_by_id TEXT NOT NULL,
        created_by_name TEXT NOT NULL,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
    )`,
    `CREATE INDEX IF NOT EXISTS idx_container_gates_server ON container_gates(server_id)`,
    `CREATE UNIQUE INDEX IF NOT EXISTS idx_container_gates_resource ON container_gates(server_id, resource_name)`,
];
// V24: how often the gate's own stop/start action failed in a row, and when the bell last heard about it.
const V24_CONTAINER_GATE_ACTION_FAILURES: string[] = [
    `ALTER TABLE container_gates ADD COLUMN action_fail_action TEXT NOT NULL DEFAULT ''`,
    `ALTER TABLE container_gates ADD COLUMN action_fail_count INTEGER NOT NULL DEFAULT 0`,
    `ALTER TABLE container_gates ADD COLUMN action_fail_notice_at TEXT`,
];

// ---- Version 25: widget package history ----
// Every upgrade keeps the version it replaced (manifest and files), so a Bosun rollback can optionally put the
// widget packages back to the versions that were installed before the update. The last three versions per package
// are kept; older ones are pruned on install. `source` and `source_ref` are those of the replaced version, so a
// restore goes through the normal install path with the same origin.
const V25_WIDGET_PACKAGE_HISTORY: string[] = [
    `CREATE TABLE IF NOT EXISTS widget_package_history (
        id TEXT PRIMARY KEY,
        package_id TEXT NOT NULL,
        version TEXT NOT NULL,
        manifest TEXT NOT NULL,
        files TEXT NOT NULL DEFAULT '{}',
        source TEXT NOT NULL,
        source_ref TEXT,
        replaced_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP
    )`,
    `CREATE INDEX IF NOT EXISTS idx_widget_package_history_package ON widget_package_history(package_id, replaced_at)`,
];
// V26: reachability gates, not only container gates. The table is rebuilt so its resource kind is open to every kind
// a widget can name and its widget-specific settings live in one JSON `options` column. Existing rows keep their ids,
// owners, counters and held state; a stored network moves to options.network.
//
// reachability_gates is not part of a backup: a dump restore leaves the current table (with its rows) in place and
// re-runs this migration from an older schema_migrations. So the target is created IF NOT EXISTS and the rows are
// copied from container_gates only while that table is still there (a database that ran V26 no longer has it).
export const V26_COPY_CONTAINER_GATES: string[] = [
    `INSERT OR IGNORE INTO reachability_gates (id, server_id, widget_type, resource_kind, resource_name, url, options, interval_s, timeout_s,
        fail_after, recover_after, accept, enabled, consecutive_fail, consecutive_ok, last_checked_at, last_ok_at, last_result,
        held, held_at, paused_reason, action_fail_action, action_fail_count, action_fail_notice_at,
        created_by_type, created_by_id, created_by_name, created_at, updated_at)
     SELECT id, server_id, widget_type, resource_kind, resource_name, url,
        CASE WHEN COALESCE(network, '') = '' THEN '{}' ELSE json_object('network', network) END,
        interval_s, timeout_s, fail_after, recover_after, accept, enabled, consecutive_fail, consecutive_ok,
        last_checked_at, last_ok_at, last_result, held, held_at, paused_reason,
        action_fail_action, action_fail_count, action_fail_notice_at,
        created_by_type, created_by_id, created_by_name, created_at, updated_at
     FROM container_gates`,
    `DROP TABLE container_gates`,
];

const V26_REACHABILITY_GATES: Migration = {
    version: 26,
    name: 'reachability_gates',
    statements: [
        `CREATE TABLE IF NOT EXISTS reachability_gates (
            id TEXT PRIMARY KEY,
            server_id TEXT NOT NULL REFERENCES servers(id) ON DELETE CASCADE,
            widget_type TEXT NOT NULL,
            resource_kind TEXT NOT NULL,
            resource_name TEXT NOT NULL,
            url TEXT NOT NULL,
            options TEXT NOT NULL DEFAULT '{}',
            interval_s INTEGER NOT NULL DEFAULT 30,
            timeout_s INTEGER NOT NULL DEFAULT 5,
            fail_after INTEGER NOT NULL DEFAULT 3,
            recover_after INTEGER NOT NULL DEFAULT 2,
            accept TEXT NOT NULL DEFAULT '200-399',
            enabled INTEGER NOT NULL DEFAULT 1,
            consecutive_fail INTEGER NOT NULL DEFAULT 0,
            consecutive_ok INTEGER NOT NULL DEFAULT 0,
            last_checked_at TEXT,
            last_ok_at TEXT,
            last_result TEXT,
            held INTEGER NOT NULL DEFAULT 0,
            held_at TEXT,
            paused_reason TEXT,
            action_fail_action TEXT NOT NULL DEFAULT '',
            action_fail_count INTEGER NOT NULL DEFAULT 0,
            action_fail_notice_at TEXT,
            created_by_type TEXT NOT NULL CHECK (created_by_type IN ('user', 'api_key')),
            created_by_id TEXT NOT NULL,
            created_by_name TEXT NOT NULL,
            created_at TEXT NOT NULL,
            updated_at TEXT NOT NULL
        )`,
        `CREATE INDEX IF NOT EXISTS idx_reachability_gates_server ON reachability_gates(server_id)`,
        `CREATE UNIQUE INDEX IF NOT EXISTS idx_reachability_gates_resource ON reachability_gates(server_id, resource_kind, resource_name)`,
    ],
    data: async () => ((await listTables()).includes('container_gates')
        ? V26_COPY_CONTAINER_GATES.map(sql => ({ sql }))
        : []),
};

const V22_WIDGET_CREDENTIALS: string[] = [
    // Entries of a widget package's credential kinds (a Git token for one owner, a backup destination for one host).
    // `secrets_enc` is never selected by a read path; only the runner decrypts one entry to hand it to its script.
    `CREATE TABLE IF NOT EXISTS widget_credentials (
        id TEXT PRIMARY KEY,
        package_id TEXT NOT NULL,
        kind TEXT NOT NULL,
        name TEXT NOT NULL,
        public_fields TEXT NOT NULL DEFAULT '{}',
        secrets_enc TEXT NOT NULL DEFAULT '{}',
        servers TEXT NOT NULL DEFAULT '[]',
        is_default INTEGER NOT NULL DEFAULT 0,
        created_by TEXT,
        created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
        updated_by TEXT,
        updated_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
        last_used_at DATETIME,
        last_used_by TEXT,
        last_used_action TEXT
    )`,
    `CREATE INDEX IF NOT EXISTS idx_widget_credentials_kind ON widget_credentials(package_id, kind)`,
    // The table is created empty right here, so it has nothing to clean up. A DELETE of the entries of packages that
    // are gone (a package's entries go with it, see lib/widgets/credentials) must not run a second time: on a dump
    // restore this migration runs again while widget_credentials itself is newer than the restored widget_packages,
    // and it would delete entries of packages the old dump does not know.
];
// V21: access requests may also ask for one command or one terminal session. SQLite cannot alter a CHECK
// constraint, so the table is rebuilt with the wider kind list; every existing row is copied across.
const V21_ACCESS_REQUEST_KINDS: string[] = [
    `CREATE TABLE access_requests_v21 (
        id TEXT PRIMARY KEY,
        requester_type TEXT NOT NULL CHECK (requester_type IN ('user', 'api_key')),
        requester_id TEXT NOT NULL,
        requester_name TEXT NOT NULL,
        kind TEXT NOT NULL CHECK (kind IN ('grant', 'one_time', 'command', 'terminal')),
        permission TEXT NOT NULL,
        server_id TEXT,
        resource_kind TEXT NOT NULL DEFAULT '',
        resource_name TEXT NOT NULL DEFAULT '',
        duration_hours INTEGER,
        action TEXT,
        reason TEXT,
        status TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'approved', 'denied', 'expired', 'cancelled', 'failed')),
        created_at TEXT NOT NULL,
        expires_at TEXT NOT NULL,
        decided_by TEXT,
        decided_by_name TEXT,
        decided_at TEXT,
        decision_note TEXT,
        result TEXT
    )`,
    `INSERT INTO access_requests_v21 (id, requester_type, requester_id, requester_name, kind, permission, server_id, resource_kind, resource_name, duration_hours, action, reason, status, created_at, expires_at, decided_by, decided_by_name, decided_at, decision_note, result)
     SELECT id, requester_type, requester_id, requester_name, kind, permission, server_id, resource_kind, resource_name, duration_hours, action, reason, status, created_at, expires_at, decided_by, decided_by_name, decided_at, decision_note, result FROM access_requests`,
    `DROP TABLE access_requests`,
    `ALTER TABLE access_requests_v21 RENAME TO access_requests`,
    `CREATE INDEX IF NOT EXISTS idx_access_requests_status ON access_requests(status, created_at)`,
    `CREATE INDEX IF NOT EXISTS idx_access_requests_requester ON access_requests(requester_type, requester_id)`,
];


// V27: alternative minimum footprints. A look or widget may list up to four shapes it fits; the instance stores the
// list it adopted and keeps grid_min_w/h as the component-wise loosest floor for react-grid-layout. Existing rows
// have no list and behave as a one-entry list of their current floor.
const V27_MIN_SIZE_OPTIONS: string[] = [
    `ALTER TABLE widgets ADD COLUMN grid_min_sizes TEXT`,
    `ALTER TABLE custom_widgets ADD COLUMN min_sizes TEXT`,
];


// V28: widget repositories. Packages can come from more than the Bosun repository. A repository row names an
// owner/name on github.com, the folder packages live in and the branches behind the Stable and Dev channels.
// The built-in Bosun row cannot be deleted. Packages and their saved history remember the repository they came from.
const V28_WIDGET_REPOSITORIES: string[] = [
    `CREATE TABLE IF NOT EXISTS widget_repositories (
        id TEXT PRIMARY KEY,
        name TEXT NOT NULL,
        repo TEXT NOT NULL,
        path TEXT NOT NULL DEFAULT 'widgets',
        stable_ref TEXT NOT NULL DEFAULT 'main',
        dev_ref TEXT NOT NULL DEFAULT 'dev',
        builtin INTEGER NOT NULL DEFAULT 0,
        created_by TEXT,
        created_at TEXT NOT NULL
    )`,
    `CREATE UNIQUE INDEX IF NOT EXISTS idx_widget_repositories_repo ON widget_repositories(repo)`,
    `INSERT OR IGNORE INTO widget_repositories (id, name, repo, path, stable_ref, dev_ref, builtin, created_by, created_at)
        VALUES ('bosun', 'Bosun', 'reallango/Bosun', 'widgets', 'main', 'dev', 1, NULL, CURRENT_TIMESTAMP)`,
    `INSERT OR IGNORE INTO app_config (key, value, description) VALUES ('widgets.source_repo', 'bosun', 'Repository widget packages are listed from (widget_repositories.id)')`,
    `UPDATE app_config SET description = 'Branch of the selected widget repository that packages are listed from (Stable or Dev)' WHERE key = 'widgets.source_ref'`,
    `ALTER TABLE widget_packages ADD COLUMN source_repo TEXT`,
    `ALTER TABLE widget_package_history ADD COLUMN source_repo TEXT`,
    `UPDATE widget_packages SET source_repo = 'reallango/Bosun' WHERE source = 'github' AND source_repo IS NULL`,
    `UPDATE widget_package_history SET source_repo = 'reallango/Bosun' WHERE source = 'github' AND source_repo IS NULL`,
];

// V29: the last successful result of every screen dataset. Opening a manage screen renders this at once and then
// refreshes it over SSH, so the screen is useful before the host answers. The key covers server, widget type, dataset
// and arguments; one row per key is the latest result. Rows go with their server.
const V29_SCREEN_DATASET_CACHE: string[] = [
    `CREATE TABLE IF NOT EXISTS screen_dataset_cache (
        cache_key TEXT PRIMARY KEY,
        server_id TEXT NOT NULL REFERENCES servers(id) ON DELETE CASCADE,
        widget_type TEXT NOT NULL,
        dataset_id TEXT NOT NULL,
        args TEXT NOT NULL DEFAULT '{}',
        data TEXT NOT NULL,
        collected_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
    )`,
    `CREATE INDEX IF NOT EXISTS idx_screen_dataset_cache_server ON screen_dataset_cache(server_id)`,
    `CREATE INDEX IF NOT EXISTS idx_screen_dataset_cache_updated ON screen_dataset_cache(updated_at)`,
];

// V30: a gate checks a list of URLs, with "all" (every URL must answer) or "any" (one is enough). Existing gates
// keep their one URL as a one-element list. The old `url` column stays and always holds the first URL, so a node still
// running the previous version can read and write the same row during a rolling update.
const V30_REACHABILITY_GATE_URLS: string[] = [
    `ALTER TABLE reachability_gates ADD COLUMN urls TEXT NOT NULL DEFAULT '[]'`,
    `ALTER TABLE reachability_gates ADD COLUMN mode TEXT NOT NULL DEFAULT 'all'`,
    `UPDATE reachability_gates SET urls = json_array(url) WHERE urls IS NULL OR urls = '[]' OR urls = ''`,
];

// V31: the dashboard grid moves to half-size steps. Every stored grid unit is doubled: the widget columns, the
// per-breakpoint rects in `layouts`, and the alternative floors in `grid_min_sizes`. Package manifests keep their old
// units and are converted when they are read into the grid. SQLite's JSON1 functions are not guaranteed, so a data
// step computes the rewrites; it runs in the same transaction as the version row.
const V31_FINE_GRID: Migration = {
    version: 31,
    name: 'finer_grid',
    statements: [],
    data: async () => {
        const info = await rqlite.query('PRAGMA table_info(widgets)');
        const columns = info.values.map(row => String(row[1]));
        const result = await rqlite.query('SELECT * FROM widgets');
        const rows = result.values.map(values => Object.fromEntries(result.columns.map((column, index) => [column, values[index]])));
        return widgetGridUpdateStatements(columns, rows);
    },
};

// V32: the shared registry request budget and digest cache. Docker Hub limits anonymous manifest requests per public
// IP, and a homelab shares one IP, so the counter is one row per registry and login for the whole cluster. The digest
// cache lets a reference looked up on one host answer for another within the dataset's cache time.
const V32_REGISTRY_BUDGET: string[] = [
    `CREATE TABLE IF NOT EXISTS registry_budget (
        registry TEXT NOT NULL,
        login TEXT NOT NULL,
        window_start INTEGER NOT NULL,
        window_sec INTEGER NOT NULL,
        limit_count INTEGER NOT NULL,
        remaining INTEGER,
        spent INTEGER NOT NULL DEFAULT 0,
        reserved INTEGER NOT NULL DEFAULT 0,
        updated_at INTEGER NOT NULL,
        PRIMARY KEY (registry, login)
    )`,
    `CREATE TABLE IF NOT EXISTS registry_digests (
        registry TEXT NOT NULL,
        ref TEXT NOT NULL,
        digest TEXT NOT NULL,
        checked_at INTEGER NOT NULL,
        PRIMARY KEY (registry, ref)
    )`,
    `CREATE INDEX IF NOT EXISTS idx_registry_digests_checked ON registry_digests(checked_at)`,
];

// V33: only Docker Hub has a known default share. Another registry has no limit until it reports ratelimit-* headers;
// existing rows start as "not reported", so they stop using Docker Hub's default. A 429 also stores a short backoff.
const V33_REGISTRY_BUDGET_LIMITS: string[] = [
    `ALTER TABLE registry_budget ADD COLUMN limit_reported INTEGER NOT NULL DEFAULT 0`,
    `ALTER TABLE registry_budget ADD COLUMN backoff_until INTEGER NOT NULL DEFAULT 0`,
];

// V34: remote display sessions (widget API level 21). A package's `display` action creates one; the console page and
// the display_* MCP tools read it. The VNC password is encrypted (password_enc, same scheme as ssh_keys).
const V34_DISPLAY_SESSIONS: string[] = [
    `CREATE TABLE IF NOT EXISTS display_sessions (
        id TEXT PRIMARY KEY,
        user_id TEXT NOT NULL,
        server_id TEXT NOT NULL,
        vm_id TEXT NOT NULL,
        vm_name TEXT,
        protocol TEXT NOT NULL DEFAULT 'vnc',
        host TEXT NOT NULL,
        port INTEGER NOT NULL,
        password_enc TEXT,
        warning TEXT,
        permission TEXT NOT NULL,
        created_at DATETIME NOT NULL,
        expires_at DATETIME NOT NULL,
        closed_at DATETIME
    )`,
    `CREATE INDEX IF NOT EXISTS idx_display_sessions_user ON display_sessions(user_id)`,
    `CREATE INDEX IF NOT EXISTS idx_display_sessions_expiry ON display_sessions(expires_at)`,
];

// V35: a display session is single-use. The WebSocket bridge claims it atomically (used_at) so a second connection
// for the same session is refused; the console page asks for a fresh session when it reconnects.
const V35_DISPLAY_SESSION_USED: string[] = [
    `ALTER TABLE display_sessions ADD COLUMN used_at DATETIME`,
];

// V36: a snapshot display provider (widget API level 22) stores its screenshot/input script ids and the widget/action
// that offered it. VNC sessions leave this null and keep using host/port.
const V36_DISPLAY_SESSION_CONFIG: string[] = [
    `ALTER TABLE display_sessions ADD COLUMN config TEXT`,
];

// V37: secret handles. A value is encrypted with the master key and never returned to an API key or an MCP client;
// callers refer to it by name (`secret:<name>`). A row also carries its use policy: which sinks may resolve it, whether
// only its creator or anyone with permission may use it, an optional use cap, and whether uses notify the owner.
const V37_SECRETS: string[] = [
    `CREATE TABLE IF NOT EXISTS secrets (
        id TEXT PRIMARY KEY,
        name TEXT NOT NULL UNIQUE,
        value_enc TEXT NOT NULL,
        description TEXT,
        server_id TEXT REFERENCES servers(id) ON DELETE CASCADE,
        created_by TEXT NOT NULL,
        allowed_sinks TEXT NOT NULL DEFAULT '["display.type"]',
        use_by TEXT NOT NULL DEFAULT 'creator' CHECK (use_by IN ('creator', 'any_with_permission')),
        max_uses INTEGER,
        use_count INTEGER NOT NULL DEFAULT 0,
        notify_on_use INTEGER NOT NULL DEFAULT 0,
        created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
        updated_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
        last_used_at DATETIME
    )`,
    `CREATE INDEX IF NOT EXISTS idx_secrets_server ON secrets(server_id)`,
    `CREATE TABLE IF NOT EXISTS secret_uses (
        id TEXT PRIMARY KEY,
        secret_id TEXT NOT NULL REFERENCES secrets(id) ON DELETE CASCADE,
        used_at INTEGER NOT NULL,
        sink TEXT NOT NULL,
        server_id TEXT,
        target TEXT,
        principal TEXT NOT NULL,
        outcome TEXT NOT NULL CHECK (outcome IN ('success', 'denied')),
        reason TEXT
    )`,
    `CREATE INDEX IF NOT EXISTS idx_secret_uses_secret_time ON secret_uses(secret_id, used_at)`,
];

// V38: optional expiry. An expired secret is refused at use (`secret.use_denied`, reason `expired`) and kept for a
// 7-day grace period; after that a listing purges it and audits `secret.expire`.
const V38_SECRET_EXPIRY: string[] = [
    `ALTER TABLE secrets ADD COLUMN expires_at DATETIME`,
];

// V39: phone notifications. One row per notification pushed to ntfy (the key makes delivery at most once across a
// leader change), and one row per Approve/Deny button (only the SHA-256 of the token is stored; the token itself is
// only ever in the URL that was sent).
const V39_PHONE_NOTIFICATIONS: string[] = [
    `CREATE TABLE IF NOT EXISTS notification_deliveries (
        notification_id TEXT PRIMARY KEY,
        channel TEXT NOT NULL DEFAULT 'ntfy',
        status TEXT NOT NULL DEFAULT 'sending',
        attempts INTEGER NOT NULL DEFAULT 0,
        error TEXT,
        created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
        updated_at DATETIME DEFAULT CURRENT_TIMESTAMP
    )`,
    `CREATE INDEX IF NOT EXISTS idx_notification_deliveries_status ON notification_deliveries(status)`,
    `CREATE TABLE IF NOT EXISTS phone_links (
        token_hash TEXT PRIMARY KEY,
        request_id TEXT NOT NULL,
        action TEXT NOT NULL CHECK (action IN ('approve', 'deny')),
        decide_as_user_id TEXT NOT NULL,
        created_at DATETIME NOT NULL,
        expires_at DATETIME NOT NULL,
        used_at DATETIME,
        revoked INTEGER NOT NULL DEFAULT 0,
        attempts INTEGER NOT NULL DEFAULT 0,
        sent_at DATETIME
    )`,
    `CREATE INDEX IF NOT EXISTS idx_phone_links_request ON phone_links(request_id)`,
    `CREATE INDEX IF NOT EXISTS idx_phone_links_expiry ON phone_links(expires_at)`,
    `CREATE INDEX IF NOT EXISTS idx_notifications_server_kind ON notifications(server_id, kind, created_at)`,
];

// V40: `servers.platform` becomes an OS package id instead of the closed `linux | windows` set. SQLite cannot drop
// a CHECK constraint, so the table is rebuilt exactly as it is today minus that CHECK. The final column order is the
// order the earlier migrations left behind (the baseline columns, then the ALTER TABLE additions). Its PRIMARY KEY
// and UNIQUE(name) indexes come back with the table; it has no explicit indexes to recreate.
//
// About 15 tables reference servers(id) ON DELETE CASCADE. rqlite runs without `-fk` (see
// s6-overlay/s6-rc.d/rqlite/run), so foreign keys are not enforced and DROP TABLE does not cascade into those rows;
// no child table's REFERENCES text changes. Every row is copied before the drop, and the copy, drop and rename run in
// the same transaction as the version row (the runner), so a crash cannot leave a half-built servers table.
// The `IF NOT EXISTS` / `INSERT OR IGNORE` forms keep a re-run on a database that already applied V40 harmless.
const V40_OS_PACKAGES: string[] = [
    `CREATE TABLE IF NOT EXISTS servers_v40 (
        id TEXT PRIMARY KEY,
        name TEXT NOT NULL UNIQUE,
        hostname TEXT NOT NULL,
        ssh_port INTEGER NOT NULL DEFAULT 22,
        ssh_user TEXT NOT NULL,
        ssh_key_id TEXT REFERENCES ssh_keys(id) ON DELETE SET NULL,
        platform TEXT NOT NULL DEFAULT 'linux',
        os_type TEXT,
        os_version TEXT,
        os_codename TEXT,
        kernel_version TEXT,
        cpu_model TEXT,
        cpu_cores INTEGER,
        total_ram_mb INTEGER,
        notes TEXT,
        tags TEXT NOT NULL DEFAULT '[]',
        capabilities TEXT NOT NULL DEFAULT '{}',
        poll_enabled INTEGER NOT NULL DEFAULT 1,
        poll_interval_sec INTEGER NOT NULL DEFAULT 15,
        is_online INTEGER NOT NULL DEFAULT 0,
        last_seen DATETIME,
        last_error TEXT,
        host_key_fingerprint TEXT,
        poll_requested_at INTEGER,
        created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
        updated_at DATETIME DEFAULT CURRENT_TIMESTAMP,
        mac_address TEXT,
        updates_requested_at INTEGER,
        mac_address_alt TEXT,
        shell_user TEXT,
        shell_key_id TEXT
    )`,
    `INSERT OR IGNORE INTO servers_v40 (id, name, hostname, ssh_port, ssh_user, ssh_key_id, platform, os_type, os_version,
        os_codename, kernel_version, cpu_model, cpu_cores, total_ram_mb, notes, tags, capabilities, poll_enabled,
        poll_interval_sec, is_online, last_seen, last_error, host_key_fingerprint, poll_requested_at, created_at,
        updated_at, mac_address, updates_requested_at, mac_address_alt, shell_user, shell_key_id)
     SELECT id, name, hostname, ssh_port, ssh_user, ssh_key_id, platform, os_type, os_version,
        os_codename, kernel_version, cpu_model, cpu_cores, total_ram_mb, notes, tags, capabilities, poll_enabled,
        poll_interval_sec, is_online, last_seen, last_error, host_key_fingerprint, poll_requested_at, created_at,
        updated_at, mac_address, updates_requested_at, mac_address_alt, shell_user, shell_key_id
     FROM servers`,
    `DROP TABLE servers`,
    `ALTER TABLE servers_v40 RENAME TO servers`,

    // Empty for now: phase 2 seeds the bundled Linux and Windows packages and adds import/history.
    `CREATE TABLE IF NOT EXISTS os_packages (
        id TEXT PRIMARY KEY,
        name TEXT NOT NULL,
        version TEXT NOT NULL,
        description TEXT NOT NULL DEFAULT '',
        author TEXT NOT NULL DEFAULT '',
        source TEXT NOT NULL CHECK (source IN ('github', 'upload', 'bundled')),
        source_ref TEXT,
        manifest TEXT NOT NULL,
        files TEXT NOT NULL DEFAULT '{}',
        protected INTEGER NOT NULL DEFAULT 0,
        installed_by TEXT,
        installed_at DATETIME DEFAULT CURRENT_TIMESTAMP,
        updated_at DATETIME DEFAULT CURRENT_TIMESTAMP,
        content_hash TEXT,
        source_repo TEXT
    )`,
    `CREATE TABLE IF NOT EXISTS os_package_history (
        id TEXT PRIMARY KEY,
        package_id TEXT NOT NULL,
        version TEXT NOT NULL,
        manifest TEXT NOT NULL,
        files TEXT NOT NULL DEFAULT '{}',
        source TEXT NOT NULL,
        source_ref TEXT,
        replaced_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP
    )`,
    `CREATE INDEX IF NOT EXISTS idx_os_package_history_package ON os_package_history(package_id, replaced_at)`,
];

// ---- Version 41: a permission no access level holds ----
// permission_definitions.default_level gains 'explicit': not even Full access holds such a permission, only an
// explicit group grant or an approved access request. The File Manager's Unraid flash drive permission uses it.
// SQLite cannot change a CHECK in place, so the table is rebuilt.
const V41_EXPLICIT_DEFAULT_LEVEL: string[] = [
    `CREATE TABLE permission_definitions_v41 (
        id TEXT PRIMARY KEY,
        source TEXT NOT NULL,
        label TEXT NOT NULL,
        description TEXT NOT NULL,
        group_name TEXT NOT NULL,
        default_level TEXT NOT NULL CHECK (default_level IN ('viewer', 'operator', 'admin', 'explicit')),
        risk TEXT NOT NULL CHECK (risk IN ('low', 'medium', 'high')),
        scope TEXT NOT NULL CHECK (scope IN ('server', 'global')),
        implies TEXT NOT NULL DEFAULT '[]',
        registered_at DATETIME DEFAULT CURRENT_TIMESTAMP
    )`,
    `INSERT INTO permission_definitions_v41 (id, source, label, description, group_name, default_level, risk, scope, implies, registered_at)
        SELECT id, source, label, description, group_name, default_level, risk, scope, implies, registered_at FROM permission_definitions`,
    `DROP TABLE permission_definitions`,
    `ALTER TABLE permission_definitions_v41 RENAME TO permission_definitions`,
];

// ---- Version 42: cross-server transfers ----
// One row per transfer job. The record outlives the HTTP request; the manifest and result let a later explicit
// delete-source action work from the same snapshot the copy verified.
const V42_TRANSFERS: string[] = [
    `CREATE TABLE IF NOT EXISTS transfers (
        id TEXT PRIMARY KEY,
        owner_user_id TEXT,
        from_server_id TEXT NOT NULL,
        from_path TEXT NOT NULL,
        from_jail TEXT,
        to_server_id TEXT NOT NULL,
        to_dir TEXT NOT NULL,
        to_jail TEXT,
        mode TEXT NOT NULL CHECK (mode IN ('copy', 'move')),
        conflict TEXT NOT NULL CHECK (conflict IN ('skip', 'overwrite', 'rename')),
        preserve_mtime INTEGER NOT NULL DEFAULT 1,
        status TEXT NOT NULL CHECK (status IN ('queued', 'running', 'verifying', 'deleting', 'done', 'failed', 'cancelled')),
        phase TEXT,
        node TEXT,
        files_total INTEGER NOT NULL DEFAULT 0,
        files_done INTEGER NOT NULL DEFAULT 0,
        bytes_total INTEGER NOT NULL DEFAULT 0,
        bytes_done INTEGER NOT NULL DEFAULT 0,
        current_item TEXT,
        message TEXT,
        result TEXT,
        manifest TEXT,
        cancel_requested INTEGER NOT NULL DEFAULT 0,
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL,
        finished_at INTEGER
    )`,
    `CREATE INDEX IF NOT EXISTS idx_transfers_owner ON transfers(owner_user_id, created_at)`,
    `CREATE INDEX IF NOT EXISTS idx_transfers_status ON transfers(status, updated_at)`,
    `CREATE INDEX IF NOT EXISTS idx_transfers_servers ON transfers(from_server_id, to_server_id, status)`,
    ...TRANSFER_LIMIT_DEFAULTS.map(([k, v, d]) =>
        `INSERT OR IGNORE INTO app_config (key, value, description) VALUES ('${k}', '${v.replace(/'/g, "''")}', '${d.replace(/'/g, "''")}')`),
];

// ---- Version 43: OIDC identities ----
// One row per (issuer, subject) link. First sign-in links by verified email; afterwards only this row is consulted,
// so a later email change at the provider does not matter. Deleting a user removes their links.
const V43_OIDC_IDENTITIES: string[] = [
    `CREATE TABLE IF NOT EXISTS oidc_identities (
        id TEXT PRIMARY KEY,
        user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        issuer TEXT NOT NULL,
        subject TEXT NOT NULL,
        email_at_link_time TEXT,
        created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
        last_login_at DATETIME,
        UNIQUE(issuer, subject)
    )`,
    `CREATE INDEX IF NOT EXISTS idx_oidc_identities_user ON oidc_identities(user_id)`,
];

// ---- Version 44: share a secret with one permission group ----
// `use_by` keeps its CHECK ('creator', 'any_with_permission') and a group-shared row stores 'creator', so an older
// build fails closed (creator only) instead of letting everyone in. The group is checked at every use, so removing a
// principal from the group takes effect at once.
const V44_SECRET_GROUP_SHARING: string[] = [
    `ALTER TABLE secrets ADD COLUMN use_group_id TEXT`,
    `CREATE INDEX IF NOT EXISTS idx_secrets_use_group ON secrets(use_group_id)`,
];

// ---- Version 45: label a secret with the instance that created it ----
// A label only: it never changes who may use a secret. A test-lab teardown can delete every secret of one instance in
// one call, and audit entries carry the label so one instance's activity can be found.
const V45_SECRET_INSTANCE: string[] = [
    `ALTER TABLE secrets ADD COLUMN instance_id TEXT`,
    `CREATE INDEX IF NOT EXISTS idx_secrets_instance ON secrets(instance_id)`,
];

// ---- Version 46: standing grants for grant-only sinks ----
// A person with Full access sets up, in advance, that a permission group may use a grant-only sink (`terminal.send`)
// for secrets whose name matches a pattern, for up to 30 days. Nothing here widens WHO may use a secret: the usual
// creator/group/permission/expiry/max_uses/rate-limit checks still run, and the grant is read on every use.
// V45 is reserved for the instance-scoped secrets work in a parallel change, so this takes the next free number.
const V46_SECRET_STANDING_GRANTS: string[] = [
    `CREATE TABLE IF NOT EXISTS secret_standing_grants (
        id TEXT PRIMARY KEY,
        group_id TEXT NOT NULL,
        sink TEXT NOT NULL,
        name_pattern TEXT NOT NULL,
        server_id TEXT,
        expires_at DATETIME NOT NULL,
        created_by TEXT NOT NULL,
        created_at DATETIME DEFAULT CURRENT_TIMESTAMP
    )`,
    `CREATE INDEX IF NOT EXISTS idx_secret_standing_grants_sink_group ON secret_standing_grants(sink, group_id)`,
];

// ---- Version 47: who added a server ----
// The identity of the principal that created the server, as the same JSON shape the secrets store uses
// ({type, id, name}). It is what lets a principal that holds only `servers.provision` delete the servers it added
// itself, and nothing else. Existing rows stay NULL and are never deletable by that narrow path.
const V47_SERVER_CREATED_BY: string[] = [
    `ALTER TABLE servers ADD COLUMN created_by TEXT`,
];

// ---- Version 48: the ownership report (label scan) ----
// Rows about Docker containers, networks and volumes that carry Bosun's own labels, and the unowned ones seen beside
// them. The table is for REPORTING, HISTORY and CLEANUP only: an authorization decision always re-reads the label on the
// Docker object (see widgets/docker/scripts/lib/own.sh). A re-attach suggestion stored here changes nothing by itself;
// an admin confirms it. The name is generic (`owned_objects`) so core carries no Docker-specific table.
const V48_OWNED_OBJECTS: string[] = [
    `CREATE TABLE IF NOT EXISTS owned_objects (
        id TEXT PRIMARY KEY,
        server_id TEXT NOT NULL,
        kind TEXT NOT NULL,
        name TEXT,
        owner TEXT,
        owner_name TEXT,
        instance TEXT,
        status TEXT NOT NULL,
        image TEXT,
        stack TEXT,
        privileged INTEGER NOT NULL DEFAULT 0,
        risky INTEGER NOT NULL DEFAULT 0,
        docker_id TEXT,
        first_seen DATETIME,
        last_seen DATETIME,
        missing_scans INTEGER NOT NULL DEFAULT 0,
        note TEXT,
        suggestion TEXT,
        orphan INTEGER NOT NULL DEFAULT 0
    )`,
    `CREATE INDEX IF NOT EXISTS idx_owned_objects_server_status ON owned_objects(server_id, status)`,
    `CREATE INDEX IF NOT EXISTS idx_owned_objects_instance ON owned_objects(instance)`,
];

// ---- Version 49: an access token for a private widget repository ----
// A repository may carry a GitHub access token, encrypted with the master key (the same scheme as package secrets).
// The column is nullable: a public repository has none and behaves as before. No read path selects the ciphertext
// for a client; only the server decrypts it, to sign one request, and responses say `hasToken` instead.
const V49_WIDGET_REPOSITORY_TOKEN: string[] = [
    `ALTER TABLE widget_repositories ADD COLUMN token_enc TEXT`,
];

export const MIGRATIONS: Migration[] = [
    {
        version: 1,
        name: 'baseline',
        statements: [
            ...BASELINE,
            ...DEFAULT_CONFIG.map(([k, v, d]) =>
                `INSERT OR IGNORE INTO app_config (key, value, description) VALUES ('${k}', '${v.replace(/'/g, "''")}', '${d.replace(/'/g, "''")}')`),
        ],
    },
    { version: 2, name: 'wol_and_custom_widgets', statements: V2_WOL_AND_CUSTOM_WIDGETS },
    { version: 3, name: 'wol_hosts', statements: V3_WOL_HOSTS },
    { version: 4, name: 'access', statements: V4_ACCESS },
    { version: 5, name: 'permissions', statements: V5_PERMISSIONS },
    { version: 6, name: 'shell_account', statements: V6_SHELL_ACCOUNT },
    { version: 7, name: 'widget_packages', statements: V7_WIDGET_PACKAGES },
    { version: 8, name: 'deny_grants', statements: V8_DENY_GRANTS },
    { version: 9, name: 'bundled_packages', statements: V9_BUNDLED },
    { version: 10, name: 'metric_definitions', statements: V10_METRIC_DEFINITIONS },
    { version: 11, name: 'package_content_hash', statements: V11_PACKAGE_HASH },
    { version: 12, name: 'package_jobs', statements: V12_PACKAGE_JOBS },
    { version: 13, name: 'exec_permission', statements: V13_EXEC_PERMISSION },
    { version: 14, name: 'job_tasks', statements: V14_JOB_TASKS },
    { version: 15, name: 'notification_kinds', statements: V15_NOTIFICATION_KINDS },
    { version: 16, name: 'resource_grants', statements: V16_RESOURCE_GRANTS },
    { version: 17, name: 'access_requests', statements: V17_ACCESS_REQUESTS },
    { version: 18, name: 'task_dismissals', statements: V18_TASK_DISMISSALS },
    { version: 19, name: 'widget_size_hints', statements: V19_WIDGET_SIZE_HINTS },
    { version: 20, name: 'schedules', statements: V20_SCHEDULES },
    { version: 21, name: 'access_request_kinds', statements: V21_ACCESS_REQUEST_KINDS },
    { version: 22, name: 'widget_credentials', statements: V22_WIDGET_CREDENTIALS },
    { version: 23, name: 'container_gates', statements: V23_CONTAINER_GATES },
    { version: 24, name: 'container_gate_action_failures', statements: V24_CONTAINER_GATE_ACTION_FAILURES },
    { version: 25, name: 'widget_package_history', statements: V25_WIDGET_PACKAGE_HISTORY },
    V26_REACHABILITY_GATES,
    { version: 27, name: 'min_size_options', statements: V27_MIN_SIZE_OPTIONS },
    { version: 28, name: 'widget_repositories', statements: V28_WIDGET_REPOSITORIES },
    { version: 29, name: 'screen_dataset_cache', statements: V29_SCREEN_DATASET_CACHE },
    { version: 30, name: 'reachability_gate_urls', statements: V30_REACHABILITY_GATE_URLS },
    V31_FINE_GRID,
    { version: 32, name: 'registry_budget', statements: V32_REGISTRY_BUDGET },
    { version: 33, name: 'registry_budget_limits', statements: V33_REGISTRY_BUDGET_LIMITS },
    { version: 34, name: 'display_sessions', statements: V34_DISPLAY_SESSIONS },
    { version: 35, name: 'display_session_used', statements: V35_DISPLAY_SESSION_USED },
    { version: 36, name: 'display_session_config', statements: V36_DISPLAY_SESSION_CONFIG },
    { version: 37, name: 'secrets', statements: V37_SECRETS },
    { version: 38, name: 'secret_expiry', statements: V38_SECRET_EXPIRY },
    { version: 39, name: 'phone_notifications', statements: V39_PHONE_NOTIFICATIONS },
    { version: 40, name: 'os_packages', statements: V40_OS_PACKAGES },
    { version: 41, name: 'explicit_default_level', statements: V41_EXPLICIT_DEFAULT_LEVEL },
    { version: 42, name: 'cross_server_transfers', statements: V42_TRANSFERS },
    { version: 43, name: 'oidc_identities', statements: V43_OIDC_IDENTITIES },
    { version: 44, name: 'secret_group_sharing', statements: V44_SECRET_GROUP_SHARING },
    { version: 45, name: 'secret_instance', statements: V45_SECRET_INSTANCE },
    { version: 46, name: 'secret_standing_grants', statements: V46_SECRET_STANDING_GRANTS },
    { version: 47, name: 'server_created_by', statements: V47_SERVER_CREATED_BY },
    { version: 48, name: 'owned_objects', statements: V48_OWNED_OBJECTS },
    { version: 49, name: 'widget_repository_token', statements: V49_WIDGET_REPOSITORY_TOKEN },
];

/** The schema version this build expects. */
export const SCHEMA_VERSION: number = MIGRATIONS[MIGRATIONS.length - 1].version;

/** Expected versions as strings (kept for backup metadata). */
export const EXPECTED_MIGRATIONS: string[] = MIGRATIONS.map(m => String(m.version));

/** Tables the application expects to exist once the schema is current. */
export const CORE_TABLES: string[] = [
    'schema_migrations',
    'app_config',
    'users',
    'sessions',
    'ssh_keys',
    'servers',
    'dashboards',
    'widgets',
    'host_snapshots',
    'metric_samples',
    'metric_rollups',
    'audit_log',
    'alert_rules',
    'notifications',
    'notification_channels',
    'custom_widgets',
    'api_keys',
    'password_resets',
    'mfa_challenges',
    'permission_groups',
    'permission_grants',
    'server_groups',
    'server_group_members',
    'user_groups',
    'api_key_groups',
    'permission_definitions',
    'widget_packages',
    'metric_definitions',
    'task_dismissals',
    'schedules',
    'schedule_runs',
    'widget_credentials',
    'reachability_gates',
    'widget_package_history',
    'widget_repositories',
    'screen_dataset_cache',
    'registry_budget',
    'registry_digests',
    'secrets',
    'secret_uses',
    'owned_objects',
    'secret_standing_grants',
    'notification_deliveries',
    'phone_links',
    'transfers',
    'oidc_identities',
];

export class LegacySchemaError extends Error {
    constructor() {
        super('Database was created by an older Bosun schema (pre-2.0) and cannot be upgraded in place. ' +
            'Start with an empty data volume, or set BOSUN_DB_RESET=1 once to drop all tables and re-create the schema.');
        this.name = 'LegacySchemaError';
    }
}

async function listTables(): Promise<string[]> {
    const r = await rqlite.query("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%'");
    return r.values.map(row => String(row[0]));
}

/** Drop every table (used only for an explicit BOSUN_DB_RESET=1). */
async function dropAllTables(tables: string[]): Promise<void> {
    if (!tables.length) return;
    await rqlite.executeBatch(
        [{ sql: 'PRAGMA foreign_keys = OFF' }, ...tables.map(t => ({ sql: `DROP TABLE IF EXISTS "${t.replace(/"/g, '""')}"` }))],
        { transaction: true },
    );
}

/** Highest applied schema version (0 when the schema is empty). */
export async function getCurrentVersion(): Promise<number> {
    const tables = await listTables();
    if (!tables.includes('schema_migrations')) return 0;
    const r = await rqlite.query('SELECT MAX(version) FROM schema_migrations');
    return Number(r.values[0]?.[0] ?? 0) || 0;
}

/** `ALTER TABLE <table> ADD COLUMN <column>`; both names are plain identifiers in these migrations. */
const ADD_COLUMN = /^\s*ALTER\s+TABLE\s+(?:IF\s+EXISTS\s+)?["'`[]?(\w+)["'`\]]?\s+ADD\s+(?:COLUMN\s+)?["'`[]?(\w+)/i;
/** `CREATE TABLE [IF NOT EXISTS] <table>`; group 1 is the IF NOT EXISTS clause, group 2 the table. */
const CREATE_TABLE = /^\s*CREATE\s+TABLE\s+(IF\s+NOT\s+EXISTS\s+)?["'`[]?(\w+)/i;
/** `ALTER TABLE <old> RENAME TO <new>`. */
const RENAME_TABLE = /^\s*ALTER\s+TABLE\s+["'`[]?(\w+)["'`\]]?\s+RENAME\s+TO\s+["'`[]?(\w+)/i;
/** `DROP TABLE [IF EXISTS] <table>`. */
const DROP_TABLE = /^\s*DROP\s+TABLE\s+(?:IF\s+EXISTS\s+)?["'`[]?(\w+)/i;

/** Columns of a table, or null when the table does not exist. */
async function tableColumns(table: string): Promise<Set<string> | null> {
    const result = await rqlite.query(`PRAGMA table_info(${table})`);
    if (!result.values.length) return null;
    return new Set(result.values.map(row => String(row[1])));
}

/**
 * A SQL dump restore replaces only the tables the dump holds and records the dump's `schema_migrations`, so every
 * migration after that version runs again - against tables the dump did not contain at their current shape (secrets,
 * display_sessions, registry_budget, ...). An ADD COLUMN on one of those would fail with "duplicate column name" and
 * every later start with it, so such a statement is dropped when the column is already there. A table a later
 * migration has since dropped or renamed has nothing left to alter either.
 *
 * The columns are read before the batch runs, so a table the batch itself creates (or renames to) is not in the schema
 * yet: for those the ALTER is always kept, or its column would silently be missing from every fresh install. A
 * `CREATE TABLE IF NOT EXISTS` may be a no-op on an existing table, so there the current columns still decide.
 *
 * (The other statement kinds are already re-run safe: CREATE ... IF NOT EXISTS, CREATE INDEX IF NOT EXISTS, INSERT OR
 * IGNORE seeds, data steps that skip rows already in their new shape, and table rebuilds, which only run when the
 * table they rebuild is older than them - a table the dump replaced.)
 */
export async function skipAppliedAddColumns(
    statements: MigrationStatement[],
    columnsOf: (table: string) => Promise<Set<string> | null> = tableColumns,
): Promise<MigrationStatement[]> {
    const columns = new Map<string, Set<string> | null>();
    /** Tables an earlier statement of this batch makes: true when the batch certainly creates it, false for IF NOT EXISTS. */
    const made = new Map<string, boolean>();
    const dropped = new Set<string>();
    const known = async (table: string) => {
        if (!columns.has(table)) columns.set(table, await columnsOf(table));
        return columns.get(table)!;
    };
    const kept: MigrationStatement[] = [];
    for (const statement of statements) {
        const create = CREATE_TABLE.exec(statement.sql);
        if (create) {
            made.set(create[2], !create[1] || dropped.has(create[2]));
            columns.delete(create[2]);
            kept.push(statement);
            continue;
        }
        const rename = RENAME_TABLE.exec(statement.sql);
        if (rename) {
            made.set(rename[2], true);
            columns.delete(rename[1]);
            columns.delete(rename[2]);
            dropped.delete(rename[2]);
            kept.push(statement);
            continue;
        }
        const drop = DROP_TABLE.exec(statement.sql);
        if (drop) {
            made.delete(drop[1]);
            dropped.add(drop[1]);
            columns.delete(drop[1]);
            kept.push(statement);
            continue;
        }
        const target = ADD_COLUMN.exec(statement.sql);
        if (!target) {
            kept.push(statement);
            continue;
        }
        const [, table, column] = target;
        const madeHere = made.get(table);
        if (madeHere === true) {
            kept.push(statement);
            continue;
        }
        const current = await known(table);
        if (madeHere === false && current === null) {
            // CREATE TABLE IF NOT EXISTS makes it in this batch, and the columns read now do not know it yet.
            kept.push(statement);
            continue;
        }
        if (current === null) {
            console.log(`[db] skipping "${statement.sql.trim()}": table ${table} no longer exists`);
            continue;
        }
        if (current.has(column)) {
            console.log(`[db] skipping "${statement.sql.trim()}": ${table}.${column} already exists`);
            continue;
        }
        current.add(column);
        kept.push(statement);
    }
    return kept;
}

export async function runMigrations(): Promise<void> {
    let tables = await listTables();
    const legacy = tables.includes('migrations') && !tables.includes('schema_migrations');
    // Only a legacy schema is ever reset, so leaving BOSUN_DB_RESET=1 set
    // cannot wipe a current database on a later restart.
    if (legacy) {
        if (process.env.BOSUN_DB_RESET !== '1') throw new LegacySchemaError();
        console.warn(`[db] BOSUN_DB_RESET=1: dropping ${tables.length} legacy table(s) and re-creating the schema`);
        await dropAllTables(tables);
        tables = [];
    }

    await rqlite.execute(`CREATE TABLE IF NOT EXISTS schema_migrations (
        version INTEGER PRIMARY KEY,
        name TEXT NOT NULL,
        applied_at DATETIME DEFAULT CURRENT_TIMESTAMP
    )`);

    const current = await getCurrentVersion();
    if (current > SCHEMA_VERSION) {
        throw new Error(`Database schema version ${current} is newer than this build supports (${SCHEMA_VERSION}). Refusing to start; restore a matching image or backup.`);
    }

    for (const m of MIGRATIONS) {
        if (m.version <= current) continue;
        try {
            const dataStatements = m.data ? await m.data() : [];
            const statements = await skipAppliedAddColumns([
                ...m.statements.map(sql => ({ sql })),
                ...dataStatements,
            ]);
            console.log(`[db] applying schema migration ${m.version} (${m.name}, ${statements.length + 1} statements)`);
            await rqlite.executeBatch(
                [
                    ...statements,
                    { sql: 'INSERT INTO schema_migrations (version, name) VALUES (?, ?)', params: [m.version, m.name] },
                ],
                { transaction: true },
            );
        } catch (err) {
            // In a cluster every node starts the same migrations; the loser of
            // the race gets an error (duplicate column / version) after the
            // winner's transaction committed. That is success, not failure.
            if ((await getCurrentVersion().catch(() => 0)) >= m.version) {
                console.log(`[db] migration ${m.version} was applied by another node`);
                continue;
            }
            throw err;
        }
    }
    console.log(`[db] schema at version ${SCHEMA_VERSION}`);
}

export interface MigrationStatus {
    expected: string[];
    applied: string[];
    /** Expected versions that have not been applied yet. */
    missing: string[];
    /** Applied versions this build does not know about (e.g. after a downgrade). */
    pending: string[];
    schemaVersion: string;
    legacy: boolean;
    upToDate: boolean;
}

export async function getMigrationStatus(): Promise<MigrationStatus> {
    const tables = await listTables();
    const legacy = tables.includes('migrations') && !tables.includes('schema_migrations');
    let applied: string[] = [];
    if (tables.includes('schema_migrations')) {
        const r = await rqlite.query('SELECT version FROM schema_migrations ORDER BY version');
        applied = r.values.map(row => String(row[0]));
    }
    const appliedSet = new Set(applied);
    const expectedSet = new Set(EXPECTED_MIGRATIONS);
    const missing = EXPECTED_MIGRATIONS.filter(v => !appliedSet.has(v));
    return {
        expected: EXPECTED_MIGRATIONS,
        applied,
        missing,
        pending: applied.filter(v => !expectedSet.has(v)),
        schemaVersion: applied.length ? applied[applied.length - 1] : '0',
        legacy,
        upToDate: !legacy && missing.length === 0,
    };
}

export async function getConfig(key: string): Promise<string | null> {
    try {
        const result = await rqlite.query("SELECT value FROM app_config WHERE key = ?", [key]);
        return result.values && result.values.length > 0 ? result.values[0][0] as string : null;
    } catch {
        return null;
    }
}

export async function setConfig(key: string, value: string): Promise<void> {
    await rqlite.execute(
        "INSERT INTO app_config (key, value, updated_at) VALUES (?, ?, CURRENT_TIMESTAMP) ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = CURRENT_TIMESTAMP",
        [key, value]
    );
}
