# Virtual Machines (Windows): delete one Hyper-V VM. The typed name must equal the VM's own name. A running, paused or
# saved VM is refused unless "force off first" is ticked (then it is turned off). The VHDX files are removed only when
# asked, only when they are regular files inside <VirtualMachinePath>\<name>\, and never when another VM uses them or
# they are differencing disks; every kept disk is named in the result.
# ASCII only: PowerShell 5.1 reads a BOM-less .ps1 as ANSI.
$ErrorActionPreference = 'Stop'
$backend = $env:BOSUN_PARAM_backend
$id = $env:BOSUN_PARAM_id
$name = $env:BOSUN_PARAM_name
$typed_name = $env:BOSUN_PARAM_typed_name
$force = $env:BOSUN_PARAM_force
$delete_disks = $env:BOSUN_PARAM_delete_disks
$access = $env:BOSUN_PARAM_access
if ($backend -ne 'hyperv') { Write-Output 'ERROR: unsupported backend'; exit 2 }
try {
  $vm = Get-VM -Id $id -ErrorAction SilentlyContinue
  if (-not $vm) { throw 'this VM was not found; it may already be deleted' }
  if ($typed_name -ne $vm.Name) { throw ('the typed name does not match this VM; type ' + $vm.Name + ' exactly') }
  if ($vm.Name -notmatch '^[A-Za-z0-9][A-Za-z0-9._-]{0,62}$') { throw 'the VM name has characters this tool does not manage; delete it from Hyper-V Manager' }
  $state = [string]$vm.State
  if ($state -ne 'Off' -and $force -ne 'true') { throw ('the VM is ' + $state + '; tick "Force off first" to delete it anyway') }
  $disks = @(Get-VMHardDiskDrive -VM $vm -ErrorAction SilentlyContinue)
  $h = Get-VMHost -ErrorAction Stop
  if (-not $h.VirtualMachinePath) { throw 'the Hyper-V default VM path is not set' }
  $folder = [IO.Path]::GetFullPath((Join-Path ([string]$h.VirtualMachinePath) $vm.Name))
  $counts = @{}
  foreach ($x in @(Get-VM -ErrorAction SilentlyContinue)) {
    foreach ($d in @(Get-VMHardDiskDrive -VM $x -ErrorAction SilentlyContinue)) { $counts[$d.Path] = 1 + [int]$counts[$d.Path] }
  }
  $keep = @(); $remove = @()
  foreach ($d in $disks) {
    $p = [string]$d.Path
    if (-not $p) { continue }
    $full = [IO.Path]::GetFullPath($p)
    $why = ''
    if (-not $full.StartsWith($folder + [IO.Path]::DirectorySeparatorChar, [StringComparison]::OrdinalIgnoreCase)) { $why = 'outside the VM folder' }
    elseif ([int]$counts[$p] -gt 1) { $why = 'shared with another VM' }
    else {
      $v = Get-VHD -Path $p -ErrorAction SilentlyContinue
      if ($v -and $v.ParentPath) { $why = 'a differencing disk' }
      elseif (-not (Test-Path -LiteralPath $p -PathType Leaf)) { $why = 'not a regular file' }
    }
    if ($why) { $keep += ($p + ' (' + $why + ')') } else { $remove += $p }
  }
  if ($force -eq 'true' -and $state -ne 'Off') { Stop-VM -VM $vm -TurnOff -Force }
  Remove-VM -VM $vm -Force
  if ($delete_disks -eq 'true') {
    foreach ($p in $remove) { Remove-Item -LiteralPath $p -Force -ErrorAction SilentlyContinue }
    Remove-Item -LiteralPath $folder -Force -ErrorAction SilentlyContinue
  }
  if ($delete_disks -ne 'true') {
    Write-Output ('DONE Deleted ' + $vm.Name + '. Its disks were kept.')
  } elseif ($keep.Count -gt 0) {
    Write-Output ('DONE Deleted ' + $vm.Name + ' and removed ' + $remove.Count + ' disk(s). These were kept: ' + ($keep -join '; '))
  } else {
    Write-Output ('DONE Deleted ' + $vm.Name + ' and removed ' + $remove.Count + ' disk(s).')
  }
} catch {
  Write-Output ('ERROR: ' + $_.Exception.Message)
  exit 1
}
