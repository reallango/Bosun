/**
 * The web-side PlatformAdapter extension: OS-specific work that needs rqlite/Next and so cannot live in the
 * CommonJS runtime adapter (src/lib/os/adapter.js).
 *
 * `getWebAdapter(platform)` returns the detection half, the Wake-on-LAN half and the provisioning half for a
 * platform. The routes keep their orchestration, retries and messages; this module owns the OS-specific commands
 * and scripts, moved essentially verbatim from their old homes.
 */
import { getAdapter } from './registry';
import { readOsFile } from './loader';
import { parseDetectOutput } from './detect-output';
import type { PlatformAdapter } from './adapter';
import { sshPool, type SSHConnectionConfig } from '@/lib/ssh/connection-pool';
import type { DetectedOs } from '@/lib/ssh/detect';
import {
  isWolInstalled, selectWolInstallPlan, wakeViaHost,
  type WolRun, type WolInstallPlan, type HostWakeOutcome,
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

/** The detected fields plus the platform the adapter corrected, if any (null leaves the stored value). */
export interface DetectedOsResult {
  os: DetectedOs;
  platform: string | null;
}

/** The result of trying to install the Wake-on-LAN utility from the package's plan. */
export interface WolInstallResult {
  supported: boolean;
  command: string | null;
  note?: string;
  /** The install command's failure detail, when it failed. */
  error?: string;
  /** Whether the utility is present after the install attempt. */
  installed: boolean;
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
  /** The package's detection script, parsed; the shared function keeps the servers UPDATE and the return type. */
  detect(serverId: string, sshConfig: SSHConnectionConfig): Promise<DetectedOsResult>;
  wol: {
    /** The package's "is the utility installed" command. */
    checkCommand: string;
    isInstalled(run: WolRun): Promise<boolean>;
    installPlan(osType: string | null): WolInstallPlan;
    install(ctx: WolContext, osType: string | null): Promise<WolInstallResult>;
    wake(ctx: WolContext, mac: string, broadcast: string, port: number): Promise<HostWakeOutcome>;
  };
  provision: ProvisionAdapter;
}

/**
 * Run the package's detection script through its own transport and parse the canonical lines.
 * Core supplies no detection commands: the script path and output shape come from the package.
 */
function detectWith(adapter: PlatformAdapter) {
  return async (serverId: string, sshConfig: SSHConnectionConfig): Promise<DetectedOsResult> => {
    const script = readOsFile(adapter.id, adapter.manifest.detect.script);
    const inv = adapter.execInvocation(script);
    const r = await sshPool.executeCommand(serverId, sshConfig, inv.command, { stdin: inv.stdin });
    const fallbackOsType = adapter.family === 'powershell' ? adapter.id : 'generic';
    const os = parseDetectOutput(adapter.cleanOutput(r.stdout), { os_type: fallbackOsType });
    return { os, platform: adapter.family === 'powershell' ? adapter.id : null };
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
  const adapter = getAdapter(platform);
  const windows = adapter.windows;
  const wol = adapter.manifest.wol;
  return {
    windows,
    detect: detectWith(adapter),
    wol: {
      checkCommand: wol.check,
      isInstalled: (run) => isWolInstalled(run, wol.check),
      installPlan: (osType) => selectWolInstallPlan(wol, osType),
      async install(ctx, osType) {
        const plan = selectWolInstallPlan(wol, osType);
        if (!plan.supported || !plan.command) {
          return { supported: false, command: plan.command, note: plan.note, installed: false };
        }
        const run = windows ? ctx.runPS : ctx.run;
        let command = plan.command;
        if (wol.install) {
          const asRoot = (await run(wol.install.rootCheck)).stdout.trim() === '0';
          if (!asRoot) command = `${wol.install.sudoPrefix || ''}${command}`;
        }
        // The package command's own exit code decides the result; `command` stays the plain one for people and audits.
        const r = await run(adapter.reportExitCode(command));
        if (r.exitCode !== 0) {
          const detail = (r.stderr || r.stdout).trim() || `exit code ${r.exitCode}`;
          return { supported: true, command: plan.command, error: detail, installed: false };
        }
        const installed = await isWolInstalled(run, wol.check);
        return { supported: true, command: plan.command, installed };
      },
      wake: (ctx, mac, broadcast, port) => {
        const run = windows ? ctx.runPS : ctx.run;
        // Only the send's exit code decides the result; the check is judged by its output and stays plain.
        return wakeViaHost(run, mac, broadcast, port, wol.check, (command) => run(adapter.reportExitCode(command)));
      },
    },
    provision: windows ? windowsProvisionAdapter() : linuxProvisionAdapter(),
  };
}
