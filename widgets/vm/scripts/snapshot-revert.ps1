# Virtual Machines (Windows): revert one Hyper-V VM to a checkpoint. The VM's current state is discarded. start_after
# is running, paused, off or as-taken (the default); a Production checkpoint restores to a cold state, so running starts
# it afterwards. Prints DONE ... or ERROR: ... and exits non-zero.
# The Hyper-V fragment (hyperv_snapshots.ps1) is included above this comment by the package.
# ASCII only: PowerShell 5.1 reads a BOM-less .ps1 as ANSI.
$ErrorActionPreference = 'Stop'
$ProgressPreference = 'SilentlyContinue'
$id = $env:BOSUN_PARAM_id
$backend = $env:BOSUN_PARAM_backend
$name = $env:BOSUN_PARAM_snapshot
$start = $env:BOSUN_PARAM_start_after
if (-not $start) { $start = 'as-taken' }
try {
  if ($id -notmatch '^[0-9a-fA-F-]{36}$') { throw 'invalid VM id' }
  if ($backend -ne 'hyperv') { throw 'this VM is not managed by Hyper-V' }
  if (-not $name) { throw 'choose a snapshot' }
  if ($start -notin @('running', 'paused', 'off', 'as-taken')) { throw 'start_after must be running, paused, off or as-taken' }
  $v = Get-VM -Id ([guid]$id) -ErrorAction Stop
  $snap = HVSnapFind $v $name
  if (-not $snap) { throw ('the snapshot ' + $name + ' was not found; refresh the list') }
  Restore-VMSnapshot -VMSnapshot $snap -Confirm:$false -ErrorAction Stop
  $v = Get-VM -Id ([guid]$id) -ErrorAction Stop
  $state = [string]$v.State
  if ($start -eq 'running' -and $state -ne 'Running') { Start-VM -VM $v -ErrorAction Stop; $state = 'Running' }
  if ($start -eq 'paused') {
    if ($state -ne 'Running') { Start-VM -VM $v -ErrorAction Stop; $state = 'Running' }
    Suspend-VM -VM $v -ErrorAction Stop
    $state = 'Paused'
  }
  if ($start -eq 'off' -and $state -in @('Running', 'Paused', 'Saved')) {
    Stop-VM -VM $v -TurnOff -Force -ErrorAction Stop
    $state = 'Off'
  }
  Write-Output ('DONE Reverted ' + [string]$v.Name + ' to ' + $name + '. The VM is ' + $state + '.')
} catch {
  Write-Output ('ERROR: ' + (([string]$_.Exception.Message) -replace '[\r\n]+', ' '))
  exit 1
}
