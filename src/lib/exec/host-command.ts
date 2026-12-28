import { getAdapter } from '@/lib/os/registry';
import type { PlatformId } from '@/lib/os/platforms';

/**
 * The command a host caller sends: a REST exec route, a widget inline command, or the restart/shut-down command.
 *
 * On a Windows host the command is a PowerShell script, whose own exit code is what the caller sees: the adapter
 * appends the report that keeps a failing program's code (see PlatformAdapter.reportExitCode). A POSIX host gets the
 * command byte for byte. Package `.ps1` scripts do not go through this (see runAction): they set their own result.
 */
export function hostExecCommand(platform: PlatformId, command: string): string {
  return getAdapter(platform).reportExitCode(command);
}
