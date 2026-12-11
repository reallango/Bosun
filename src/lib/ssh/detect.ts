import { rqlite } from '../db/rqlite-client';
import { SSHConnectionConfig } from './connection-pool';
import { getWebAdapter } from '../os/web';
import { findAdapter } from '../os/registry';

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
  let { os, platform } = await getWebAdapter(server.platform).detect(serverId, sshConfig);

  // The stored platform picks the package whose script runs, and a new server starts on the default (linux). When the
  // answer names another installed OS package (FreeBSD says `freebsd`, Unraid says `unraid`), switch to it and detect
  // again with that package's own script, so the CPU and memory come from the right probes and the poller collects
  // with the right ones. An os_type that is not a package id (ubuntu, debian, alpine) is a Linux flavour and leaves
  // the platform alone.
  if (platform === null) {
    const target = findAdapter(os.os_type);
    const current = server.platform || 'linux';
    if (target && target.id !== current) {
      const again = await getWebAdapter(target.id).detect(serverId, sshConfig);
      if (again.os.os_type === target.id) { os = again.os; platform = target.id; }
    }
  }

  // A null platform leaves the stored value alone; the adapter supplies an id only when detection corrects it.
  await rqlite.execute("UPDATE servers SET platform=COALESCE(?, platform),os_type=?,os_version=?,os_codename=?,kernel_version=?,cpu_model=?,cpu_cores=?,total_ram_mb=?,is_online=1,last_seen=CURRENT_TIMESTAMP,updated_at=CURRENT_TIMESTAMP WHERE id=?",
    [platform, os.os_type, os.os_version, os.os_codename, os.kernel_version, os.cpu_model, os.cpu_cores, os.total_ram_mb, serverId]);
  return os;
}
