import { getMasterKey } from '@/lib/secrets';
import { fail, internalError } from '@/lib/api/response';
import { NextRequest, NextResponse } from 'next/server';
import { requireLevel } from '@/lib/auth/middleware';
import { rqlite, rowsToObjects } from '@/lib/db/rqlite-client';
import { decrypt } from '@/lib/crypto/keys';
import { sshPool, SSHConnectionConfig } from '@/lib/ssh/connection-pool';
import { sshFailureMessage } from '@/lib/ssh/errors';
import { logAudit, AuditActions } from '@/lib/audit/logger';

/** Mark the host offline the way the poller does on a failed poll; last_seen is left alone. */
async function markOffline(serverId: string, reason: string) {
  try {
    await rqlite.execute('UPDATE servers SET is_online = 0, last_error = ? WHERE id = ?', [reason.slice(0, 500), serverId]);
  } catch (err) {
    console.error('Could not mark the server offline after a failed SSH test:', err);
  }
}

export async function POST(request: NextRequest, { params }: { params: Promise<{ serverId: string }> }) {
  try {
    const payload = await requireLevel(request, 'admin');
    if (payload instanceof NextResponse) return payload;
    const { serverId } = await params;
    const srv = await rqlite.query('SELECT * FROM servers WHERE id=?', [serverId]);
    if (!srv.values?.length) return NextResponse.json({ error: { message: 'Not found' } }, { status: 404 });
    const s = rowsToObjects(srv)[0] as any;
    if (!s.ssh_key_id) return NextResponse.json({ error: { message: 'No SSH key assigned' } }, { status: 400 });
    const keyR = await rqlite.query('SELECT private_key_enc FROM ssh_keys WHERE id=?', [s.ssh_key_id]);
    if (!keyR.values?.length) return NextResponse.json({ error: { message: 'Key not found' } }, { status: 404 });
    const pk = decrypt(keyR.values[0][0] as string, getMasterKey());
    const cfg: SSHConnectionConfig = { host: s.hostname, port: s.ssh_port||22, username: s.ssh_user, privateKey: pk };
    const t0 = Date.now();
    try {
      await sshPool.executeCommand(serverId, cfg, 'echo ok');
    } catch (error) {
      const reason = sshFailureMessage(error, cfg);
      if (!reason) throw error;
      const ms = Date.now() - t0;
      await logAudit({ userId: payload.userId, serverId, action: AuditActions.SERVER_TEST, status: 'failure', details: reason, durationMs: ms });
      await markOffline(serverId, reason);
      return fail(reason, 502, 'SSH_FAILED');
    }
    const ms = Date.now() - t0;
    await rqlite.execute("UPDATE servers SET is_online=1, last_seen=CURRENT_TIMESTAMP WHERE id=?", [serverId]);
    await logAudit({ userId: payload.userId, serverId, action: AuditActions.SERVER_TEST, status: 'success', durationMs: ms });
    return NextResponse.json({ data: { success: true, latencyMs: ms } });
  } catch (error) {
    console.error('SSH test error:', error);
    return internalError(error);
  }
}
