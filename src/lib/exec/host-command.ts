import { getAdapter } from '@/lib/os/registry';
import type { PlatformId } from '@/lib/os/platforms';

/**
 * The command a REST exec route sends to the host.
 *
 * On a Windows host the command is a PowerShell script, whose own exit code is what the caller sees: the adapter
 * appends the report that keeps a failing program's code (see PlatformAdapter.reportExitCode). A POSIX host gets the
 * command byte for byte. Both exec routes share this so the two never drift apart.
 */
export function hostExecCommand(platform: PlatformId, command: string): string {
  return getAdapter(platform).reportExitCode(command);
}
