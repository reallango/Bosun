# Hyper-V host networks (included by networks.ps1, net-switch.ps1 and net-confirm.ps1). Only the host-network helpers
# live here: classifying an interface, validating a name or VLAN id, and the detached rollback used when a new External
# switch with AllowManagementOS could cut the host off. ASCII only: PowerShell 5.1 reads a BOM-less .ps1 as ANSI.
$script:NwStateDir = if ($env:ProgramData) { Join-Path $env:ProgramData 'Bosun' } else { 'C:\ProgramData\Bosun' }

function NwValidName([string]$n) { return ($n -match '^[A-Za-z0-9][A-Za-z0-9._-]{0,62}$') }
function NwValidIfname([string]$n) { return ($n -match '^[A-Za-z0-9][A-Za-z0-9._-]{0,14}$') }
function NwValidVlan([string]$v) { if ($v -notmatch '^[0-9]{1,4}$') { return $false }; $n = [int]$v; return ($n -ge 1 -and $n -le 4094) }
function NwValidPrefix([string]$p) {
  if ($p -notmatch '^([0-9]{1,3}\.){3}[0-9]{1,3}/[0-9]{1,2}$') { return $false }
  $parts = $p.Split('/'); $len = [int]$parts[1]
  if ($len -lt 8 -or $len -gt 30) { return $false }
  foreach ($o in $parts[0].Split('.')) { if ([int]$o -lt 0 -or [int]$o -gt 255) { return $false } }
  return $true
}

# Docker and libvirt (here: a vEthernet of a switch) own their adapters; the rest belong to the system.
function NwClassify([string]$n) {
  if ($n -match '(?i)docker') { return 'docker' }
  if ($n -match '(?i)^vEthernet') { return 'hyperv' }
  return 'system'
}

function NwProtectedReason([string]$owned, [bool]$def, [bool]$ssh) {
  if ($owned -eq 'docker') { return 'Docker owns this interface' }
  if ($owned -eq 'hyperv') { return 'Hyper-V owns this interface' }
  if ($def -and $ssh) { return 'This interface carries the default route and Bosun SSH session' }
  if ($def) { return 'This interface carries the default route' }
  if ($ssh) { return 'This interface carries Bosun SSH session' }
  return ''
}

function NwDefaultRouteIndex() {
  $r = Get-NetRoute -DestinationPrefix '0.0.0.0/0' -ErrorAction SilentlyContinue | Sort-Object { [int]$_.RouteMetric + [int]$_.InterfaceMetric } | Select-Object -First 1
  if ($r) { return [int]$r.InterfaceIndex }
  return -1
}

function NwSshServerIp() {
  $c = [string]$env:SSH_CONNECTION
  if (-not $c) { return '' }
  $p = $c -split '\s+'
  if ($p.Length -ge 3) { return $p[2] }
  return ''
}

# The physical adapter a switch is bound to. Get-NetAdapter has no -InterfaceGuid parameter on Server 2025 / PS 5.1, so
# match the switch's GUID (with or without braces) against the adapter list, then fall back to its description.
function NwSwitchAdapter($sw) {
  $want = (([string]$sw.NetAdapterInterfaceGuid) -replace '^\{|\}$', '').ToLowerInvariant()
  if ($want) {
    $a = @(Get-NetAdapter -ErrorAction SilentlyContinue | Where-Object { ((([string]$_.InterfaceGuid) -replace '^\{|\}$', '').ToLowerInvariant()) -eq $want }) | Select-Object -First 1
    if ($a) { return $a }
  }
  $desc = [string]$sw.NetAdapterInterfaceDescription
  if ($desc) {
    $a = @(Get-NetAdapter -ErrorAction SilentlyContinue | Where-Object { [string]$_.InterfaceDescription -eq $desc }) | Select-Object -First 1
    if ($a) { return $a }
  }
  return $null
}

# Writes a rollback script, registers a SYSTEM scheduled task that runs it after $secs, and records the pending token.
# The rollback script removes the switch unless the confirm marker exists; a detached scheduled task survives the SSH
# session dropping (a child process of the shell would not).
function NwArmRollback([string]$desc, [string[]]$restore, [int]$secs) {
  New-Item -ItemType Directory -Force -Path $script:NwStateDir | Out-Null
  $token = (Get-Date -Format 'yyyyMMddHHmmss') + '-' + $PID
  $rollback = Join-Path $script:NwStateDir ("net-rollback-" + $token + ".ps1")
  $marker = Join-Path $script:NwStateDir ("net-confirm-" + $token + ".flag")
  $pending = Join-Path $script:NwStateDir 'net-pending'
  $lines = @('$ErrorActionPreference = ''SilentlyContinue''', ("if (Test-Path '" + $marker + "') { exit 0 }")) + $restore + @(
    ("Remove-Item '" + $marker + "' -Force -ErrorAction SilentlyContinue"),
    ("Remove-Item '" + $pending + "' -Force -ErrorAction SilentlyContinue"))
  $lines | Set-Content -LiteralPath $rollback -Encoding ASCII
  $deadline = [DateTimeOffset]::UtcNow.ToUnixTimeSeconds() + $secs
  Set-Content -LiteralPath $pending -Value ($token + '|' + $desc + '|' + $marker + '|' + $deadline) -Encoding ASCII
  $time = (Get-Date).AddSeconds($secs).ToString('HH:mm:ss')
  $cmd = 'powershell.exe -NoProfile -ExecutionPolicy Bypass -File "' + $rollback + '"'
  & schtasks.exe /create /tn ("BosunNetRollback-" + $token) /tr $cmd /sc once /st $time /ru SYSTEM /f 2>$null | Out-Null
  if ($LASTEXITCODE -ne 0) {
    $fallback = "Start-Sleep -Seconds $secs; & '" + ($rollback -replace "'", "''") + "'"
    Start-Process powershell.exe -ArgumentList @('-NoProfile', '-ExecutionPolicy', 'Bypass', '-Command', $fallback) -WindowStyle Hidden
  }
  return $token
}

function NwConfirm([string]$token) {
  $marker = Join-Path $script:NwStateDir ("net-confirm-" + $token + ".flag")
  New-Item -ItemType Directory -Force -Path $script:NwStateDir | Out-Null
  Set-Content -LiteralPath $marker -Value 'kept' -Encoding ASCII
  $pending = Join-Path $script:NwStateDir 'net-pending'
  Remove-Item -LiteralPath $pending -Force -ErrorAction SilentlyContinue
  & schtasks.exe /delete /tn ("BosunNetRollback-" + $token) /f 2>$null | Out-Null
  # The task is gone; the restore script is no longer needed. Old markers are kept for a day for a late task.
  Remove-Item -LiteralPath (Join-Path $script:NwStateDir ("net-rollback-" + $token + ".ps1")) -Force -ErrorAction SilentlyContinue
  $cutoff = (Get-Date).AddDays(-1)
  Get-ChildItem -LiteralPath $script:NwStateDir -File -ErrorAction SilentlyContinue |
    Where-Object { $_.Name -match '^net-(confirm|rollback)-' -and $_.LastWriteTime -lt $cutoff } |
    Remove-Item -Force -ErrorAction SilentlyContinue
}

function NwIsSshNic([string]$nicName) {
  $sshIp = NwSshServerIp
  if (-not $sshIp) { return $false }
  $a = Get-NetAdapter -Name $nicName -ErrorAction SilentlyContinue
  if (-not $a) { return $false }
  $ips = @(Get-NetIPAddress -InterfaceIndex $a.ifIndex -ErrorAction SilentlyContinue)
  return [bool](@($ips | Where-Object { $_.IPAddress -eq $sshIp }).Count)
}

function NwMgmtAdapter([string]$switch) {
  # After a switch rename the management vNIC keeps its old name, so look it up by SwitchName first.
  $all = @(Get-VMNetworkAdapter -ManagementOS -ErrorAction SilentlyContinue)
  $bySwitch = $all | Where-Object { $_.SwitchName -eq $switch } | Select-Object -First 1
  if ($bySwitch) { return $bySwitch }
  return $all | Where-Object { $_.Name -eq ('vEthernet (' + $switch + ')') } | Select-Object -First 1
}

function NwIpToInt([string]$ip) {
  try {
    $b = [System.Net.IPAddress]::Parse($ip).GetAddressBytes()
    return ([int64]$b[0] * 16777216) + ([int64]$b[1] * 65536) + ([int64]$b[2] * 256) + [int64]$b[3]
  } catch { return -1 }
}

function NwPrefixBounds([string]$p) {
  if (-not (NwValidPrefix $p)) { return $null }
  $parts = $p.Split('/'); $len = [int]$parts[1]
  $ip = NwIpToInt $parts[0]
  if ($ip -lt 0) { return $null }
  $block = [math]::Pow(2, 32 - $len)
  $start = [int64]([math]::Floor($ip / $block) * $block)
  return [pscustomobject]@{ Start = $start; End = $start + [int64]$block - 1 }
}

function NwPrefixOverlap([string]$a, [string]$b) {
  $x = NwPrefixBounds $a; $y = NwPrefixBounds $b
  if ((-not $x) -or (-not $y)) { return $false }
  return ($x.Start -le $y.End -and $y.Start -le $x.End)
}

function NwNatConflict([string]$prefix) {
  $b = NwPrefixBounds $prefix
  if (-not $b) { return 'the prefix is not valid' }
  foreach ($n in @(Get-NetNat -ErrorAction SilentlyContinue)) {
    foreach ($p in @($n.InternalIPInterfaceAddressPrefix)) {
      if ($p -and (NwPrefixOverlap $prefix ([string]$p))) {
        return ('it overlaps the NAT network ' + $n.Name + ' (' + $p + ')')
      }
    }
  }
  foreach ($a in @(Get-NetIPAddress -AddressFamily IPv4 -ErrorAction SilentlyContinue)) {
    $ip = NwIpToInt ([string]$a.IPAddress)
    if ($ip -ge $b.Start -and $ip -le $b.End) {
      return ('it overlaps the existing address ' + $a.IPAddress + ' on ' + $a.InterfaceAlias)
    }
  }
  return ''
}

function NwProbe() {
  if ((NwDefaultRouteIndex) -lt 0) { return $false }
  $ip = NwSshServerIp
  if ($ip) {
    $found = Get-NetIPAddress -IPAddress $ip -ErrorAction SilentlyContinue
    if (-not $found) { return $false }
  }
  return $true
}
