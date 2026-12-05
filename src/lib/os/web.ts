/**
 * The web-side PlatformAdapter extension: OS-specific work that needs rqlite/Next and so cannot live in the
 * CommonJS runtime adapter (src/lib/os/adapter.js).
 *
 * `getWebAdapter(platform)` returns the detection half, the Wake-on-LAN half and the provisioning half for a
 * platform. The routes keep their orchestration, retries and messages; this module owns the OS-specific commands
 * and scripts, moved essentially verbatim from their old homes.
 */
import { getAdapter } from './registry';
import { sshPool, type SSHConnectionConfig } from '@/lib/ssh/connection-pool';
import type { DetectedOs } from '@/lib/ssh/detect';
import { execScript } from '@/lib/collect/windows';
import {
  isWolInstalledLinux, isWolInstalledWindows, wolInstallPlanLinux, wolInstallPlanWindows,
  wakeViaLinuxHost, wakeViaWindowsHost, type WolRun, type WolInstallPlan, type HostWakeOutcome,
} from '@/lib/network/host-wol';
import type { SshAuth } from '@/lib/ssh/admin-exec';
import * as linuxProvision from './provision-linux';
import * as windowsProvision from './provision-windows';
import type { SetupResult, RunResult, KeyCommand, ShellAccountCommand } from './provision-types';

export type { SetupResult, RunResult, KeyCommand, ShellAccountCommand } from './provision-types';

/** The sender runners the wake route builds: `run` for POSIX, `runPS` for PowerShell. */
export interface WolContext {
  run: WolRun;
  runPS: WolRun;
}

export interface ProvisionAdapter {
  /** True for the PowerShell family. */
  windows: boolean;
  setupServiceAccount(sshConfig: SshAuth, serviceAccount: string, adminPassword: string, publicKey: string): Promise<SetupResult>;
  /** A harmless command that proves the administrator login works. */
  connectTestCommand: string | KeyCommand;
  /** The same for the leftover-key cleanup route (it has always used a slightly different Linux command). */
  keysConnectTestCommand: string | KeyCommand;
  /** A command run with the new key to prove a fresh login works. */
  keyTestCommand: string | KeyCommand;
  shellAccount: {
    command(args: {
      sshConfig: SshAuth; adminPassword?: string; account: string; privilegedAccount?: string; publicKey: string; replaceKeys: boolean;
    }): ShellAccountCommand;
    /** Windows restarts sshd as the script's last line, so a dropped connection is not a failure. */
    catchDropped: boolean;
    created(run: RunResult): boolean;
    failure(run: RunResult): string;
    diagnostics(run: RunResult, account: string, steps: string[]): void;
    successMessage(account: string): string;
    restrictionStep(run: RunResult, account: string): string;
    verifyCommand: string | KeyCommand;
    parse(stdout: string, account: string): { ok: boolean; problems: string[] };
    attempts: number;
    delayMs: number;
  };
  keys: {
    prune(args: { sshConfig?: SshAuth; adminPassword?: string; account: string; label: string; publicKey: string }): KeyCommand;
    list(args: { sshConfig?: SshAuth; adminPassword?: string; account: string; label: string; publicKey: string }): KeyCommand;
    remove(args: {
      sshConfig?: SshAuth; adminPassword?: string; account?: string; publicKey: string; bodies: string[]; requireKeep?: boolean;
    }): KeyCommand;
    /** True when the command runs through sudo (Linux), so a failure reports `stripSudo(stderr)`. */
    usesSudo: boolean;
  };
}

export interface WebAdapter {
  windows: boolean;
  /** The OS-specific half of `detectServerOs`; the shared function keeps the servers UPDATE and the return type. */
  detect(serverId: string, sshConfig: SSHConnectionConfig): Promise<DetectedOs>;
  wol: {
    isInstalled(run: WolRun): Promise<boolean>;
    installPlan(osType: string | null): WolInstallPlan;
    wake(ctx: WolContext, mac: string, broadcast: string, port: number): Promise<HostWakeOutcome>;
  };
  provision: ProvisionAdapter;
}

async function detectWindows(serverId: string, sshConfig: SSHConnectionConfig): Promise<DetectedOs> {
  const runPS = async (script: string) => {
    const inv = execScript(script);
    return sshPool.executeCommand(serverId, sshConfig, inv.command, { stdin: inv.stdin });
  };
  const script = "[Console]::OutputEncoding=[System.Text.Encoding]::UTF8; $os = Get-CimInstance Win32_OperatingSystem; $cpu = Get-CimInstance Win32_Processor | Select-Object -First 1; [pscustomobject]@{ caption=$os.Caption; version=$os.Version; arch=$os.OSArchitecture; cpu=$cpu.Name; cores=[int]$cpu.NumberOfCores; ramMB=[math]::Round([double]$os.TotalVisibleMemorySize/1024) } | ConvertTo-Json -Compress";
  const r = await runPS(script);
  let d: any = {};
  try { d = JSON.parse(r.stdout.trim()); } catch {}
  return {
    os_type: 'windows',
    os_version: d.version || '',
    os_codename: '',
    kernel_version: d.version || '',
    cpu_model: d.cpu || 'Unknown',
    cpu_cores: d.cores || 1,
    total_ram_mb: d.ramMB || 0,
  };
}

async function detectLinux(serverId: string, sshConfig: SSHConnectionConfig): Promise<DetectedOs> {
  const run = async (cmd: string) => sshPool.executeCommand(serverId, sshConfig, cmd);

  const unraid = await run('cat /etc/unraid-version 2>/dev/null');
  let osType = 'generic', osVer = '', osCn = '';
  if (unraid.exitCode === 0 && unraid.stdout.trim()) {
    osType = 'unraid'; osVer = unraid.stdout.match(/version="?([^"\n]+)"?/)?.[1] || '';
  } else {
    const osr = await run('cat /etc/os-release');
    const p: Record<string, string> = {};
    osr.stdout.split('\n').forEach(l => { const [k, ...v] = l.split('='); if (k && v.length) p[k.trim()] = v.join('=').replace(/"/g, '').trim(); });
    const id = (p['ID'] || '').toLowerCase();
    osType = ['ubuntu', 'pop', 'linuxmint'].includes(id) ? 'ubuntu' : ['debian', 'raspbian'].includes(id) ? 'debian' : id || 'generic';
    osVer = p['VERSION_ID'] || ''; osCn = p['VERSION_CODENAME'] || '';
  }
  const [kern, cpu, mem] = await Promise.all([run('uname -r'), run('lscpu 2>/dev/null||cat /proc/cpuinfo|head -20'), run('cat /proc/meminfo')]);
  let cpuModel = 'Unknown', cores = 1;
  cpu.stdout.split('\n').forEach(l => { if (l.startsWith('Model name:')) cpuModel = l.split(':')[1]?.trim() || cpuModel; if (l.startsWith('CPU(s):')) cores = parseInt(l.split(':')[1]?.trim() || '1', 10); });
  const mm = mem.stdout.match(/MemTotal:\s+(\d+)/);
  const ram = mm ? Math.round(parseInt(mm[1], 10) / 1024) : 0;
  return {
    os_type: osType,
    os_version: osVer,
    os_codename: osCn,
    kernel_version: kern.stdout.trim(),
    cpu_model: cpuModel,
    cpu_cores: cores,
    total_ram_mb: ram,
  };
}

function linuxProvisionAdapter(): ProvisionAdapter {
  return {
    windows: false,
    setupServiceAccount: linuxProvision.setupServiceAccount,
    connectTestCommand: linuxProvision.connectTestCommand,
    keysConnectTestCommand: linuxProvision.keysConnectTestCommand,
    keyTestCommand: linuxProvision.keyTestCommand,
    shellAccount: {
      command: (args) => linuxProvision.shellAccountCommand({
        sshConfig: args.sshConfig, adminPassword: args.adminPassword!, account: args.account,
        privilegedAccount: args.privilegedAccount!, publicKey: args.publicKey, replaceKeys: args.replaceKeys,
      }),
      catchDropped: linuxProvision.shellAccountCatchDropped,
      created: linuxProvision.shellAccountCreated,
      failure: linuxProvision.shellAccountFailure,
      diagnostics: linuxProvision.shellAccountDiagnostics,
      successMessage: linuxProvision.shellAccountSuccessMessage,
      restrictionStep: linuxProvision.sshdRestrictionStep,
      verifyCommand: linuxProvision.shellVerifyCommand,
      parse: linuxProvision.parseShellVerify,
      attempts: linuxProvision.shellVerifyAttempts,
      delayMs: linuxProvision.shellVerifyDelayMs,
    },
    keys: {
      prune: (args) => linuxProvision.pruneKeysCommand({
        sshConfig: args.sshConfig!, adminPassword: args.adminPassword!, account: args.account, label: args.label, publicKey: args.publicKey,
      }),
      list: (args) => linuxProvision.pruneKeysCommand({
        sshConfig: args.sshConfig!, adminPassword: args.adminPassword!, account: args.account, label: args.label, publicKey: args.publicKey,
      }),
      remove: (args) => linuxProvision.removeKeysCommand({
        sshConfig: args.sshConfig!, adminPassword: args.adminPassword!, account: args.account!, publicKey: args.publicKey,
        bodies: args.bodies, requireKeep: args.requireKeep,
      }),
      usesSudo: linuxProvision.keyCommandUsesSudo,
    },
  };
}

function windowsProvisionAdapter(): ProvisionAdapter {
  return {
    windows: true,
    setupServiceAccount: windowsProvision.setupServiceAccount,
    connectTestCommand: windowsProvision.connectTestCommand,
    keysConnectTestCommand: windowsProvision.keysConnectTestCommand,
    keyTestCommand: windowsProvision.keyTestCommand,
    shellAccount: {
      command: (args) => windowsProvision.shellAccountCommand({
        sshConfig: args.sshConfig, account: args.account, publicKey: args.publicKey, replaceKeys: args.replaceKeys,
      }),
      catchDropped: windowsProvision.shellAccountCatchDropped,
      created: windowsProvision.shellAccountCreated,
      failure: windowsProvision.shellAccountFailure,
      diagnostics: windowsProvision.shellAccountDiagnostics,
      successMessage: windowsProvision.shellAccountSuccessMessage,
      restrictionStep: windowsProvision.sshdRestrictionStep,
      verifyCommand: windowsProvision.shellVerifyCommand,
      parse: windowsProvision.parseShellVerify,
      attempts: windowsProvision.shellVerifyAttempts,
      delayMs: windowsProvision.shellVerifyDelayMs,
    },
    keys: {
      prune: (args) => windowsProvision.pruneKeysCommand({ account: args.account, label: args.label, publicKey: args.publicKey }),
      list: (args) => windowsProvision.pruneKeysCommand({ account: args.account, label: args.label, publicKey: args.publicKey }),
      remove: (args) => windowsProvision.removeKeysCommand({ publicKey: args.publicKey, bodies: args.bodies }),
      usesSudo: windowsProvision.keyCommandUsesSudo,
    },
  };
}

/** The web-side adapter for a platform (anything but exactly `'windows'` is Linux, as in getAdapter). */
export function getWebAdapter(platform?: string | null): WebAdapter {
  const windows = getAdapter(platform).windows;
  return {
    windows,
    detect: windows ? detectWindows : detectLinux,
    wol: windows
      ? {
        isInstalled: isWolInstalledWindows,
        installPlan: () => wolInstallPlanWindows(),
        wake: (ctx, mac, broadcast, port) => wakeViaWindowsHost(ctx.runPS, mac, broadcast, port),
      }
      : {
        isInstalled: isWolInstalledLinux,
        installPlan: (osType) => wolInstallPlanLinux(osType),
        wake: (ctx, mac, broadcast, port) => wakeViaLinuxHost(ctx.run, mac, broadcast, port),
      },
    provision: windows ? windowsProvisionAdapter() : linuxProvisionAdapter(),
  };
}
