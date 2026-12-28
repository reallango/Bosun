'use strict';

/**
 * Batched Windows collection over OpenSSH + PowerShell.
 *
 * One exec per poll; the script travels on the channel's stdin (see execScript).
 * Every probe prints compact JSON under the same `@@BOSUN <name>` markers as the
 * Linux script, and the sections are normalised to the Linux shapes so the
 * widgets do not care about the platform. CPU and network use raw perf
 * counters and are turned into rates by diffing against the previous poll, so
 * nothing sleeps on the host. The process runs at BelowNormal priority.
 */

const linux = require('./linux');
const { normalizeFsType } = require('./fs-type');
const macs = require('./macs');
const { metricsSection, withSlowMetrics } = require('./metrics-section');
const { splitSections } = linux;

const PROBES = ['stat', 'mem', 'temp', 'netdev', 'diskstats', 'gpu', 'df', 'ip', 'services', 'system'];

const SCRIPT = String.raw`
$ErrorActionPreference = 'SilentlyContinue'
$ProgressPreference = 'SilentlyContinue'
try { (Get-Process -Id $PID).PriorityClass = 'BelowNormal' } catch {}
function M($n) { Write-Output ("@@BOSUN " + $n) }
function J($o) { Write-Output ($o | ConvertTo-Json -Compress -Depth 4) }
foreach ($p in $Probes) {
  switch ($p) {
    'stat' { M 'stat'
      $c = @(Get-CimInstance Win32_PerfRawData_PerfOS_Processor)
      $t = $c | Where-Object { $_.Name -eq '_Total' } | Select-Object -First 1
      $os = Get-CimInstance Win32_OperatingSystem
      J @{ busy100ns = [double]$t.PercentProcessorTime; ts100ns = [double]$t.Timestamp_Sys100NS; threads = [Environment]::ProcessorCount;
           uptimeSeconds = [int]((Get-Date) - $os.LastBootUpTime).TotalSeconds;
           cores = @($c | Where-Object { $_.Name -ne '_Total' } | ForEach-Object { @{ id = $_.Name; busy100ns = [double]$_.PercentProcessorTime; ts100ns = [double]$_.Timestamp_Sys100NS } }) } }
    'mem' { M 'mem'
      $os = Get-CimInstance Win32_OperatingSystem
      J @{ totalKB = [double]$os.TotalVisibleMemorySize; freeKB = [double]$os.FreePhysicalMemory;
           pageTotalKB = [double]$os.SizeStoredInPagingFiles; pageFreeKB = [double]$os.FreeSpaceInPagingFiles } }
    'temp' { M 'temp'
      # The thermal-zone classes return Access denied to the non-admin shell account; the poller runs as the service account.
      $helper = 'absent'
      $package = $null
      $packageSensor = $null
      $hp = 'C:\ProgramData\Bosun\sensors\sensors.json'
      if (Test-Path -LiteralPath $hp) {
        try {
          $h = Get-Content -LiteralPath $hp -Raw -Encoding UTF8 -ErrorAction Stop | ConvertFrom-Json
          $age = [DateTimeOffset]::UtcNow.ToUnixTimeSeconds() - [double]$h.ts
          if ($h.version -eq 1 -and $age -ge 0 -and $age -le 60) {
            $helper = 'running'
            if ($null -ne $h.cpu -and $null -ne $h.cpu.package) {
              $package = [double]$h.cpu.package
              $packageSensor = [string]$h.cpu.packageSensor
            }
          } else { $helper = 'stale' }
        } catch { $helper = 'stale' }
      }
      $zones = @()
      foreach ($z in @(Get-CimInstance Win32_PerfFormattedData_Counters_ThermalZoneInformation -ErrorAction SilentlyContinue)) {
        $dk = $z.HighPrecisionTemperature
        if ($null -eq $dk -and $null -ne $z.Temperature) { $dk = [double]$z.Temperature * 10 }
        if ($null -ne $dk) { $zones += @{ name = [string]$z.Name; dk = [double]$dk } }
      }
      if ($zones.Count -eq 0) {
        try {
          foreach ($z in @(Get-CimInstance -Namespace root/wmi -ClassName MSAcpi_ThermalZoneTemperature -ErrorAction SilentlyContinue)) {
            if ($null -ne $z.CurrentTemperature) { $zones += @{ name = [string]$z.InstanceName; dk = [double]$z.CurrentTemperature } }
          }
        } catch {}
      }
      J @{ helper = $helper; package = $package; packageSensor = $packageSensor; zones = @($zones) } }
    'netdev' { M 'netdev'
      J @(Get-CimInstance Win32_PerfRawData_Tcpip_NetworkInterface | ForEach-Object { @{ name = $_.Name; rx = [double]$_.BytesReceivedPersec; tx = [double]$_.BytesSentPersec } }) }
    'gpu' { M 'gpu'
      $smi = Get-Command nvidia-smi.exe -ErrorAction SilentlyContinue
      if ($smi) { & $smi.Source --query-gpu=index,name,memory.total,memory.used,utilization.gpu,temperature.gpu,power.draw,power.limit,fan.speed --format=csv,noheader,nounits | Select-Object -First 16 }
      else { Write-Output 'NONE' } }
    'diskstats' { M 'diskstats'
      J @(Get-CimInstance Win32_PerfRawData_PerfDisk_PhysicalDisk | ForEach-Object { @{ name = $_.Name; read = [double]$_.DiskReadBytesPersec; write = [double]$_.DiskWriteBytesPersec } }) }
    'df' { M 'df'
      J @(Get-CimInstance Win32_LogicalDisk -Filter 'DriveType=3' | ForEach-Object { @{ id = $_.DeviceID; fs = $_.FileSystem; size = [double]$_.Size; free = [double]$_.FreeSpace; label = $_.VolumeName } }) }
    'ip' { M 'ip'
      Write-Output ("SSHCONN " + $env:SSH_CONNECTION)
      $route = Get-NetRoute -DestinationPrefix '0.0.0.0/0' -ErrorAction SilentlyContinue | Sort-Object RouteMetric | Select-Object -First 1
      Write-Output ("DEFAULT " + $(if ($route) { [int]$route.InterfaceIndex } else { -1 }))
      $cfgs = @{}; Get-CimInstance Win32_NetworkAdapterConfiguration | ForEach-Object { $cfgs[[int]$_.Index] = $_ }
      J @(Get-CimInstance Win32_NetworkAdapter -Filter 'PhysicalAdapter=True' | Where-Object { $_.MACAddress } | ForEach-Object {
        $c = $cfgs[[int]$_.Index]
        @{ name = $_.NetConnectionID; desc = $_.Name; mac = $_.MACAddress; idx = [int]$_.Index; up = ($_.NetConnectionStatus -eq 2); ips = @(if ($c -and $c.IPAddress) { $c.IPAddress }) } }) }
    'services' { M 'services'
      J @(Get-Service | Select-Object -First 400 | ForEach-Object { @{ name = $_.Name; status = [string]$_.Status; display = $_.DisplayName; start = [string]$_.StartType } }) }
    'system' { M 'system'
      $os = Get-CimInstance Win32_OperatingSystem; $cpu = @(Get-CimInstance Win32_Processor)
      J @{ caption = $os.Caption; version = $os.Version; build = $os.BuildNumber; arch = $os.OSArchitecture; host = $env:COMPUTERNAME;
           model = $cpu[0].Name; cores = ($cpu | Measure-Object NumberOfCores -Sum).Sum; threads = ($cpu | Measure-Object NumberOfLogicalProcessors -Sum).Sum } }
  }
}
M 'end'
`;

// Windows OpenSSH runs an exec request through cmd.exe by default, and cmd.exe refuses command
// lines over 8191 characters ("The command line is too long."): the command never runs, there is
// no output, and the caller sees a silent failure. So a script is never put on the command line:
// it travels on the exec channel's stdin and the command line is the same short one every time.
//
// It is also never compressed or encoded: `-EncodedCommand` of a gzipped script, decompressed and
// run with `iex`, is the exact shape of a malware stager, and endpoint protection may kill the
// process (Defender reported Behavior:Win32/PShellCobStager.A and PowerShell died with no output).
// `-Command -` would read stdin line by line, so a function or a here-string spanning several
// lines would fail to parse: the whole text is read first and run as one script block.
//
// The script is read only through PowerShell's own pipeline reader, `$input`. Windows PowerShell 5.1 hangs in a
// direct read of its stdin ([Console]::In, OpenStandardInput) whenever the data arrives after the read started
// (even 1 KB sent a moment late never returns; ssh2 writes stdin only after the exec reply), and the host also
// reads a redirected stdin itself, so a second reader (even a child process such as findstr) loses part of the
// script to it. `$input` is that host reader: live on Windows Server 2025 and Windows 11 it returned the whole
// script whether it arrived at once, 2 s late or in 512-byte pieces.
//
// What actually fails is the stdin EOF, not the data. Measured on Windows Server 2025 (Win32-OpenSSH, ssh2, 4
// commands at once on one connection): a 7 KB script written in one go hung in 9 of 48 runs, 20 KB in 9 of 48,
// 3 KB in 0 of 48; 7 KB in 1 KB pieces 10 ms apart hung 0 of 48, but live 8 KB scripts still hung 3 of 60 and
// 1 KB pieces 3 of 192. In 27 of 27 instrumented hangs every line of the script had been read: the data always
// arrives, and the end of input is what is lost when it is sent before the remote process has read the data with
// more than about 4 KB pending. `@($input)` then waits for EOF for ever. Pacing the writes only made it rarer.
//
// So the client never sends EOF with the data. The launcher reads lines until the `#bosun-end-of-script` marker,
// prints `#bosun-script-received`, and the client sends EOF only after that line arrived: by then the launcher has
// read everything. EOF is still sent, because Windows PowerShell waits for its stdin reader when it exits. A script
// that stops before the marker (the channel dropped) fails with exit 97 instead of running half a script.
//
// `$input` has already decoded the bytes with the console input code page (437/850) before the command runs, so
// setting [Console]::InputEncoding is too late ("café" arrived as "caf├⌐"). The text is turned back into the
// original bytes with that same code page and decoded as UTF-8: the OEM code pages map every byte, so this is
// lossless (checked live with · é ✓ — ü ß € 日本). `$input` also drops the line breaks, put back with LF.
//
// The block is dot-sourced (`.`, not `&`): it then runs in the top-level scope, as the script did with
// -EncodedCommand, so `$script:` variables that a package script's functions write (e.g. widgets/vm detect.ps1)
// are the same ones the script reads. The command contains `$input`; cmd.exe (Windows OpenSSH's default shell)
// leaves `$` alone. A host whose DefaultShell is PowerShell gets only the inner part (see SHELL_PROBE below).
// The launcher travels inside a cmd.exe double-quoted `-Command` argument, so it holds no double quotes and no
// `%` characters.
const SCRIPT_END_MARKER = '#bosun-end-of-script';
const SCRIPT_ACK = '#bosun-script-received';
/** What the launcher says when the end marker never arrived: the client sends the end of input at once on it. */
const SCRIPT_INCOMPLETE_MESSAGE = 'bosun: the script did not arrive completely';
const PS_STDIN_INNER = 'try { [Console]::OutputEncoding=[Text.Encoding]::UTF8 } catch {}; '
  // `::new()` rather than New-Object: the launcher must not need a module autoload before its ack.
  + '$bosunIn=[Collections.ArrayList]::new(); $bosunEnd=$false; '
  + `foreach ($bosunLine in $input) { if ($bosunLine -ceq '${SCRIPT_END_MARKER}') { $bosunEnd=$true; break }; `
  + '[void]$bosunIn.Add($bosunLine) }; '
  + `if (-not $bosunEnd) { [Console]::Error.WriteLine('${SCRIPT_INCOMPLETE_MESSAGE}'); exit 97 }; `
  + `[Console]::Out.WriteLine('${SCRIPT_ACK}'); `
  + '. ([ScriptBlock]::Create([Text.Encoding]::UTF8.GetString('
  + '[Console]::InputEncoding.GetBytes(($bosunIn.ToArray() -join [char]10)))))';
const PS_STDIN_COMMAND = `@powershell.exe -NoLogo -NoProfile -NonInteractive -Command "${PS_STDIN_INNER}"`;

/**
 * OpenSSH on Windows runs a command through its DefaultShell: cmd.exe unless the host's registry
 * (HKLM\SOFTWARE\OpenSSH DefaultShell) names PowerShell, which many setups do. PowerShell as the outer shell
 * expands `$input` inside the quoted -Command argument before the launcher ever runs, and no single command line
 * reads the script correctly under both shells (tried live on Windows Server 2025: Get-Variable, -join, --% and
 * cmd /c each fail on one side). PowerShell as the outer shell is however already a PowerShell reading stdin, so it
 * is given just the inner part. The shell is asked once per connection (see collect/ssh exec):
 * cmd.exe expands %COMSPEC% to its own path; PowerShell prints the text unchanged.
 *
 * A connection lives long and the host's DefaultShell can change under it, so a wrong form must fail before
 * anything runs, recognisably, whatever the host's language:
 * - The full launcher starts with `@` (cmd.exe: do not echo the line). For PowerShell `@powershell.exe` is a
 *   parse error, so nothing runs; without it, PowerShell expanded `$input` itself, swallowing the script and
 *   running parts of it in the wrong place (exit 0). The error repeats the source line, `@powershell.exe`.
 * - The inner part starts with `try`, which cmd.exe cannot run; its error names the command, `try`.
 * Either way stdout is empty and the exit code is not 0 (see isWrongShellResult).
 */
const SHELL_PROBE = 'echo %COMSPEC%';

/** @returns {'cmd' | 'powershell' | null} null when the answer says neither (the caller keeps the cmd.exe form). */
function parseShellProbe(stdout) {
  const out = String(stdout || '').trim();
  if (/^%COMSPEC%$/im.test(out)) return 'powershell';
  if (/[\\/]cmd\.exe$/im.test(out) || /^[A-Za-z]:\\/m.test(out)) return 'cmd';
  return null;
}

/**
 * Did the launcher fail because the host's DefaultShell is not the one it was written for? Only the two failures
 * above count, so a retry never runs a script twice.
 * @param {'cmd' | 'powershell' | null} shell the shell the command was written for (null: the cmd.exe form)
 * @param {{ stdout?: string, stderr?: string, exitCode?: number, timedOut?: boolean, aborted?: boolean }} r
 */
function isWrongShellResult(shell, r) {
  if (!r || r.exitCode === 0 || r.timedOut || r.aborted || String(r.stdout || '').trim() !== '') return false;
  return isWrongShellStderr(shell, r.stderr);
}

/**
 * The stderr of a wrong-shell failure, on its own: the same two patterns as isWrongShellResult, for a caller that has
 * stderr but no result yet (collect/ssh ends the input at once on one, instead of waiting for the launcher to exit).
 * @param {'cmd' | 'powershell' | null} shell
 * @param {unknown} stderr
 */
function isWrongShellStderr(shell, stderr) {
  const err = String(stderr || '');
  return shell === 'powershell'
    ? /\btry\b/.test(err) && !/ParserError/.test(err)
    : err.includes('@powershell.exe') && /ParserError/.test(err);
}

/** The launcher as the host's DefaultShell must receive it; any other command is returned unchanged. */
function commandForShell(command, shell) {
  return command === PS_STDIN_COMMAND && shell === 'powershell' ? PS_STDIN_INNER : command;
}

/**
 * PowerShell writes its stdout in the console code page (437 or 850 on a Windows host), while Bosun decodes the bytes as
 * UTF-8: a row detail built with " · " or a VM name with an accent came out as "Hyper-V ? 1 vCPU". Every script
 * switches the console output encoding to UTF-8 first, without a BOM so the text is unchanged. A host whose stdout has
 * no console handle refuses the switch (the setter throws) and keeps the old behaviour instead of failing the script.
 * `$OutputEncoding` is the encoding PowerShell uses when it pipes text to a native program; it is set to the same one.
 */
const UTF8_OUTPUT = [
  'try { [Console]::OutputEncoding = [System.Text.UTF8Encoding]::new($false) } catch {}',
  '$OutputEncoding = [System.Text.UTF8Encoding]::new($false)',
  '',
].join('\n');

/**
 * The command and the stdin that run `script` on a Windows host. The script's own `exit N` is the
 * process exit code; stdout and stderr come back as they did before, CLIXML included. Every script starts with
 * UTF8_OUTPUT so non-ASCII text survives the console code page, and ends with the end marker the launcher reads
 * before it answers with SCRIPT_ACK (see PS_STDIN_INNER: the client sends EOF only after that answer).
 * @param {string} script PowerShell text (UTF-8)
 * @returns {{ command: string, stdin: string }}
 */
function execScript(script) {
  return { command: PS_STDIN_COMMAND, stdin: `${UTF8_OUTPUT}${String(script)}\n${SCRIPT_END_MARKER}\n` };
}

/** The command (and stdin) for the given probes (names are validated). */
function buildCommand(probes) {
  const list = probes.filter(p => PROBES.includes(p)).map(p => `'${p}'`).join(',');
  return execScript(`$Probes = @(${list})\n${SCRIPT}`);
}

const jsonOf = t => {
  try { return JSON.parse(t); } catch { return null; }
};

const arr = v => (Array.isArray(v) ? v : v ? [v] : []);
const round1 = v => Math.round(v * 10) / 10;
const num = (v, d = 0) => { const n = Number(v); return Number.isFinite(n) ? n : d; };
const coreId = v => /^\d+$/.test(String(v)) ? Number(v) : v;

/**
 * Pick the CPU temperature from ACPI thermal zones. `dk` is tenths of a kelvin; readings near 0 °C (a PCH zone
 * that is not populated) and at/above 125 °C are dropped. A zone named like a CPU wins, else the hottest one.
 */
function parseWinTemp(rows) {
  const list = arr(rows).map(r => {
    const dk = Number(r && r.dk);
    return { name: String((r && r.name) || ''), celsius: Number.isFinite(dk) ? dk / 10 - 273.15 : NaN };
  }).filter(r => Number.isFinite(r.celsius) && r.celsius > 1 && r.celsius < 125);
  if (!list.length) return { celsius: null, source: null };
  const pref = list.find(r => /CPU|PROC|TCPU|CPUZ/i.test(r.name));
  const pick = pref || list.reduce((a, b) => (b.celsius > a.celsius ? b : a));
  return { celsius: pick.celsius, source: pick.name || null };
}

/** Convert raw Windows probe output into the Linux-style raw sections. */
function buildSnapshot(raw, prev, now = Date.now()) {
  /** @type {Record<string, any>} */
  const sections = {};
  /** @type {Record<string, number>} */
  const metrics = {};
  /** @type {Record<string, any>} */
  const state = { ...(prev || {}) };

  if (raw.stat !== undefined || raw.mem !== undefined) {
    const sys = (prev && prev.system) || {};
    const st = jsonOf(raw.stat || '') || {};
    const cpu = { model: sys.cpuModel || 'Unknown', coreCount: sys.cpuCores || 1, cores: [], threads: st.threads || sys.cpuThreads || 1,
      usagePercent: null, loadAvg1: 0, loadAvg5: 0, loadAvg15: 0, temperature: null };
    // The temp probe is a fast-tier probe, but a forced partial poll may leave it out: keep the last reading then.
    const rawTemp = raw.temp !== undefined ? jsonOf(raw.temp) : null;
    let helper = null;
    let temp = null;
    if (raw.temp !== undefined) {
      if (Array.isArray(rawTemp)) {
        // Snapshots from before the sensor helper printed a bare list of thermal zones.
        helper = 'absent';
        temp = parseWinTemp(rawTemp);
      } else if (rawTemp && typeof rawTemp === 'object') {
        helper = ['absent', 'running', 'stale'].includes(rawTemp.helper) ? rawTemp.helper : 'stale';
        const pkg = Number(rawTemp.package);
        if (helper === 'running' && Number.isFinite(pkg) && pkg > 1 && pkg < 125) {
          temp = { celsius: pkg, source: rawTemp.packageSensor ? `LibreHardwareMonitor: ${rawTemp.packageSensor}` : 'LibreHardwareMonitor' };
        }
        if (!temp) temp = parseWinTemp(arr(rawTemp.zones));
      } else {
        helper = String(raw.temp || '').trim() ? 'stale' : 'absent';
        temp = parseWinTemp([]);
      }
    } else {
      helper = (prev && prev.temperatureHelper) || null;
      temp = (prev && prev.temperature) || null;
    }
    if (temp) {
      cpu.temperature = temp.celsius === null ? null : round1(temp.celsius);
      cpu.temperatureSource = temp.source;
      cpu.temperatureStatus = temp.celsius === null ? 'no_sensor' : 'ok';
      if (temp.celsius !== null) metrics['cpu.temp'] = round1(temp.celsius);
      state.temperature = temp;
    }
    if (helper) {
      cpu.temperatureHelper = helper;
      state.temperatureHelper = helper;
    }
    if (st.ts100ns) {
      if (prev && prev.stat && st.ts100ns > prev.stat.ts) {
        // PercentProcessorTime (raw) counts idle time in 100ns units.
        const idle = (st.busy100ns - prev.stat.busy) / (st.ts100ns - prev.stat.ts);
        cpu.usagePercent = round1(Math.max(0, Math.min(100, (1 - idle) * 100)));
        metrics['cpu.usage'] = cpu.usagePercent;
      }
      // Per-core usage from the same counters. Snapshot only: no per-core history is recorded.
      const before = new Map(((prev && prev.stat && prev.stat.cores) || []).map(c => [c.id, c]));
      cpu.cores = arr(st.cores).map(c => {
        const id = coreId(c.id);
        const p = before.get(id);
        if (!p || c.ts100ns <= p.ts100ns) return { id, usagePercent: null };
        const idle = (c.busy100ns - p.busy100ns) / (c.ts100ns - p.ts100ns);
        return { id, usagePercent: round1(Math.max(0, Math.min(100, (1 - idle) * 100))) };
      });
      state.stat = { busy: st.busy100ns, ts: st.ts100ns, cores: arr(st.cores).map(c => ({ id: coreId(c.id), busy100ns: c.busy100ns, ts100ns: c.ts100ns })) };
      state.uptimeSeconds = st.uptimeSeconds;
    }
    const m = jsonOf(raw.mem || '');
    let memory = null;
    if (m && m.totalKB) {
      const totalMB = Math.round(m.totalKB / 1024);
      const availableMB = Math.round(m.freeKB / 1024);
      const usedMB = totalMB - availableMB;
      const swapTotalMB = Math.round((m.pageTotalKB || 0) / 1024);
      memory = { totalMB, usedMB, freeMB: availableMB, availableMB, usagePercent: totalMB ? round1((usedMB / totalMB) * 100) : 0,
        swapTotalMB, swapUsagePercent: swapTotalMB > 0 ? round1(((swapTotalMB - Math.round((m.pageFreeKB || 0) / 1024)) / swapTotalMB) * 100) : 0, swapUsedMB: swapTotalMB - Math.round((m.pageFreeKB || 0) / 1024), cachedMB: 0 };
      metrics['mem.used_pct'] = memory.usagePercent;
      metrics['mem.used_mb'] = memory.usedMB;
      state.memory = memory;
    }
    sections.cpu_memory = { cpu, memory: memory || (prev && prev.memory) || null, uptimeSeconds: state.uptimeSeconds ?? null };
  }

  if (raw.netdev !== undefined) {
    const t = now / 1000;
    const ifs = {};
    for (const i of arr(jsonOf(raw.netdev))) ifs[i.name] = { rx: i.rx, tx: i.tx };
    const rates = {};
    let rx = 0;
    let tx = 0;
    if (prev && prev.net && t > prev.net.t) {
      const dt = t - prev.net.t;
      for (const [name, c] of Object.entries(ifs)) {
        const p = prev.net.ifs[name];
        if (!p || c.rx < p.rx || c.tx < p.tx) continue;
        rates[name] = { rxBps: Math.round((c.rx - p.rx) / dt), txBps: Math.round((c.tx - p.tx) / dt) };
        if (!/loopback|isatap|teredo|vEthernet|virtual/i.test(name)) { rx += rates[name].rxBps; tx += rates[name].txBps; }
      }
      metrics['net.rx_bps'] = rx;
      metrics['net.tx_bps'] = tx;
    }
    state.net = { t, ifs };
    state.netRates = rates;
    sections.net_rates = { rates, rxBps: rx, txBps: tx };
  }

  if (raw.ip !== undefined) {
    // SSHCONN and DEFAULT lines, then a JSON list of physical adapters (connected or not).
    const lines = String(raw.ip).split('\n');
    const sshConn = (lines.find(l => l.startsWith('SSHCONN')) || '').replace(/^SSHCONN ?/, '');
    const defLine = lines.find(l => l.startsWith('DEFAULT'));
    const defaultIdx = defLine ? Number(defLine.replace(/^DEFAULT ?/, '')) : -1;
    const listed = arr(jsonOf(lines.filter(l => !/^(SSHCONN|DEFAULT)/.test(l)).join('\n').trim()))
      .filter(a => !/bluetooth|vpn|tap-|miniport|loopback/i.test(`${a.name || ''} ${a.desc || ''}`));
    // Virtual adapters (a Hyper-V switch port on a host) are noise next to a real NIC, but on a virtual machine the
    // "Microsoft Hyper-V Network Adapter" is the only NIC there is: dropping it left "Interfaces 0" and "No network
    // data yet" beside live receive and transmit rates. They stay hidden only while some other adapter is shown.
    const real = listed.filter(a => !/virtual|hyper-v/i.test(`${a.name || ''} ${a.desc || ''}`));
    const adapters = real.length ? real : listed;
    sections.network = adapters.map(a => ({
      name: a.name || a.desc, description: a.desc || '', state: a.up ? 'UP' : 'DOWN', mtu: null, macAddress: (a.mac || '').toLowerCase(),
      ipv4: arr(a.ips).filter(ip => ip.includes('.')), ipv6: arr(a.ips).filter(ip => ip.includes(':')),
      physical: true, wireless: /wi-?fi|wireless|wlan|802\.11/i.test(`${a.name || ''} ${a.desc || ''}`),
      default: Number.isFinite(defaultIdx) && defaultIdx >= 0 && a.idx === defaultIdx,
      rxBps: null, txBps: null,
    }));
    const main = sections.network.find(n => n.default)
      || sections.network.find(n => n.state === 'UP' && n.ipv4.length)
      || sections.network.find(n => n.ipv4.length);
    if (main) sections.network_headline = { name: main.name, ipv4: main.ipv4[0] ?? null, state: main.state, macAddress: main.macAddress };
    sections.nics = macs.pickMacs(sections.network.map(n => ({
      name: n.name, mac: n.macAddress, physical: true, wireless: n.wireless, up: n.state === 'UP', ipv4: n.ipv4,
    })), macs.serverIpFromSshConnection(sshConn));
  }

  if (raw.diskstats !== undefined) {
    const list = arr(jsonOf(raw.diskstats));
    const devices = {};
    for (const d of list) {
      if (!d || !d.name || d.name === '_Total') continue;
      devices[d.name] = { readBytes: num(d.read), writeBytes: num(d.write) };
    }
    const t = now / 1000;
    const rates = {};
    if (prev && prev.diskio && t > prev.diskio.t) {
      const dt = t - prev.diskio.t;
      for (const [name, c] of Object.entries(devices)) {
        const p = prev.diskio.devices[name];
        if (!p || c.readBytes < p.readBytes || c.writeBytes < p.writeBytes) continue; // new device or counter reset
        rates[name] = {
          readBps: Math.round((c.readBytes - p.readBytes) / dt),
          writeBps: Math.round((c.writeBytes - p.writeBytes) / dt),
        };
      }
      let readBps = 0;
      let writeBps = 0;
      for (const r of Object.values(rates)) { readBps += r.readBps; writeBps += r.writeBps; }
      metrics['disk.read_bps'] = readBps;
      metrics['disk.write_bps'] = writeBps;
    }
    state.diskio = { t, devices };
    state.diskRates = rates;
    sections.disk_io = {
      readBps: metrics['disk.read_bps'] ?? 0, writeBps: metrics['disk.write_bps'] ?? 0,
      devices: Object.entries(rates).map(([name, r]) => ({ name, ...r })),
    };
  }

  if (raw.df !== undefined) {
    const rates = state.diskRates || {};
    sections.disks = arr(jsonOf(raw.df)).filter(d => d.size > 0).map(d => {
      const sizeMB = Math.round(d.size / 1048576);
      const availableMB = Math.round(d.free / 1048576);
      const disk = { filesystem: d.label || d.id, fsType: normalizeFsType(d.fs), sizeMB, usedMB: sizeMB - availableMB, availableMB,
        usagePercent: sizeMB ? Math.round(((sizeMB - availableMB) / sizeMB) * 100) : 0, mountPoint: d.id };
      // A physical disk's name carries the drive letter ("0 C:"), which is enough to map it to the volume.
      const name = Object.keys(rates).find(n => d.id && n.includes(d.id));
      return name ? { ...disk, readBps: rates[name].readBps, writeBps: rates[name].writeBps } : disk;
    });
    const c = sections.disks.find(d => /^C:/i.test(d.mountPoint));
    if (c) metrics['disk.root_used_pct'] = c.usagePercent;
    if (sections.disks.length) metrics['disk.max_used_pct'] = Math.max(...sections.disks.map(d => d.usagePercent));
  }

  if (raw.services !== undefined) {
    sections.services = arr(jsonOf(raw.services)).map(s => ({
      name: s.name, description: s.display,
      status: /running/i.test(s.status) ? 'running' : 'stopped',
      enabled: !/disabled/i.test(s.start),
    }));
  }

  if (raw.system !== undefined) {
    const s = jsonOf(raw.system) || {};
    const sys = {
      name: 'Windows', id: 'windows', version: s.version || '', codename: s.build ? `build ${s.build}` : '',
      prettyName: s.caption || 'Windows', kernel: s.version || '', architecture: s.arch || '', hostname: s.host || '',
      cpuModel: (s.model || 'Unknown').trim(), cpuThreads: s.threads || 1, cpuCores: s.cores || s.threads || 1,
    };
    sections.system = sys;
    state.system = sys;
  }

  // GPU output is identical to Linux; reuse that parser.
  const shared = {};
  for (const k of ['gpu']) if (raw[k] !== undefined) shared[k] = raw[k];
  if (Object.keys(shared).length) {
    const r = linux.buildSnapshot(shared, null, now);
    Object.assign(sections, r.sections);
    Object.assign(metrics, r.metrics);
  }

  sections.metrics = metricsSection(withSlowMetrics(metrics, state), state.uptimeSeconds);
  return { sections, metrics, state };
}

/**
 * PowerShell reports its error and progress streams as CLIXML on stderr ("#< CLIXML <Objs ...>")
 * when stderr is not a console. Turn that into the plain text it represents, dropping progress records.
 */
function cleanPowerShellOutput(text) {
  // PowerShell writes the "#< CLIXML" header as soon as it starts its error stream, so it can come with no objects
  // after it (a command stopped at its deadline): it is never part of the output.
  const s = String(text || '').replace(/^#< CLIXML\r?\n?/, '');
  if (!s.includes('<Objs')) return s;
  const lines = [];
  for (const m of s.matchAll(/<S S="(?:Error|Output|Warning)">([\s\S]*?)<\/S>/g)) {
    lines.push(m[1].replace(/_x000D__x000A_/g, '\n').replace(/_x000D_/g, '').replace(/_x000A_/g, '\n')
      .replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&apos;/g, "'").replace(/&amp;/g, '&'));
  }
  const rest = s.replace(/#< CLIXML\s*/g, '').replace(/<Objs[\s\S]*?<\/Objs>/g, '').trim();
  return [rest, lines.join('').trim()].filter(Boolean).join('\n');
}

module.exports = { PROBES, SCRIPT, UTF8_OUTPUT, PS_STDIN_COMMAND, PS_STDIN_INNER, SCRIPT_END_MARKER, SCRIPT_ACK, SCRIPT_INCOMPLETE_MESSAGE, SHELL_PROBE, parseShellProbe, commandForShell, isWrongShellResult, isWrongShellStderr, buildCommand, execScript, cleanPowerShellOutput, splitSections, buildSnapshot, _parsers: { parseWinTemp } };
