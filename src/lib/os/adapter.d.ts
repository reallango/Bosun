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

export interface OsPower {
  shutdown: string;
  restart: string;
  /** Printed when the SSH user needs a password for sudo (POSIX hosts). */
  noSudoMarker?: string;
}

export interface OsWolMatch {
  /** Substrings matched against the detected os_type, lowercased. */
  osTypes?: string[];
  /** The fallback plan when no osTypes entry matches. Exactly one plan has this. */
  default?: true;
}

export interface OsWolPlan {
  match: OsWolMatch;
  label?: string;
  /** The install command, or null when the plan cannot install automatically. */
  command: string | null;
  canInstall: boolean;
  note?: string;
}

export interface OsWol {
  /** Command that prints INSTALLED or MISSING. */
  check: string;
  installPlans: OsWolPlan[];
  /** How to run an install command as root (POSIX hosts); absent when installs are unsupported. */
  install?: { rootCheck: string; sudoPrefix?: string };
}

export interface OsDetect {
  /** Package-relative script path. */
  script: string;
  format?: 'key-value';
}

export interface OsManifest {
  schema: 1;
  id: string;
  name: string;
  version: string;
  requires: { api: number };
  /** The package this one inherits its sections and files from (one level only, OS API level 4). */
  extends?: string;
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
  power: OsPower;
  wol: OsWol;
  detect: OsDetect;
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
  /** Where the effective package came from: the image copy or the database. */
  source?: 'image' | 'db';
  /** True for the built-ins: they cannot be removed. */
  protected?: boolean;
  /** True when a database version is in force (false for the image fallback). */
  installed?: boolean;
  /** Why the image copy is in force instead of an installed version, when it is. */
  fallbackReason?: string | null;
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
  /**
   * The command with a report of the last statement's exit code appended.
   *
   * PowerShell exits 1 whenever the last statement failed, no matter what the program returned, and 0 when the last
   * statement succeeded even after a program failed: without the report a caller cannot tell `cmd /c exit 7` from 1 or
   * a failing program from success. The PowerShell family appends `if (-not $?) { ... exit $LASTEXITCODE ... exit 1 }`;
   * the POSIX family returns the command unchanged. Known and accepted: when a program failed earlier and a cmdlet
   * fails last, the program's code is reported (still a failure).
   */
  reportExitCode(command: string): string;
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
