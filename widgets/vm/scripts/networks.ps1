# Virtual Machines (Windows): the host's networks, as the Networks page reads them. Read-only. It lists the physical
# adapters (and which one carries the default route or Bosun's SSH session), the Hyper-V virtual switches, the NAT
# networks (Get-NetNat), the management-OS vNICs and their VLAN, and every VM adapter's VLAN setting. Docker and
# Hyper-V owned interfaces are marked, so the host actions can refuse them.
# ASCII only: PowerShell 5.1 reads a BOM-less .ps1 as ANSI.
$ErrorActionPreference = 'SilentlyContinue'
$ProgressPreference = 'SilentlyContinue'
$out = [ordered]@{
  platform = 'windows'; platform_label = 'Hyper-V'; backend = 'hyperv'; usable = $false; note = ''; manager = 'hyperv'; has_docker = $false
  docker_interfaces = @(); nics = @(); switches = @(); management_nics = @(); nat_networks = @(); vm_adapters = @()
  checked_at = (Get-Date).ToUniversalTime().ToString('yyyy-MM-ddTHH:mm:ssZ')
}
$defIdx = -1
try { $defIdx = NwDefaultRouteIndex } catch { $defIdx = -1 }
$sshIp = NwSshServerIp
$nics = @()
foreach ($a in @(Get-NetAdapter -Physical -ErrorAction SilentlyContinue)) {
  $ips = @(Get-NetIPAddress -InterfaceIndex $a.ifIndex -ErrorAction SilentlyContinue)
  $v4 = @($ips | Where-Object { $_.AddressFamily -eq 2 } | ForEach-Object { [string]$_.IPAddress + '/' + [string]$_.PrefixLength })
  $v6 = @($ips | Where-Object { $_.AddressFamily -eq 23 } | ForEach-Object { [string]$_.IPAddress + '/' + [string]$_.PrefixLength })
  $owned = NwClassify ([string]$a.Name)
  $def = [bool]($a.ifIndex -eq $defIdx)
  $ssh = $false
  if ($sshIp) { $ssh = [bool](@($ips | Where-Object { $_.IPAddress -eq $sshIp }).Count) }
  $reason = NwProtectedReason $owned $def $ssh
  $nics += [ordered]@{
    name = [string]$a.Name; kind = 'nic'; mac = [string]$a.MacAddress; state = [string]$a.Status
    speed = [string]$a.LinkSpeed; ipv4 = @($v4); ipv6 = @($v6); default_route = $def; default_route_text = $(if ($def) { 'Yes' } else { 'No' })
    ssh = $ssh; ssh_text = $(if ($ssh) { 'Yes' } else { 'No' })
    owned_by = $owned; protected = [bool]$reason; protected_text = $(if ($reason) { 'Yes' } else { 'No' }); reason = $reason; manager = 'hyperv'
  }
}
$out.nics = @($nics)
$switches = @()
foreach ($s in @(Get-VMSwitch -ErrorAction SilentlyContinue)) {
  $bound = ''
  if ($s.NetAdapterInterfaceGuid) {
    $a = Get-NetAdapter -InterfaceGuid $s.NetAdapterInterfaceGuid -ErrorAction SilentlyContinue
    if ($a) { $bound = [string]$a.Name }
  }
  if (-not $bound) { $bound = [string]$s.NetAdapterInterfaceDescription }
  $switches += [ordered]@{
    name = [string]$s.Name; type = [string]$s.SwitchType; bound_nic = $bound
    allow_management_os = [bool]$s.AllowManagementOS; allow_management_os_text = $(if ($s.AllowManagementOS) { 'Yes' } else { 'No' })
  }
}
$out.switches = @($switches)
$mgmt = @()
foreach ($m in @(Get-VMNetworkAdapter -ManagementOS -ErrorAction SilentlyContinue)) {
  $mode = ''; $vid = $null; $note = ''
  try {
    $v = Get-VMNetworkAdapterVlan -VMNetworkAdapter $m -ErrorAction Stop
    $mode = [string]$v.OperationMode
    if ($mode -eq 'Access') { $vid = $v.AccessVlanId }
    elseif ($mode -eq 'Trunk') { $vid = $v.NativeVlanId }
  } catch { $note = 'VLAN: ' + [string]$_.Exception.Message }
  $mgmt += [ordered]@{ name = [string]$m.Name; switch = [string]$m.SwitchName; vlan_mode = $mode; vlan_id = $vid; note = $note }
}
$out.management_nics = @($mgmt)
$nat = @()
foreach ($n in @(Get-NetNat -ErrorAction SilentlyContinue)) {
  $nat += [ordered]@{ name = [string]$n.Name; prefix = [string]$n.InternalIPInterfaceAddressPrefix }
}
$out.nat_networks = @($nat)
$vmAd = @()
foreach ($vm in @(Get-VM -ErrorAction SilentlyContinue | Select-Object -First 200)) {
  foreach ($a in @(Get-VMNetworkAdapter -VMName $vm.Name -ErrorAction SilentlyContinue)) {
    if ($a.IsManagementOs) { continue }
    $mode = ''; $vid = $null; $trunk = ''; $native = $null; $note = ''
    try {
      # VMNetworkAdapter already carries the VM; adding -VMName selects a different parameter set and throws.
      $v = Get-VMNetworkAdapterVlan -VMNetworkAdapter $a -ErrorAction Stop
      $mode = [string]$v.OperationMode
      if ($mode -eq 'Access') { $vid = $v.AccessVlanId }
      elseif ($mode -eq 'Trunk') { $trunk = [string]$v.AllowedVlanIdListString; $native = $v.NativeVlanId }
    } catch { $note = 'VLAN: ' + [string]$_.Exception.Message }
    $vmAd += [ordered]@{ vm = [string]$vm.Name; name = [string]$a.Name; switch = [string]$a.SwitchName; vlan_mode = $mode; vlan_id = $vid; trunk = $trunk; native = $native; note = $note }
  }
}
$out.vm_adapters = @($vmAd)
$out.has_docker = [bool](@($nics | Where-Object { $_.owned_by -eq 'docker' }).Count)
$out.docker_interfaces = @($nics | Where-Object { $_.owned_by -eq 'docker' } | ForEach-Object { $_.name })
if (@(Get-Command Get-VM -ErrorAction SilentlyContinue).Count -eq 0) {
  $out.note = 'Hyper-V is not installed or this account cannot manage it'
} else {
  $out.usable = $true
}
$pendingPath = Join-Path $script:NwStateDir 'net-pending'
$out.pending = $null
if (Test-Path -LiteralPath $pendingPath) {
  $line = [string](Get-Content -LiteralPath $pendingPath -TotalCount 1)
  $parts = $line.Split('|')
  if ($parts.Count -ge 3 -and $parts[0] -match '^[A-Za-z0-9._-]+$') {
    $left = 0
    if ($parts.Count -ge 4 -and $parts[3] -match '^[0-9]+$') { $left = [Math]::Max(0, [int]$parts[3] - [DateTimeOffset]::UtcNow.ToUnixTimeSeconds()) }
    $out.pending = [ordered]@{ token = $parts[0]; description = $parts[1]; seconds_left = $left }
  }
}
$out | ConvertTo-Json -Depth 6 -Compress
