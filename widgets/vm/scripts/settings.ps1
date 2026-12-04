# Virtual Machines (Windows): change an existing Hyper-V VM's CPUs, memory or network adapters. CPU, memory and
# dynamic memory changes need the VM Off; NIC changes are allowed while it runs (generation 1 add/remove needs Off).
# Every input is checked before anything changes.
# ASCII only: PowerShell 5.1 reads a BOM-less .ps1 as ANSI.
$ErrorActionPreference = 'Stop'
$ProgressPreference = 'SilentlyContinue'
$id = $env:BOSUN_PARAM_id
$backend = $env:BOSUN_PARAM_backend
$cpus = $env:BOSUN_PARAM_cpus
$memory = $env:BOSUN_PARAM_memory_mb
$dyn = $env:BOSUN_PARAM_dynamic_memory
$act = $env:BOSUN_PARAM_nic_action
$network = $env:BOSUN_PARAM_network
$nic = $env:BOSUN_PARAM_nic
$vlan = $env:BOSUN_PARAM_vlan
$access = $env:BOSUN_PARAM_access
function HvValidVlan([string]$v) {
  if (-not $v -or $v -eq 'untagged') { return $true }
  if ($v -match '^access:([0-9]{1,4})$') { $n = [int]$Matches[1]; return ($n -ge 1 -and $n -le 4094) }
  if ($v -match '^trunk:([0-9,]{1,200})(?::([0-9]{1,4}))?$') {
    foreach ($x in $Matches[1].Split(',')) { $n = [int]$x; if ($n -lt 1 -or $n -gt 4094) { return $false } }
    if ($Matches[2]) { $n = [int]$Matches[2]; if ($n -lt 1 -or $n -gt 4094) { return $false } }
    return $true
  }
  return $false
}
try {
  if ($id -notmatch '^[0-9a-fA-F-]{36}$') { throw 'invalid VM id' }
  if ($backend -ne 'hyperv') { throw 'this VM is not managed by Hyper-V' }
  if ($cpus -and $cpus -notmatch '^[0-9]{1,3}$') { throw 'CPUs must be a whole number' }
  if ($memory -and $memory -notmatch '^[0-9]{1,7}$') { throw 'memory must be a whole number of MiB' }
  if ($dyn -and $dyn -notin @('true', 'false')) { throw 'dynamic memory must be true or false' }
  if ($act -and $act -notin @('add', 'connect', 'disconnect', 'remove')) { throw 'unknown network action' }
  if ($network -and $network -ne 'none' -and $network -notmatch '^switch=[A-Za-z0-9][A-Za-z0-9 ._-]{0,62}$') { throw 'invalid network choice' }
  if ($nic -and $nic -notmatch '^[A-Za-z0-9][A-Za-z0-9 ._-]{0,62}$') { throw 'invalid adapter name' }
  if (-not (HvValidVlan $vlan)) { throw 'invalid VLAN setting (untagged, access:<id> or trunk:<list>[:<native>])' }
  if (-not $cpus -and -not $memory -and -not $dyn -and -not $act -and -not $vlan) { throw 'choose a change to make' }
  if ($cpus) {
    $max = [Math]::Min(64, [Environment]::ProcessorCount)
    $n = [int]$cpus
    if ($n -lt 1 -or $n -gt $max) { throw ('CPUs must be between 1 and ' + $max) }
  }
  if ($memory) {
    $m = [int]$memory
    if ($m -lt 512 -or $m -gt 1048576 -or ($m % 256) -ne 0) { throw 'memory must be 512-1048576 MiB in 256 MiB steps' }
  }
  $vm = Get-VM -Id ([guid]$id) -ErrorAction Stop
  $state = [string]$vm.State
  if (($cpus -or $memory -or $dyn) -and $state -ne 'Off') { throw 'Power the VM off first to change CPUs, memory or dynamic memory' }
  if (($act -eq 'add' -or $act -eq 'remove') -and $state -ne 'Off' -and $vm.Generation -eq 1) {
    throw 'Power the VM off first: generation 1 VMs cannot add or remove network adapters while running'
  }
  $sw = $null
  if ($act -eq 'add' -or $act -eq 'connect') {
    if ($network -notmatch '^switch=(.+)$') { throw 'choose a Hyper-V virtual switch' }
    $sw = $Matches[1]
    if (-not (Get-VMSwitch -Name $sw -ErrorAction SilentlyContinue)) {
      $names = @(Get-VMSwitch -ErrorAction SilentlyContinue | ForEach-Object { $_.Name }) -join ', '
      throw ('the virtual switch ' + $sw + ' was not found' + $(if ($names) { '; available: ' + $names } else { '' }))
    }
  }
  $adapter = $null
  if ($act -in @('connect', 'disconnect', 'remove')) {
    if (-not $nic) { throw 'choose a network adapter' }
    $adapter = Get-VMNetworkAdapter -VM $vm -Name $nic -ErrorAction SilentlyContinue
    if (-not $adapter) { throw ('the network adapter ' + $nic + ' was not found') }
  }
  $changes = @()
  $vlanAdapter = $null
  if ($cpus) { Set-VMProcessor -VM $vm -Count ([int]$cpus); $changes += ('CPUs ' + $cpus) }
  if ($memory) { Set-VMMemory -VM $vm -StartupBytes ([int64]$memory * 1MB); $changes += ('memory ' + $memory + ' MiB') }
  if ($dyn) { Set-VMMemory -VM $vm -DynamicMemory ($dyn -eq 'true'); $changes += ('dynamic memory ' + $dyn) }
  switch ($act) {
    'add' {
      $p = @{ VM = $vm; SwitchName = $sw }
      if ($nic) { $p.Name = $nic }
      $vlanAdapter = Add-VMNetworkAdapter @p
      $changes += ('added an adapter on ' + $sw)
    }
    'connect' { Connect-VMNetworkAdapter -VMNetworkAdapter $adapter -SwitchName $sw; $vlanAdapter = $adapter; $changes += ('connected ' + $nic + ' to ' + $sw) }
    'disconnect' { Disconnect-VMNetworkAdapter -VMNetworkAdapter $adapter; $changes += ('disconnected ' + $nic) }
    'remove' { Remove-VMNetworkAdapter -VMNetworkAdapter $adapter; $changes += ('removed ' + $nic) }
  }
  if ($vlan) {
    if (-not $vlanAdapter -and $nic) { $vlanAdapter = Get-VMNetworkAdapter -VM $vm -Name $nic -ErrorAction SilentlyContinue }
    if (-not $vlanAdapter) { throw 'choose the network adapter to tag with a VLAN' }
    if ($vlan -eq 'untagged') { Set-VMNetworkAdapterVlan -VMNetworkAdapter $vlanAdapter -Untagged | Out-Null }
    elseif ($vlan -match '^access:([0-9]{1,4})$') { Set-VMNetworkAdapterVlan -VMNetworkAdapter $vlanAdapter -Access -VlanId ([int]$Matches[1]) | Out-Null }
    elseif ($vlan -match '^trunk:([0-9,]{1,200})(?::([0-9]{1,4}))?$') {
      $p = @{ VMNetworkAdapter = $vlanAdapter; Trunk = $true; AllowedVlanIdList = $Matches[1] }
      if ($Matches[2]) { $p.NativeVlanId = [int]$Matches[2] }
      Set-VMNetworkAdapterVlan @p | Out-Null
    }
    $changes += ('VLAN ' + $vlan)
  }
  $suffix = if (($cpus -or $memory) -and $state -eq 'Running') { ' Changes take effect at the next boot.' } else { '' }
  Write-Output ('DONE ' + ($changes -join '; ') + '.' + $suffix)
} catch {
  Write-Output ('ERROR: ' + (([string]$_.Exception.Message) -replace '[\r\n]+', ' '))
  exit 1
}
