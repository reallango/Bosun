# Virtual Machines (Windows): create a Generation 2 Hyper-V VM from an ISO. The VHDX is dynamic and lives in
# <VirtualMachinePath>\<name>\; Secure Boot uses the MicrosoftWindows template for Windows and the
# MicrosoftUEFICertificateAuthority template for Linux; Windows 11 also gets a key protector and a vTPM. Memory is
# static, automatic checkpoints are off, and the DVD drive is first in the boot order. This exact recipe boots Windows 11
# Setup.
# ASCII only: PowerShell 5.1 reads a BOM-less .ps1 as ANSI.
$ErrorActionPreference = 'Stop'
$ProgressPreference = 'SilentlyContinue'
$name = $env:BOSUN_PARAM_name
$vcpus = $env:BOSUN_PARAM_vcpus
$memory = $env:BOSUN_PARAM_memory
$disk = $env:BOSUN_PARAM_disk
$iso = $env:BOSUN_PARAM_iso
$ostype = $env:BOSUN_PARAM_ostype
$network = $env:BOSUN_PARAM_network
$start = $env:BOSUN_PARAM_start
$boot_key = $env:BOSUN_PARAM_boot_key
$access = $env:BOSUN_PARAM_access
try {
  if ($name -notmatch '^[A-Za-z0-9][A-Za-z0-9._-]{0,62}$') { throw 'invalid VM name' }
  if ($vcpus -notmatch '^[0-9]{1,3}$') { throw 'vCPUs must be a whole number' }
  if ($memory -notmatch '^[0-9]{1,7}$') { throw 'memory must be a whole number of MiB' }
  if ($disk -notmatch '^[0-9]{1,5}$') { throw 'disk size must be a whole number of GB' }
  if ($ostype -notin @('win11', 'windows', 'linux', 'other')) { throw 'unknown OS type' }
  if (-not (Test-Path -LiteralPath $iso -PathType Leaf)) { throw ('the ISO was not found on this host: ' + $iso) }
  if ($network -ne 'none' -and $network -notmatch '^switch=.+$') {
    if ($network -match '^direct=') { throw 'a direct NIC (macvtap) is a libvirt feature; on Hyper-V pick a virtual switch' }
    throw 'invalid network choice'
  }
  if (Get-VM -Name $name -ErrorAction SilentlyContinue) { throw ('a VM named ' + $name + ' already exists') }
  $switch = $null
  if ($network -ne 'none') {
    $switch = $network.Substring(7)
    if (-not (Get-VMSwitch -Name $switch -ErrorAction SilentlyContinue)) { throw ('the virtual switch ' + $switch + ' was not found') }
  }
  $h = Get-VMHost -ErrorAction Stop
  if (-not $h.VirtualMachinePath) { throw 'the Hyper-V default VM path is not set' }
  $folder = Join-Path ([string]$h.VirtualMachinePath) $name
  New-Item -ItemType Directory -Force -Path $folder | Out-Null
  $vhd = Join-Path $folder ($name + '.vhdx')
  $vm = $null
  try {
    $p = @{ Name = $name; Generation = 2; MemoryStartupBytes = ([int64]$memory * 1MB); NewVHDPath = $vhd; NewVHDSizeBytes = ([int64]$disk * 1GB) }
    if ($switch) { $p.SwitchName = $switch }
    $vm = New-VM @p
    if ($network -eq 'none') { Get-VMNetworkAdapter -VMName $name -ErrorAction Stop | Remove-VMNetworkAdapter -ErrorAction Stop }
    Set-VM -VM $vm -ProcessorCount ([int]$vcpus) -StaticMemory -AutomaticCheckpointsEnabled $false
    $template = if ($ostype -eq 'linux') { 'MicrosoftUEFICertificateAuthority' } else { 'MicrosoftWindows' }
    Set-VMFirmware -VM $vm -EnableSecureBoot On -SecureBootTemplate $template
    if ($ostype -eq 'win11') {
      Set-VMKeyProtector -VMName $name -NewLocalKeyProtector
      Enable-VMTPM -VMName $name
    }
    Add-VMDvdDrive -VMName $name -Path $iso
    $dvd = Get-VMDvdDrive -VMName $name
    Set-VMFirmware -VMName $name -FirstBootDevice $dvd
    if ($start -eq 'true') {
      try { Start-VM -Name $name }
      catch {
        $why = ([string]$_.Exception.Message) -replace "[\r\n]+", ' '
        Write-Output ('ERROR: Created, but it could not start: ' + $why)
        exit 1
      }
    }
  } catch {
    if ($vm) { try { Stop-VM -VM $vm -TurnOff -Force -ErrorAction SilentlyContinue } catch {}; try { Remove-VM -VM $vm -Force -ErrorAction SilentlyContinue } catch {} }
    if (Test-Path -LiteralPath $vhd) { Remove-Item -LiteralPath $vhd -Force -ErrorAction SilentlyContinue }
    throw
  }
  if ($start -eq 'true') {
    $press = $boot_key
    if (-not $press -or $press -eq 'auto') {
      if ($ostype -eq 'win11' -or $ostype -eq 'windows') { $press = 'true' } else { $press = 'false' }
    }
    if ($press -eq 'true') { HVBootKey $name }
    Write-Output ('DONE ' + $name + ' was created and is starting. Its Console is ready.')
  } else {
    Write-Output ('DONE ' + $name + ' was created and is shut off. Start it from its row; its Console is ready.')
  }
} catch {
  Write-Output ('ERROR: ' + $_.Exception.Message)
  exit 1
}
