import { rqlite } from '../db/rqlite-client';
import { SSHConnectionConfig } from './connection-pool';
import { getWebAdapter } from '../os/web';

export interface DetectedOs {
  os_type: string;
  os_version: string;
  os_codename: string;
  kernel_version: string;
  cpu_model: string;
  cpu_cores: number;
  total_ram_mb: number;
}

/**
 * Platform-aware OS/CPU/RAM detection.
 *
 * Extracted from the manual "Detect OS" route so the health checker can also
 * call it (once, when a server's os_type is still NULL) and newly added servers
 * self-populate instead of showing "Unknown OS" until someone clicks Detect.
 * Performs the servers UPDATE itself and returns the detected fields; callers
 * that need it add their own audit logging.
 */
export async function detectServerOs(
  serverId: string,
  server: { platform?: string | null },
  sshConfig: SSHConnectionConfig
): Promise<DetectedOs> {
  const adapter = getWebAdapter(server.platform);
  const result = await adapter.detect(serverId, sshConfig);

  if (adapter.windows) {
    await rqlite.execute("UPDATE servers SET platform='windows',os_type=?,os_version=?,os_codename=?,kernel_version=?,cpu_model=?,cpu_cores=?,total_ram_mb=?,is_online=1,last_seen=CURRENT_TIMESTAMP,updated_at=CURRENT_TIMESTAMP WHERE id=?",
      [result.os_type, result.os_version, result.os_codename, result.kernel_version, result.cpu_model, result.cpu_cores, result.total_ram_mb, serverId]);
  } else {
    await rqlite.execute("UPDATE servers SET os_type=?,os_version=?,os_codename=?,kernel_version=?,cpu_model=?,cpu_cores=?,total_ram_mb=?,is_online=1,last_seen=CURRENT_TIMESTAMP,updated_at=CURRENT_TIMESTAMP WHERE id=?",
      [result.os_type, result.os_version, result.os_codename, result.kernel_version, result.cpu_model, result.cpu_cores, result.total_ram_mb, serverId]);
  }
  return result;
}
