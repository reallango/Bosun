import { SSHConnectionPool, SSHConnectionConfig, CommandResult } from './connection-pool';
import { getAdapter } from '../os/registry';
import { execScript } from '../collect/windows';

/**
 * Platform branching helpers.
 *
 * Bosun talks to every host over SSH. Linux hosts run their command verbatim;
 * Windows hosts run the same logical operation as a PowerShell script through
 * the OpenSSH server. This module is the single place that decides which of the
 * two a given server needs.
 *
 * The PowerShell transport itself lives in the shared `collect/windows`
 * module (the poller, which cannot import TypeScript, needs it too), so there
 * is exactly one place that builds it.
 */

export interface PlatformServer {
  id: string;
  platform?: string | null;
}

export function isWindows(server: { platform?: string | null } | null | undefined): boolean {
  return getAdapter(server?.platform).windows;
}

export { execScript };

/**
 * Run a command on a server, translating it to PowerShell when the server is
 * Windows. This is the single branch point used by the widget/detect routes.
 */
export async function runOnServer(
  pool: SSHConnectionPool,
  server: PlatformServer,
  sshConfig: SSHConnectionConfig,
  command: string
): Promise<CommandResult> {
  const inv = getAdapter(server.platform).execInvocation(command);
  return pool.executeCommand(server.id, sshConfig, inv.command, { stdin: inv.stdin });
}
