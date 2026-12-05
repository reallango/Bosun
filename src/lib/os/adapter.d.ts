/** Types for the runtime PlatformAdapter (src/lib/os/adapter.js). */

export interface OsTier {
  name: string;
  probes: string[];
  periodMs: number;
}

export interface OsTerminal {
  mode: 'login-shell' | 'exec';
  command?: string;
  banner: string;
  clearLoginBanner: boolean;
}

export interface OsManifest {
  schema: 1;
  id: string;
  name: string;
  version: string;
  requires: { api: number };
  family: 'posix' | 'powershell';
  label: string;
  icon: string;
  /** The administrator login a person starts from (root / Administrator). */
  adminUser: string;
  /** What that login needs to be, for a form hint. */
  adminHint: string;
  /** Where an administrator key belongs on this OS, or '' when there is nothing extra to say. */
  adminKeyNote: string;
  /** One line about how provisioning reaches this OS. */
  provisionNote: string;
  /** One line about the transport family, for the platform picker. */
  transportNote: string;
  collector: { tiers: OsTier[]; probes: string; normalizer: string };
  terminal: OsTerminal;
  shellVerifyTimeoutMs: number;
}

export interface ExecInvocation {
  command: string;
  stdin?: string;
}

export interface ShellVerify {
  timeoutMs: number;
  invocation(): ExecInvocation;
  parse(stdout: string, account: string): { ok: boolean; problems: string[] };
}

export interface LegacyCollector {
  buildInvocation(probes: string[]): ExecInvocation;
  splitSections(stdout: string): Record<string, string>;
  buildSnapshot(raw: Record<string, unknown>, prev: unknown, now?: number): unknown;
}

export interface Collector {
  tiers: OsTier[];
  /** The named normalizer this package uses (canonical, linux-proc or windows-cim). */
  normalizer: string;
  /** The package-relative probe file (read through readOsFile). */
  probes: string;
  /** The package path: the command and stdin that run the given probes. */
  buildInvocation(probes: string[]): ExecInvocation;
  splitSections(stdout: string): Record<string, string>;
  buildSnapshot(raw: Record<string, unknown>, prev: unknown, now?: number): unknown;
  /** The legacy path, present only for the bundled first-party packages. */
  legacy: LegacyCollector | null;
}

export interface PlatformAdapter {
  id: string;
  family: 'posix' | 'powershell';
  manifest: OsManifest;
  /** True for the PowerShell family. */
  windows: boolean;
  /** True for the POSIX family. */
  linux: boolean;
  /** Whether command terminals over the API are supported (today: POSIX only). */
  apiTerminalSupported: boolean;
  /** The action field that holds the host command. */
  commandField: 'command' | 'windowsCommand';
  defaultPollIntervalSec: number;
  pollIntervalSec(configured: number): number;
  terminal: OsTerminal & { command: string | null };
  execInvocation(command: string, opts?: { stdin?: string }): ExecInvocation;
  cleanOutput(text: string): string;
  quote(value: string): string;
  collector: Collector;
  shellVerify: ShellVerify;
  powerCommand(action: 'shutdown' | 'restart'): string;
  /** Wrap a command so the host stops it at its own deadline. */
  remoteTimeout(command: string, timeoutMs: number): string;
}

export const NO_SUDO_MARKER: string;
export function buildAdapter(manifest: OsManifest): PlatformAdapter;
export function adaptersById(): Map<string, PlatformAdapter>;
export function clearAdapterCache(): void;
