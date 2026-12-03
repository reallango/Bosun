# CPU sensor helper (Windows): installs or removes LibreHardwareMonitorLib and the PawnIO driver, writes
# C:\ProgramData\Bosun\sensors\sensors.ps1 and registers the "Bosun Sensor Helper" scheduled task.
# mode=install downloads the pinned files it needs (PawnIO only when necessary), verifies their SHA-256,
# installs PawnIO only when it is not already present, unpacks the DLLs, writes sensors.ps1, restricts writes
# to SYSTEM/Administrators and starts the task. A marker records whether Bosun installed PawnIO or found it
# already there; mode=remove only uninstalls PawnIO when Bosun installed it. Steps print [step] lines; the last
# line is DONE <text> on success or ERROR: <text> on failure. ASCII only: PowerShell 5.1 reads a BOM-less .ps1
# as ANSI.
$ErrorActionPreference = 'Stop'
$ProgressPreference = 'SilentlyContinue'
[Net.ServicePointManager]::SecurityProtocol = [Net.SecurityProtocolType]::Tls12

# Pinned inputs: update these together when a new release is chosen.
$LhmVersion = '0.9.6'
$LhmUrl = 'https://github.com/LibreHardwareMonitor/LibreHardwareMonitor/releases/download/v' + $LhmVersion + '/LibreHardwareMonitor.zip'
$LhmSha256 = '086d9f1b5a99e643edc2cfaaac16051685b551e4c5ac0b32a57c58c0e529c001'
$PawnIoVersion = '2.2.0'
$PawnIoUrl = 'https://github.com/namazso/PawnIO.Setup/releases/download/' + $PawnIoVersion + '/PawnIO_setup.exe'
$PawnIoSha256 = '1f519a22e47187f70a1379a48ca604981c4fcf694f4e65b734aaa74a9fba3032'
$Root = 'C:\ProgramData\Bosun\sensors'
$TaskName = 'Bosun Sensor Helper'
$PreexistingMarker = Join-Path $Root 'pawnio-preexisting'
$InstalledMarker = Join-Path $Root 'pawnio-installed-by-bosun'

# sensors.ps1 runs as SYSTEM. It opens a CPU-only Computer once, then writes sensors.json every 10 seconds.
$SensorHelperBody = @'
$ErrorActionPreference = 'Stop'
$root = 'C:\ProgramData\Bosun\sensors'
Set-Location -LiteralPath $root
Add-Type -Path (Join-Path $root 'LibreHardwareMonitorLib.dll')
$computer = New-Object LibreHardwareMonitor.Hardware.Computer
$computer.IsCpuEnabled = $true
$computer.Open()
try { [System.Diagnostics.Process]::GetCurrentProcess().PriorityClass = [System.Diagnostics.ProcessPriorityClass]::BelowNormal } catch {}
$out = Join-Path $root 'sensors.json'
$tmp = Join-Path $root 'sensors.json.tmp'
while ($true) {
  try {
    $name = $null
    $map = @{}
    foreach ($h in $computer.Hardware) {
      $h.Update()
      if ($h.HardwareType -eq [LibreHardwareMonitor.Hardware.HardwareType]::Cpu) {
        $name = [string]$h.Name
        foreach ($s in @($h.Sensors)) {
          if ($s.SensorType -eq [LibreHardwareMonitor.Hardware.SensorType]::Temperature -and $null -ne $s.Value) {
            $map[[string]$s.Name] = [math]::Round([double]$s.Value, 1)
          }
        }
      }
    }
    $package = $null
    $packageSensor = $null
    # Intel: "CPU Package". AMD Zen (LibreHardwareMonitor Amd17Cpu): "Core (Tctl/Tdie)" when there is no offset, else
    # "Core (Tdie)" (true die temperature) and "Core (Tctl)" (control value, offset upwards); then the CCD sensors.
    foreach ($n in @('CPU Package', 'Core (Tctl/Tdie)', 'Core (Tdie)', 'Core (Tctl)', 'CCDs Max (Tdie)', 'CCD1 (Tdie)')) {
      if ($map.ContainsKey($n)) { $package = $map[$n]; $packageSensor = $n; break }
    }
    # Per-core list: Intel reports "CPU Core #N"; AMD Zen has no per-core temperatures, only one per chiplet ("CCDN (Tdie)").
    $cores = @()
    foreach ($k in @($map.Keys | Sort-Object)) {
      if ($k -match 'Core\s*#\s*\d+' -or $k -match '^CCD\d+ \(Tdie\)$') { $cores += [pscustomobject]@{ name = $k; c = $map[$k] } }
    }
    if ($null -eq $package -and $cores.Count -gt 0) {
      $package = ($cores | Measure-Object -Property c -Maximum).Maximum
      $packageSensor = 'max core'
    }
    $obj = @{ ts = [DateTimeOffset]::UtcNow.ToUnixTimeSeconds(); version = 1; cpu = @{ name = $name; package = $package; packageSensor = $packageSensor; cores = @($cores) } }
    $json = $obj | ConvertTo-Json -Compress -Depth 5
    [IO.File]::WriteAllText($tmp, $json, (New-Object System.Text.UTF8Encoding($false)))
    $moved = $false
    for ($n = 0; $n -lt 5 -and -not $moved; $n++) {
      try { Move-Item -LiteralPath $tmp -Destination $out -Force; $moved = $true } catch { Start-Sleep -Milliseconds 200 }
    }
  } catch {}
  Start-Sleep -Seconds 10
}
'@

function Step($m) { Write-Output ('[step] ' + $m) }

function Get-Checked($url, $sha, $dest) {
  Step ('downloading ' + $url)
  Invoke-WebRequest -UseBasicParsing $url -OutFile $dest
  Step 'verifying the SHA-256'
  if ((Get-FileHash -LiteralPath $dest -Algorithm SHA256).Hash.ToLower() -ne $sha) {
    Remove-Item -LiteralPath $dest -Force
    throw ('The download failed its SHA-256 check: ' + $dest)
  }
  Unblock-File -LiteralPath $dest -ErrorAction SilentlyContinue
}

function Stop-Helper {
  if (Get-ScheduledTask -TaskName $TaskName -ErrorAction SilentlyContinue) {
    Stop-ScheduledTask -TaskName $TaskName -ErrorAction SilentlyContinue
    Unregister-ScheduledTask -TaskName $TaskName -Confirm:$false
  }
  Get-CimInstance Win32_Process -Filter "Name='powershell.exe'" -ErrorAction SilentlyContinue |
    Where-Object { $_.CommandLine -like '*\Bosun\sensors\sensors.ps1*' } |
    ForEach-Object { Stop-Process -Id $_.ProcessId -Force -ErrorAction SilentlyContinue }
}

function Find-PawnIoDrivers {
  $found = @()
  try {
    $found = @(Get-WindowsDriver -Online -ErrorAction Stop | Where-Object { $_.OriginalFileName -like '*\pawnio.inf' })
  } catch {}
  if ($found.Count -eq 0) {
    # Fallback for hosts without Get-WindowsDriver: read pnputil's list.
    $text = (& pnputil.exe /enum-drivers 2>&1 | Out-String)
    foreach ($m in [regex]::Matches($text, '(?s)Published Name:\s*(oem\d+\.inf).*?Original Name:\s*pawnio\.inf')) {
      $found += [pscustomobject]@{ Driver = $m.Groups[1].Value }
    }
  }
  return $found
}

function Get-PawnIoServiceKey {
  if (-not (Get-Service -Name 'PawnIO' -ErrorAction SilentlyContinue)) { return $null }
  $key = 'HKLM:\SYSTEM\CurrentControlSet\Services\PawnIO'
  if (-not (Test-Path -LiteralPath $key)) { return $null }
  return (Get-ItemProperty -LiteralPath $key -ErrorAction SilentlyContinue)
}

function Test-PawnIoService {
  $svc = Get-PawnIoServiceKey
  if ($null -eq $svc) { return $false }
  # After pnputil /delete-driver, Windows keeps the service key until reboot with DeleteFlag=1 and
  # Start=4, while the driver file is already gone. Treat that as absent so Install can repair it.
  if ([int]$svc.DeleteFlag -eq 1) { return $false }
  if ([int]$svc.Start -eq 4) { return $false }
  $image = [string]$svc.ImagePath
  if (-not $image) { return $false }
  $image = $image.Trim()
  $image = $image.Trim('"')
  if ($image.StartsWith('\??\')) { $image = $image.Substring(4) }
  if ($image.StartsWith('\SystemRoot\', [System.StringComparison]::OrdinalIgnoreCase)) {
    $image = Join-Path $env:SystemRoot $image.Substring(12)
  }
  $image = [Environment]::ExpandEnvironmentVariables($image)
  return (Test-Path -LiteralPath $image)
}

function Test-PawnIoPendingDelete {
  $svc = Get-PawnIoServiceKey
  if ($null -eq $svc) { return $false }
  return ([int]$svc.DeleteFlag -eq 1)
}

function Get-PawnIoMarker {
  if (Test-Path -LiteralPath $PreexistingMarker) { return 'preexisting' }
  if (Test-Path -LiteralPath $InstalledMarker) { return 'installed' }
  return 'none'
}

function Install-Helper {
  $restart = $false
  $dl = Join-Path $env:TEMP 'bosun-sensors'
  New-Item -ItemType Directory -Force $dl | Out-Null
  $zip = Join-Path $dl 'LibreHardwareMonitor.zip'
  $pawn = Join-Path $dl 'PawnIO_setup.exe'

  Step 'stopping an existing helper'
  Stop-Helper
  Start-Sleep -Seconds 2
  New-Item -ItemType Directory -Force $Root | Out-Null

  Get-Checked $LhmUrl $LhmSha256 $zip

  $marker = Get-PawnIoMarker
  $hasPawnIo = Test-PawnIoService
  $pendingDelete = Test-PawnIoPendingDelete
  # Keep a copy of the setup exe for removal only when Bosun owns the install; a pre-existing one is left alone.
  $needPawnSetup = (-not $hasPawnIo) -or ($marker -eq 'installed')
  if ($needPawnSetup) { Get-Checked $PawnIoUrl $PawnIoSha256 $pawn }

  if ($hasPawnIo) {
    Step 'PawnIO is already installed; leaving it'
    if ($marker -eq 'none') {
      [IO.File]::WriteAllText($PreexistingMarker, '', (New-Object System.Text.UTF8Encoding($false)))
    }
  } else {
    Step 'installing the PawnIO driver'
    [IO.File]::WriteAllText($InstalledMarker, '', (New-Object System.Text.UTF8Encoding($false)))
    if (Test-Path -LiteralPath $PreexistingMarker) { Remove-Item -LiteralPath $PreexistingMarker -Force }
    $p = Start-Process -FilePath $pawn -ArgumentList '-install', '-silent' -Wait -PassThru
    if ($p.ExitCode -eq 3010) { $restart = $true; Step 'PawnIO asks for a restart to finish the driver install' }
    elseif ($p.ExitCode -ne 0) {
      if ($pendingDelete) { throw 'PawnIO is pending removal until Windows restarts. Restart Windows, then run Install again.' }
      throw ('PawnIO setup failed (exit ' + $p.ExitCode + ')')
    }
    elseif ($pendingDelete -and -not (Test-PawnIoService)) {
      throw 'PawnIO is pending removal until Windows restarts. Restart Windows, then run Install again.'
    }
  }

  Step 'unpacking LibreHardwareMonitor'
  $tmp = Join-Path $dl 'lhm'
  if (Test-Path -LiteralPath $tmp) { Remove-Item -LiteralPath $tmp -Recurse -Force }
  Expand-Archive -LiteralPath $zip -DestinationPath $tmp -Force
  Get-ChildItem -LiteralPath $tmp -Filter *.dll -File | Copy-Item -Destination $Root -Force
  Get-ChildItem -LiteralPath $Root -Filter *.dll -File | Unblock-File -ErrorAction SilentlyContinue
  if ($needPawnSetup) { Copy-Item -LiteralPath $pawn -Destination (Join-Path $Root 'PawnIO_setup.exe') -Force }

  Step 'writing sensors.ps1'
  [IO.File]::WriteAllText((Join-Path $Root 'sensors.ps1'), $SensorHelperBody, (New-Object System.Text.UTF8Encoding($false)))

  Step 'restricting write access to SYSTEM and Administrators'
  $inherit = [System.Security.AccessControl.InheritanceFlags]::ContainerInherit -bor [System.Security.AccessControl.InheritanceFlags]::ObjectInherit
  $prop = [System.Security.AccessControl.PropagationFlags]::None
  $allow = [System.Security.AccessControl.AccessControlType]::Allow
  $acl = New-Object System.Security.AccessControl.DirectorySecurity
  $acl.SetAccessRuleProtection($true, $false)
  $systemSid = New-Object System.Security.Principal.SecurityIdentifier('S-1-5-18')
  $adminsSid = New-Object System.Security.Principal.SecurityIdentifier('S-1-5-32-544')
  $usersSid = New-Object System.Security.Principal.SecurityIdentifier('S-1-5-32-545')
  $acl.AddAccessRule((New-Object System.Security.AccessControl.FileSystemAccessRule($systemSid, [System.Security.AccessControl.FileSystemRights]::FullControl, $inherit, $prop, $allow)))
  $acl.AddAccessRule((New-Object System.Security.AccessControl.FileSystemAccessRule($adminsSid, [System.Security.AccessControl.FileSystemRights]::FullControl, $inherit, $prop, $allow)))
  $acl.AddAccessRule((New-Object System.Security.AccessControl.FileSystemAccessRule($usersSid, [System.Security.AccessControl.FileSystemRights]::Read, $inherit, $prop, $allow)))
  Set-Acl -LiteralPath $Root -AclObject $acl

  Step 'registering the scheduled task'
  $action = New-ScheduledTaskAction -Execute 'powershell.exe' -Argument ('-NoLogo -NoProfile -NonInteractive -ExecutionPolicy Bypass -File "' + (Join-Path $Root 'sensors.ps1') + '"') -WorkingDirectory $Root
  $trigger = New-ScheduledTaskTrigger -AtStartup
  $settings = New-ScheduledTaskSettingsSet -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries -StartWhenAvailable -RestartCount 999 -RestartInterval (New-TimeSpan -Minutes 1) -ExecutionTimeLimit ([TimeSpan]::Zero)
  $principal = New-ScheduledTaskPrincipal -UserId 'SYSTEM' -LogonType ServiceAccount -RunLevel Highest
  Register-ScheduledTask -TaskName $TaskName -Action $action -Trigger $trigger -Settings $settings -Principal $principal -Description 'Bosun CPU sensor helper (LibreHardwareMonitor)' -Force | Out-Null
  Start-ScheduledTask -TaskName $TaskName

  Step 'waiting for a reading'
  $file = Join-Path $Root 'sensors.json'
  $fresh = $false
  $reading = $null
  $name = $null
  for ($i = 0; $i -lt 30 -and -not $fresh; $i++) {
    Start-Sleep -Seconds 1
    try {
      $j = Get-Content -LiteralPath $file -Raw -Encoding UTF8 -ErrorAction Stop | ConvertFrom-Json
      $age = [DateTimeOffset]::UtcNow.ToUnixTimeSeconds() - [double]$j.ts
      if ($age -ge 0 -and $age -le 60) {
        $fresh = $true
        if ($null -ne $j.cpu.package) {
          try {
            $v = [double]$j.cpu.package
            if ($v -gt 1 -and $v -lt 125) {
              $reading = $v
              $name = [string]$j.cpu.name
            }
          } catch {}
        }
      }
    } catch {}
  }
  $note = ''
  if ($restart) { $note = ' (restart Windows, then run Install again to finish PawnIO)' }
  if ($fresh -and $null -ne $reading) { Write-Output ('DONE Sensor helper installed; ' + $name + ' reads ' + [math]::Round($reading, 1) + ' C' + $note) }
  elseif ($fresh) { Write-Output ('DONE Sensor helper running, but this CPU reports no temperature sensors (common in virtual machines)' + $note) }
  elseif ($restart) { Write-Output 'DONE Sensor helper installed; restart Windows, then run Install again to finish the PawnIO driver install' }
  else { throw 'The sensor helper started but wrote no fresh sensors.json within 30 seconds' }
}

function Remove-Helper {
  Step 'stopping and deleting the scheduled task'
  Stop-Helper
  Start-Sleep -Seconds 2

  if ((Get-PawnIoMarker) -ne 'installed') {
    Step 'PawnIO was installed by something else; leaving it'
  } else {
    $drivers = @(Find-PawnIoDrivers)
    $pawn = Join-Path $Root 'PawnIO_setup.exe'
    $hasPawn = Test-Path -LiteralPath $pawn
    if ($hasPawn -and (Get-FileHash -LiteralPath $pawn -Algorithm SHA256).Hash.ToLower() -ne $PawnIoSha256) {
      $hasPawn = $false
    }
    if ($drivers.Count -gt 0 -or $hasPawn) {
      if (-not $hasPawn) {
        $pawn = Join-Path $env:TEMP 'PawnIO_setup.exe'
        Get-Checked $PawnIoUrl $PawnIoSha256 $pawn
      }
      Step 'uninstalling the PawnIO driver'
      $p = Start-Process -FilePath $pawn -ArgumentList '-uninstall', '-silent' -Wait -PassThru
      if ($p.ExitCode -eq 3010) { Step 'PawnIO asks for a restart to finish the uninstall' }
      elseif ($p.ExitCode -ne 0) { Step ('PawnIO uninstall returned exit ' + $p.ExitCode) }
    } else {
      Step 'PawnIO is not installed'
    }

    if ($drivers.Count -gt 0) {
      Step 'removing the PawnIO driver package'
      foreach ($d in $drivers) {
        & pnputil.exe /delete-driver $d.Driver /uninstall /force 2>&1 | Out-Null
        if ($LASTEXITCODE -eq 0 -or $LASTEXITCODE -eq 3010) { Step ('removed ' + $d.Driver) }
        else { throw ('Could not remove ' + $d.Driver + ' (exit ' + $LASTEXITCODE + ')') }
      }
    }
  }

  Step 'deleting the helper folder'
  if (Test-Path -LiteralPath $Root) { Remove-Item -LiteralPath $Root -Recurse -Force }
  Write-Output 'DONE Sensor helper removed'
}

try {
  $mode = $env:BOSUN_PARAM_mode
  if ($mode -eq 'install') { Install-Helper }
  elseif ($mode -eq 'remove') { Remove-Helper }
  else { throw 'mode must be install or remove' }
} catch {
  Write-Output ('ERROR: ' + $_.Exception.Message)
  exit 1
}
