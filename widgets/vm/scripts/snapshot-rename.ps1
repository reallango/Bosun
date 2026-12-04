# Virtual Machines (Windows): rename a Hyper-V checkpoint and/or change its description (Notes, where the host lets us
# set it). A checkpoint Bosun created keeps its marker; one Bosun did not create never gets it. Prints DONE ... or
# ERROR: ... and exits non-zero.
# The Hyper-V fragment (hyperv_snapshots.ps1) is included above this comment by the package.
# ASCII only: PowerShell 5.1 reads a BOM-less .ps1 as ANSI.
$ErrorActionPreference = 'Stop'
$ProgressPreference = 'SilentlyContinue'
$id = $env:BOSUN_PARAM_id
$backend = $env:BOSUN_PARAM_backend
$name = $env:BOSUN_PARAM_snapshot
$newName = $env:BOSUN_PARAM_new_name
$description = $env:BOSUN_PARAM_description
try {
  if ($id -notmatch '^[0-9a-fA-F-]{36}$') { throw 'invalid VM id' }
  if ($backend -ne 'hyperv') { throw 'this VM is not managed by Hyper-V' }
  if (-not $name) { throw 'choose a snapshot' }
  if (-not $newName) { $newName = $name }
  if ($newName -notmatch '^[A-Za-z0-9][A-Za-z0-9._ -]{0,99}$') { throw 'the new name may use letters, digits, dots, dashes, underscores and spaces' }
  $v = Get-VM -Id ([guid]$id) -ErrorAction Stop
  $snap = HVSnapFind $v $name
  if (-not $snap) { throw ('the snapshot ' + $name + ' was not found; refresh the list') }
  $bosun = HVSnapIsBosun $snap ([string]$v.Id)
  if ($newName -ne $name) { Rename-VMSnapshot -VMSnapshot $snap -NewName $newName -ErrorAction Stop; $snap = HVSnapFind $v $newName }
  $notes = if ($bosun) { 'bosun: ' + ([string]$description) } else { [string]$description }
  HVSnapSetNotes $v $snap $notes | Out-Null
  Write-Output ('DONE Renamed the snapshot ' + $name + ' of ' + [string]$v.Name + ' to ' + $newName + '.')
} catch {
  Write-Output ('ERROR: ' + (([string]$_.Exception.Message) -replace '[\r\n]+', ' '))
  exit 1
}
