import { fail, internalError } from '@/lib/api/response';
import { formatMac } from '@/lib/network/wake-on-lan';
import { NextRequest, NextResponse } from 'next/server';
import { requireAuth, requireLevel } from '@/lib/auth/middleware';
import { requirePermission } from '@/lib/permissions/authorize';
import { rqlite, rowsToObjects } from '@/lib/db/rqlite-client';
import { logAudit, AuditActions } from '@/lib/audit/logger';
import { SHELL_ACCOUNT_RE } from '@/lib/ssh/shell-account';
import { visibleServerIds } from '@/lib/permissions/effective';
import { parsePrincipal, principalInfo } from '@/lib/auth/principal';
import { getAdapter } from '@/lib/os/registry';
import { validatePlatformInput } from '@/lib/os/platforms';
import crypto from 'crypto';

export async function GET(request: NextRequest) {
  try {
    const payload = await requireLevel(request, 'viewer');
    if (payload instanceof NextResponse) return payload;
    const result = await rqlite.query('SELECT id, name, hostname, ssh_port, ssh_user, ssh_key_id, shell_user, shell_key_id, platform, os_type, os_version, cpu_model, cpu_cores, total_ram_mb, is_online, last_seen, last_error, poll_enabled, poll_interval_sec, capabilities, mac_address, mac_address_alt, created_by FROM servers ORDER BY name');
    // Servers a permission group hides (servers.view denied) are not listed.
    const visible = await visibleServerIds(payload);
    const servers = rowsToObjects(result).filter(s => visible === '*' || visible.has(String(s.id))).map(s => ({ 
      id: s.id, 
      name: s.name, 
      host: s.hostname,
      ssh_port: s.ssh_port,
      ssh_user: s.ssh_user,
      ssh_key_id: s.ssh_key_id,
      shell_user: s.shell_user ?? null,
      shell_enabled: Boolean(s.shell_user && s.shell_key_id),
      os_type: s.os_type,
      os_version: s.os_version,
      platform: s.platform || 'linux',
      cpu_model: s.cpu_model,
      cpu_cores: s.cpu_cores,
      total_ram_mb: s.total_ram_mb,
      is_online: Boolean(s.is_online),
      last_seen: s.last_seen,
      last_error: s.last_error,
      mac_address: s.mac_address ?? null,
      mac_address_alt: s.mac_address_alt ?? null,
      poll_enabled: Boolean(s.poll_enabled),
      poll_interval_sec: s.poll_interval_sec,
      capabilities: (() => { try { return JSON.parse(String(s.capabilities || '{}')); } catch { return {}; } })(),
      created_by: parsePrincipal(s.created_by),
    }));
    return NextResponse.json({ data: { servers } });
  } catch (error) {
    console.error('Servers list error:', error);
    return internalError(error);
  }
}

export async function POST(request: NextRequest) {
  try {
    const payload = await requireAuth(request);
    if (payload instanceof NextResponse) return payload;
    // Adding a server goes with provisioning it: one permission, not Full access.
    const denied = await requirePermission(payload, 'servers.provision');
    if (denied) return denied;
    const { name, hostname, ssh_port, ssh_user, ssh_key_id, shell_user, shell_key_id, notes, tags, platform, mac_address, mac_address_alt, host_key_fingerprint } = await request.json();
    // The host key seen while provisioning (optional): pinned from the start instead of on the first poll.
    const hostKey = typeof host_key_fingerprint === 'string' && /^SHA256:[A-Za-z0-9+/]{43}$/.test(host_key_fingerprint) ? host_key_fingerprint : null;
    // Unset MACs stay NULL so the poller fills them from the host's NICs.
    let mac: string | null = null;
    let macAlt: string | null = null;
    if (mac_address_alt) {
      macAlt = formatMac(String(mac_address_alt));
      if (!macAlt) return NextResponse.json({ error: { message: 'Invalid alternate MAC address' } }, { status: 400 });
    }
    if (mac_address) {
      mac = formatMac(String(mac_address));
      if (!mac) return NextResponse.json({ error: { message: 'Invalid MAC address' } }, { status: 400 });
    }
    if (!name || !hostname || !ssh_user) return NextResponse.json({ error: { message: 'name, hostname, ssh_user required' } }, { status: 400 });
    if ((shell_user || shell_key_id) && !(typeof shell_user === 'string' && SHELL_ACCOUNT_RE.test(shell_user) && typeof shell_key_id === 'string' && shell_user !== ssh_user && shell_key_id !== ssh_key_id)) {
      return NextResponse.json({ error: { message: 'shell_user and shell_key_id must be given together, shell_user must be a valid account name different from ssh_user, and the key must differ from ssh_key_id' } }, { status: 400 });
    }
    const platformCheck = validatePlatformInput(platform);
    if (!platformCheck.ok) return NextResponse.json({ error: { message: platformCheck.message } }, { status: 400 });
    const taken = await rqlite.query('SELECT 1 FROM servers WHERE name = ? COLLATE NOCASE', [name]);
    if (taken.values?.length) return fail('A server with that name already exists', 409, 'NAME_TAKEN');
    const serverId = crypto.randomUUID();
    const now = new Date().toISOString();
    const adapter = getAdapter(platformCheck.id);
    const platformValue = adapter.id;
    // Windows runs PowerShell per poll, which costs more than a sh script; poll it less often.
    const configured = Number((await rqlite.query("SELECT value FROM app_config WHERE key = 'poller.default_interval_sec'")).values?.[0]?.[0]) || 15;
    const pollInterval = adapter.windows ? Math.max(adapter.defaultPollIntervalSec, configured) : configured;
    await rqlite.execute("INSERT INTO servers (id,name,hostname,ssh_port,ssh_user,ssh_key_id,shell_user,shell_key_id,notes,tags,platform,poll_interval_sec,mac_address,mac_address_alt,host_key_fingerprint,created_by,created_at,updated_at) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)", [serverId, name, hostname, ssh_port||22, ssh_user, ssh_key_id||null, shell_user||null, shell_key_id||null, notes||null, JSON.stringify(tags||[]), platformValue, pollInterval, mac, macAlt, hostKey, JSON.stringify(principalInfo(payload)), now, now]);
    await rqlite.execute("INSERT INTO dashboards (id,name,type,server_id,sort_order,created_at,updated_at) VALUES (?,?,'server',?,(SELECT COALESCE(MAX(sort_order),0)+1 FROM dashboards WHERE type='server'),?,?)", [crypto.randomUUID(), name, serverId, now, now]);
    await logAudit({ userId: payload.userId, serverId, action: AuditActions.SERVER_CREATE, status: 'success' });
    return NextResponse.json({ data: { id: serverId, name, hostname } }, { status: 201 });
  } catch (error) {
    if (/UNIQUE constraint failed/i.test(String((error as Error)?.message))) {
      return fail('A server with that name already exists', 409, 'NAME_TAKEN');
    }
    console.error('Server create error:', error);
    return internalError(error);
  }
}