# Load Probe (Windows): prints one JSON object. The warning level arrives as $env:BOSUN_PARAM_warn.
# Windows has no load average, so the CPU load percentage is scaled to a load-per-core style number (100% busy = 1.0 per core).
$cores = [int]$env:NUMBER_OF_PROCESSORS
# WMI/CIM and performance counters are refused to a standard (non-admin) remote logon, which is what an `as: shell` script runs as.
# Try them anyway (they work on a host whose shell account has been given the rights); otherwise fail with a clear message.
$pct = $null
try { $pct = [double](Get-CimInstance Win32_Processor -ErrorAction Stop | Measure-Object -Property LoadPercentage -Average).Average } catch { }
if ($null -eq $pct) { try { $pct = [double](Get-Counter '\Processor(_Total)\% Processor Time' -ErrorAction Stop).CounterSamples[0].CookedValue } catch { } }
if ($cores -lt 1 -or $null -eq $pct) { [Console]::Error.WriteLine('could not read the CPU load: this account may not query WMI or performance counters (a standard Windows account cannot)'); exit 1 }
$perCore = [math]::Round($pct / 100, 3)
$load = [math]::Round($perCore * $cores, 2)
$warn = [double]::Parse($env:BOSUN_PARAM_warn, [Globalization.CultureInfo]::InvariantCulture)
[ordered]@{ host = $env:COMPUTERNAME; cores = $cores; load1 = $load; load5 = $load; perCore = $perCore; overloaded = ($perCore -gt $warn) } | ConvertTo-Json -Compress
