'use strict';

/**
 * The runtime PlatformAdapter: every OS-specific behaviour the web process, the poller and ws-server reach
 * through one object. Phase 0 keeps calling the legacy code underneath (collect/linux.js, collect/windows.js,
 * ssh/*-shell-account.js, widgets/runtime/script-run.js), so behaviour does not change. Later phases replace
 * the delegations with package files.
 *
 * Plain CommonJS (the poller and ws-server cannot import TypeScript). The typed shape is in adapter.d.ts.
 */

const linux = require('../collect/linux');
const windows = require('../collect/windows');
const { SHELL_VERIFY_COMMAND, parseShellVerification } = require('../ssh/shell-account');
const { WINDOWS_SHELL_VERIFY_COMMAND, parseWindowsShellVerification } = require('../ssh/windows-shell-account');
const { quoteSh, quotePs } = require('../widgets/runtime/script-run');
const { loadOsPackages, readOsFile, setAdapterCacheClearer, getInstalledGeneration } = require('./loader');
const { getNormalizer } = require('./normalizers');
const { setPlatformParents } = require('../widgets/runtime/platform-chain');

/** Probe names that may reach a collector shell; the same rule for every package. */
const SAFE_PROBE_RE = /^[A-Za-z0-9_.-]+$/;

function collectorProbeList(probes, known) {
  return probes.filter(p => typeof p === 'string' && (known ? known.has(p) : SAFE_PROBE_RE.test(p)));
}

function posixCollectorCommand(probes, known) {
  const list = collectorProbeList(probes, known).join(' ');
  return 'if command -v ionice >/dev/null 2>&1; then exec nice -n 19 ionice -c 3 sh -s ' + list +
    '; else exec nice -n 19 sh -s ' + list + '; fi';
}

function powershellCollectorScript(probes, known, script) {
  const list = collectorProbeList(probes, known).map(p => `'${p}'`).join(',');
  return `$Probes = @(${list})\n${script}`;
}

/** Marker printed when the SSH user cannot run `sudo` without a password. */
const NO_SUDO_MARKER = 'BOSUN_NOSUDO';

const identity = (s) => String(s || '');

/** Single-quote a value for a POSIX shell. */
function shq(s) {
  return `'${String(s).replace(/'/g, `'\\''`)}'`;
}

/**
 * The command plus a report of the last statement's exit code, for a PowerShell host.
 *
 * PowerShell exits 1 whenever the last statement failed, whatever the program returned, and exits 0 when the last
 * statement succeeded even if a program failed before it: `cmd /c exit 7` reached the caller as 1 through a child
 * `powershell.exe`, and as 0 (success) through the stdin launcher. The appended line exits with $LASTEXITCODE when a
 * program ran, else 1. Get-Variable is used because reading $LASTEXITCODE directly throws under Set-StrictMode when
 * no program ran. Two empty lines are needed: the command may end in a comment or a line-continuation backtick.
 * It is appended, not wrapped in `& { }` or a script block (that loses $?), and nothing is reset before the command,
 * which may start with `param` or `using`. Known and accepted: when a program failed earlier and a cmdlet fails last,
 * the program's code is reported (still a failure).
 * @param {string} command
 * @returns {string}
 */
function reportExitCodePs(command) {
  return `${command}\n\nif (-not $?) { if (Get-Variable LASTEXITCODE -ValueOnly -ErrorAction SilentlyContinue) { exit $LASTEXITCODE }; exit 1 }`;
}

/**
 * The command that gives a command its own deadline on the host (moved verbatim from exec/run-command.ts).
 * @param {string} command
 * @param {number} timeoutMs
 * @returns {string}
 */
function remoteTimeoutPs(command, timeoutMs) {
  const seconds = Math.max(1, Math.ceil(timeoutMs / 1000));
  const encoded = Buffer.from(reportExitCodePs(command), 'utf16le').toString('base64');
  return [
    `$bt = [IO.Path]::GetTempFileName(); $bo = "$bt.out"; $be = "$bt.err"`,
    `$bto = $false`,
    `$bp = Start-Process -FilePath powershell.exe -ArgumentList '-NoProfile','-NonInteractive','-EncodedCommand','${encoded}' -NoNewWindow -PassThru -RedirectStandardOutput $bo -RedirectStandardError $be`,
    `$null = $bp.Handle`,
    `if ($bp.WaitForExit(${seconds * 1000})) { $bx = $bp.ExitCode } else { & taskkill.exe /PID $bp.Id /T /F 2>&1 | Out-Null; if (-not $bp.WaitForExit(1000)) { try { $bp.Kill() } catch {}; $null = $bp.WaitForExit(3000) }; $bx = 124; $bto = $true }`,
    `$benc = [Console]::OutputEncoding`,
    `function Read-BosunFile($p) { try { $fs = [IO.File]::Open($p, 'Open', 'Read', 'ReadWrite, Delete'); try { (New-Object IO.StreamReader($fs, $benc)).ReadToEnd() } finally { $fs.Dispose() } } catch { $null } }`,
    `$bout = Read-BosunFile $bo; if ($bout) { [Console]::Out.Write($bout) }`,
    `$berr = Read-BosunFile $be; if ($berr) { [Console]::Error.Write($berr) }`,
    `if ($bto) { [Console]::Error.WriteLine('Stopped after ${seconds} s (timeout)') }`,
    `Remove-Item -LiteralPath $bt, $bo, $be -Force -ErrorAction SilentlyContinue`,
    `exit $bx`,
  ].join('\n');
}

/** @param {string} command @param {number} timeoutMs @returns {string} */
function remoteTimeoutSh(command, timeoutMs) {
  const seconds = Math.max(1, Math.ceil(timeoutMs / 1000));
  const shell = 'if command -v bash >/dev/null 2>&1; then S=bash; else S=sh; fi';
  return `${shell}; if command -v timeout >/dev/null 2>&1; then timeout -k 5 ${seconds} "$S" -c ${shq(command)}; else "$S" -c ${shq(command)}; fi`;
}

/**
 * Build the runtime adapter for one OS package.
 * @param {{ id: string, family: string, collector: { tiers: object[], probes: string, normalizer: string }, terminal: object, shellVerifyTimeoutMs: number }} manifest
 * @returns {object} a PlatformAdapter (see adapter.d.ts)
 */
function buildAdapter(manifest) {
  const powershell = manifest.family === 'powershell';
  const normalizer = getNormalizer(manifest.collector.normalizer);
  const firstParty = normalizer.name === 'linux-proc' || normalizer.name === 'windows-cim';
  // The probe file is read through readOsFile (never an fs path), so phase 2's database packages work unchanged.
  const knownProbes = firstParty ? new Set(powershell ? windows.PROBES : linux.PROBES) : null;
  let probeText = null;
  const probeScript = () => {
    if (probeText === null) probeText = readOsFile(manifest.id, manifest.collector.probes);
    return probeText;
  };
  return {
    id: manifest.id,
    family: manifest.family,
    manifest,
    windows: powershell,
    linux: !powershell,
    /** Command terminals over the API are supported by the POSIX family only (today's behaviour). */
    apiTerminalSupported: !powershell,
    /** Which action field holds the host command (`command` / `windowsCommand`). */
    commandField: powershell ? 'windowsCommand' : 'command',
    defaultPollIntervalSec: powershell ? 30 : 15,
    pollIntervalSec: (configured) => (powershell ? Math.max(30, Number(configured) || 0) : Number(configured) || 0),
    terminal: {
      ...manifest.terminal,
      command: manifest.terminal.command ?? null,
    },
    execInvocation(command, opts) {
      return powershell ? windows.execScript(command) : { command, stdin: opts?.stdin };
    },
    cleanOutput: powershell ? windows.cleanPowerShellOutput : identity,
    quote: powershell ? quotePs : quoteSh,
    /** PowerShell exits 1 for any failed last statement; POSIX shells already report the command's own code. */
    reportExitCode: powershell ? reportExitCodePs : identity,
    collector: {
      tiers: manifest.collector.tiers,
      normalizer: normalizer.name,
      probes: manifest.collector.probes,
      /** The package path: the probe file from the package plus its named normalizer. */
      buildInvocation(probes) {
        const script = probeScript();
        return powershell
          ? windows.execScript(powershellCollectorScript(probes, knownProbes, script))
          : { command: posixCollectorCommand(probes, knownProbes), stdin: script };
      },
      splitSections: normalizer.splitSections,
      buildSnapshot: normalizer.buildSnapshot,
      /** The legacy path (until phase 7 removes it): only a first-party normalizer has one. */
      legacy: firstParty ? {
        buildInvocation(probes) {
          return powershell ? windows.buildCommand(probes) : { command: linux.buildCommand(probes), stdin: linux.SCRIPT };
        },
        splitSections: powershell ? windows.splitSections : linux.splitSections,
        buildSnapshot: powershell ? windows.buildSnapshot : linux.buildSnapshot,
      } : null,
    },
    shellVerify: {
      timeoutMs: manifest.shellVerifyTimeoutMs,
      invocation() {
        return powershell
          ? windows.execScript(WINDOWS_SHELL_VERIFY_COMMAND)
          : { command: SHELL_VERIFY_COMMAND, stdin: undefined };
      },
      parse: powershell ? parseWindowsShellVerification : parseShellVerification,
    },
    powerCommand(action) {
      const command = manifest.power && manifest.power[action];
      if (typeof command !== 'string') throw new Error(`OS package "${manifest.id}" has no power.${action} command`);
      return command;
    },
    remoteTimeout: powershell ? remoteTimeoutPs : remoteTimeoutSh,
  };
}

/** Adapters built from the effective OS packages, by id. */
let adapters = null;
/** The installed-set generation the cache was built for. The loader's state is shared by every copy of the module in
 *  the process, but this cache is per copy, so each copy compares the generation instead of waiting to be told. */
let adaptersGeneration = -1;
setAdapterCacheClearer(() => { adapters = null; });

function adaptersById() {
  const generation = getInstalledGeneration();
  if (adapters && adaptersGeneration === generation) return adapters;
  adaptersGeneration = generation;
  adapters = new Map();
  const parents = new Map();
  for (const pkg of loadOsPackages()) {
    const adapter = buildAdapter(pkg.manifest);
    adapter.source = pkg.source;
    adapter.protected = !!pkg.protected;
    adapter.installed = !!pkg.installed;
    adapter.fallbackReason = pkg.fallbackReason ?? null;
    adapters.set(pkg.id, adapter);
    if (typeof pkg.manifest.extends === 'string') parents.set(pkg.id, pkg.manifest.extends);
  }
  setPlatformParents(parents);
  return adapters;
}

module.exports = {
  NO_SUDO_MARKER,
  buildAdapter,
  adaptersById,
  clearAdapterCache: () => { adapters = null; },
};
