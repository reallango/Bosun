# Virtual Machines (Windows): delete one Hyper-V checkpoint. With children the checkpoint and all its descendants are
# removed (Remove-VMSnapshot -IncludeAllChildSnapshots); without it a checkpoint that has children is refused. The
# merge is Hyper-V's own, so the VM's current state is kept. Prints DONE ... or ERROR: ... and exits non-zero.
# The Hyper-V fragment (hyperv_snapshots.ps1) is included above this comment by the package.
# ASCII only: PowerShell 5.1 reads a BOM-less .ps1 as ANSI.
$ErrorActionPreference = 'Stop'
$ProgressPreference = 'SilentlyContinue'
$id = $env:BOSUN_PARAM_id
$backend = $env:BOSUN_PARAM_backend
$name = $env:BOSUN_PARAM_snapshot
$children = $env:BOSUN_PARAM_children
try {
  if ($id -notmatch '^[0-9a-fA-F-]{36}$') { throw 'invalid VM id' }
  if ($backend -ne 'hyperv') { throw 'this VM is not managed by Hyper-V' }
  if (-not $name) { throw 'choose a snapshot' }
  if ($children -and $children -notin @('true', 'false')) { throw 'children must be true or false' }
  $v = Get-VM -Id ([guid]$id) -ErrorAction Stop
  $snap = HVSnapFind $v $name
  if (-not $snap) { throw ('the snapshot ' + $name + ' was not found; refresh the list') }
  if ($children -ne 'true' -and @(Get-VMSnapshot -ChildOf $snap -ErrorAction SilentlyContinue).Count) {
    throw 'this snapshot has children; choose to delete its children too'
  }
  $sid = [string]$snap.Id
  if ($children -eq 'true') { Remove-VMSnapshot -VMSnapshot $snap -IncludeAllChildSnapshots -Confirm:$false -ErrorAction Stop }
  else { Remove-VMSnapshot -VMSnapshot $snap -Confirm:$false -ErrorAction Stop }
  HVSnapMarkerRemove ([string]$v.Id) $sid | Out-Null
  Write-Output ('DONE Deleted the snapshot ' + $name + ' of ' + [string]$v.Name + '.')
} catch {
  Write-Output ('ERROR: ' + (([string]$_.Exception.Message) -replace '[\r\n]+', ' '))
  exit 1
}
