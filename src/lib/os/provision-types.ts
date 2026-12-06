/** Shared types for the web-side provisioning adapter (provision-linux.ts / provision-windows.ts). */

export interface SetupResult {
  steps?: string[];
  error?: { message: string; code: string };
}

export interface RunResult {
  stdout: string;
  stderr: string;
  exitCode: number;
}

/** A command plus its stdin, as sshExec accepts it. */
export interface KeyCommand {
  command: string;
  stdin: string;
}

/** A shell-account setup command; `catchDropped` marks Windows, whose script restarts sshd as its last line. */
export interface ShellAccountCommand extends KeyCommand {
  catchDropped?: boolean;
}
