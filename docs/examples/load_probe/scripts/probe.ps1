# Load Probe (Windows): prints one JSON object. The warning level arrives as $env:BOSUN_PARAM_warn.
# Windows has no load average, so the CPU load percentage is scaled to a load-per-core style number (100% busy = 1.0 per core).
$cores = [int](Get-CimInstance Win32_ComputerSystem).NumberOfLogicalProcessors
$pct = [double](Get-CimInstance Win32_Processor | Measure-Object -Property LoadPercentage -Average).Average
if ($cores -lt 1 -or -not ($pct -ge 0)) { [Console]::Error.WriteLine('could not read the CPU counters (does this account have permission to query WMI?)'); exit 1 }
$perCore = [math]::Round($pct / 100, 3)
$load = [math]::Round($perCore * $cores, 2)
$warn = [double]::Parse($env:BOSUN_PARAM_warn, [Globalization.CultureInfo]::InvariantCulture)
[ordered]@{ host = $env:COMPUTERNAME; cores = $cores; load1 = $load; load5 = $load; perCore = $perCore; overloaded = ($perCore -gt $warn) } | ConvertTo-Json -Compress
