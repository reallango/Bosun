import { getMasterKey } from '@/lib/secrets';
import { fail, failFrom, internalError } from '@/lib/api/response';
import { NextRequest, NextResponse } from 'next/server';
import { requireLevel } from '@/lib/auth/middleware';
import { rqlite, rowsToObjects } from '@/lib/db/rqlite-client';
import { decrypt } from '@/lib/crypto/keys';
import { SSHConnectionConfig } from '@/lib/ssh/connection-pool';
import { detectServerOs } from '@/lib/ssh/detect';
import { sshFailureMessage } from '@/lib/ssh/errors';
import { logAudit, AuditActions } from '@/lib/audit/logger';

export async function POST(request: NextRequest, { params }: { params: Promise<{ serverId: string }> }) {
  try {
    const payload = await requireLevel(request, 'admin');
    if (payload instanceof NextResponse) return payload;
    const { serverId } = await params;
    const srv = await rqlite.query('SELECT * FROM servers WHERE id=?', [serverId]);
    if (!srv.values?.length) return NextResponse.json({ error: { message: 'Not found' } }, { status: 404 });
    const s = rowsToObjects(srv)[0] as any;
    if (!s.ssh_key_id) return NextResponse.json({ error: { message: 'No SSH key' } }, { status: 400 });
    const keyR = await rqlite.query('SELECT private_key_enc FROM ssh_keys WHERE id=?', [s.ssh_key_id]);
    if (!keyR.values?.length) return NextResponse.json({ error: { message: 'Key not found' } }, { status: 404 });
    const pk = decrypt(keyR.values[0][0] as string, getMasterKey());
    const cfg: SSHConnectionConfig = { host: s.hostname, port: s.ssh_port || 22, username: s.ssh_user, privateKey: pk };

    let data;
    try {
      data = await detectServerOs(serverId, s, cfg);
    } catch (error) {
      if ((error as { code?: unknown })?.code === 'UNKNOWN_PLATFORM') return failFrom(error);
      const reason = sshFailureMessage(error, cfg);
      if (!reason) throw error;
      await logAudit({ userId: payload.userId, serverId, action: AuditActions.SERVER_DETECT, status: 'failure', details: reason });
      return fail(reason, 502, 'SSH_FAILED');
    }
    await logAudit({ userId: payload.userId, serverId, action: AuditActions.SERVER_DETECT, status: 'success', details: `${data.os_type} ${data.os_version}` });
    return NextResponse.json({ data });
  } catch (error) {
    console.error('OS detect error:', error);
    return internalError(error);
  }
}
