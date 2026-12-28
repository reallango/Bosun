import { fail, internalError } from '@/lib/api/response';
import { formatMac } from '@/lib/network/wake-on-lan';
import { NextRequest, NextResponse } from 'next/server';
import { requireAuth, requireLevel } from '@/lib/auth/middleware';
import { requirePermission, hasPermission } from '@/lib/permissions/authorize';
import { rqlite, rowsToObjects } from '@/lib/db/rqlite-client';
import { sshPool } from '@/lib/ssh/connection-pool';
import { logAudit, AuditActions } from '@/lib/audit/logger';
import { validatePlatformInput } from '@/lib/os/platforms';
import { parsePrincipal, principalInfo, samePrincipal } from '@/lib/auth/principal';

const DELETE_ONLY_OWN_MESSAGE = 'A server can only be deleted by Full access or by whoever added it with the "Provision and add servers" permission';

export async function GET(request: NextRequest, { params }: { params: Promise<{ serverId: string }> }) {
  try {
    const payload = await requireLevel(request, 'viewer');
    if (payload instanceof NextResponse) return payload;
    const { serverId } = await params;
    const result = await rqlite.query('SELECT * FROM servers WHERE id = ?', [serverId]);
    const servers = rowsToObjects(result);
    if (servers.length === 0) return NextResponse.json({ error: { message: 'Not found' } }, { status: 404 });
    return NextResponse.json({ data: { ...servers[0], created_by: parsePrincipal(servers[0].created_by) } });
  } catch (error) {
    console.error('Server get error:', error);
    return internalError(error);
  }
}

export async function PATCH(request: NextRequest, { params }: { params: Promise<{ serverId: string }> }) {
  try {
    const payload = await requireLevel(request, 'admin');
    if (payload instanceof NextResponse) return payload;
    const { serverId } = await params;
    const body = await request.json();
    const allowed = ['name','hostname','ssh_port','ssh_user','ssh_key_id','notes','tags','platform','os_type','os_version','os_codename','kernel_version',
      'poll_enabled','poll_interval_sec','host_key_fingerprint','shell_user','shell_key_id','mac_address','mac_address_alt'];
    const updates: string[] = []; const values: any[] = [];
    for (const [k,v] of Object.entries(body)) {
      if (!allowed.includes(k)) continue;
      let value: unknown = v;
      if (k === 'name') {
        const taken = await rqlite.query('SELECT 1 FROM servers WHERE name = ? COLLATE NOCASE AND id <> ?', [v, serverId]);
        if (taken.values?.length) return fail('A server with that name already exists', 409, 'NAME_TAKEN');
      }
      if (k === 'tags') value = JSON.stringify(v);
      if (k === 'platform') {
        const checked = validatePlatformInput(v);
        if (!checked.ok) return NextResponse.json({ error: { message: checked.message } }, { status: 400 });
        value = checked.id;
      }
      if (k === 'poll_enabled') value = v ? 1 : 0;
      if (k === 'poll_interval_sec') value = Math.min(3600, Math.max(5, Math.round(Number(v) || 15)));
      // Only clearing is allowed (re-trust a host whose key legitimately changed).
      // The shell account is only ever set by provisioning; here it can only be switched off.
      if (k === 'shell_user' || k === 'shell_key_id') { if (v !== null) continue; value = null; }
      if (k === 'host_key_fingerprint') { if (v !== null) continue; value = null; }
      if (k === 'mac_address' || k === 'mac_address_alt') {
        // null = auto-detect again (the poller refills it); '' = deliberately
        // empty, but only when a MAC was stored (so saving a form before the
        // first poll does not block detection).
        if (v === null) value = null;
        else if (v === '' || v === undefined) {
          const cur = await rqlite.query(`SELECT ${k} FROM servers WHERE id = ?`, [serverId]);
          const stored = cur.values?.[0]?.[0];
          if (stored === null || stored === undefined) continue;
          value = '';
        } else {
          value = formatMac(String(v));
          if (!value) return NextResponse.json({ error: { message: `Invalid ${k === 'mac_address' ? '' : 'alternate '}MAC address` } }, { status: 400 });
        }
      }
      updates.push(`${k} = ?`); values.push(value);
    }
    if (!updates.length) return NextResponse.json({ error: { message: 'Nothing to update' } }, { status: 400 });
    updates.push('updated_at = CURRENT_TIMESTAMP'); values.push(serverId);
    await rqlite.execute(`UPDATE servers SET ${updates.join(', ')} WHERE id = ?`, values);
    await logAudit({ userId: payload.userId, serverId, action: AuditActions.SERVER_UPDATE, status: 'success' });
    const result = await rqlite.query('SELECT * FROM servers WHERE id = ?', [serverId]);
    return NextResponse.json({ data: rowsToObjects(result)[0] });
  } catch (error) {
    if (/UNIQUE constraint failed/i.test(String((error as Error)?.message))) {
      return fail('A server with that name already exists', 409, 'NAME_TAKEN');
    }
    console.error('Server update error:', error);
    return internalError(error);
  }
}

export async function DELETE(request: NextRequest, props: { params: Promise<{ serverId: string }> }) {
  const params = await props.params;
  try {
    const payload = await requireAuth(request);
    if (payload instanceof NextResponse) return payload;
    const { serverId } = params;
    const isAdmin = payload.role === 'admin';
    // Full access may delete any server. Everyone else needs servers.provision to delete a server they added.
    if (!isAdmin) {
      const denied = await requirePermission(payload, 'servers.provision');
      if (denied) return denied;
    }
    const row = (await rqlite.query('SELECT created_by, shell_key_id FROM servers WHERE id = ?', [serverId])).values?.[0];
    if (!row) {
      // A narrow principal gets the same refusal as a mismatched server, so existence is not leaked.
      return isAdmin
        ? NextResponse.json({ error: { message: 'Not found' } }, { status: 404 })
        : fail(DELETE_ONLY_OWN_MESSAGE, 403, 'FORBIDDEN');
    }
    let deletedOwn = false;
    if (!isAdmin) {
      const canSee = await hasPermission(payload, 'servers.view', serverId);
      if (!canSee || !samePrincipal(parsePrincipal(row[0]), principalInfo(payload))) {
        return fail(DELETE_ONLY_OWN_MESSAGE, 403, 'FORBIDDEN');
      }
      deletedOwn = true;
    }
    const shellKey = row[1] as string | null | undefined;
    // Remove everything that hangs off the server in one transaction (does not
    // rely on SQLite foreign-key enforcement being enabled).
    await rqlite.executeBatch([
      "DELETE FROM widgets WHERE server_id=? OR dashboard_id IN (SELECT id FROM dashboards WHERE type='server' AND server_id=?)",
      "DELETE FROM dashboards WHERE type='server' AND server_id=?",
      'DELETE FROM host_snapshots WHERE server_id=?',
      'DELETE FROM metric_samples WHERE server_id=?',
      'DELETE FROM metric_rollups WHERE server_id=?',
      'DELETE FROM alert_rules WHERE server_id=?',
      'DELETE FROM notifications WHERE server_id=?',
      'DELETE FROM screen_dataset_cache WHERE server_id=?',
      "DELETE FROM permission_grants WHERE scope_type='server' AND scope_id=?",
      'DELETE FROM server_group_members WHERE server_id=?',
      'DELETE FROM servers WHERE id=?',
    ].map(sql => ({ sql, params: sql.split('?').length === 3 ? [serverId, serverId] : [serverId] }))
      .concat(shellKey ? [{ sql: 'DELETE FROM ssh_keys WHERE id=? AND NOT EXISTS (SELECT 1 FROM servers WHERE ssh_key_id=ssh_keys.id OR shell_key_id=ssh_keys.id)', params: [shellKey] }] : []), { transaction: true });
    try { await sshPool.drainServer(serverId); } catch {}
    await logAudit({
      userId: payload.userId, serverId, action: AuditActions.SERVER_DELETE, status: 'success',
      ...(deletedOwn ? { details: JSON.stringify({ deleted_own: true }) } : {}),
    });
    return NextResponse.json({ data: { success: true } });
  } catch (error) {
    console.error('Server delete error:', error);
    return internalError(error);
  }
}