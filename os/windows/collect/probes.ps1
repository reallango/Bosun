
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
