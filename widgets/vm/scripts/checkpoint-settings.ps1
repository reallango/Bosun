# Virtual Machines (Windows): change the checkpoint type and automatic checkpoints of one Hyper-V VM with Set-VM.
# Standard checkpoints include memory; Production checkpoints do not. Disabled is shown by the scan, not set here.
# The Hyper-V fragment (hyperv_snapshots.ps1) is included above this comment by the package.
# ASCII only: PowerShell 5.1 reads a BOM-less .ps1 as ANSI.
$ErrorActionPreference = 'Stop'
$ProgressPreference = 'SilentlyContinue'
$id = $env:BOSUN_PARAM_id
$backend = $env:BOSUN_PARAM_backend
$type = $env:BOSUN_PARAM_checkpoint_type
$auto = $env:BOSUN_PARAM_auto_checkpoints
try {
  if ($id -notmatch '^[0-9a-fA-F-]{36}$') { throw 'invalid VM id' }
  if ($backend -ne 'hyperv') { throw 'checkpoint settings are a Hyper-V feature' }
  if ($type -and $type -notin @('Standard', 'Production', 'ProductionOnly')) { throw 'checkpoint_type must be Standard, Production or ProductionOnly' }
  if ($auto -and $auto -notin @('true', 'false')) { throw 'auto_checkpoints must be true or false' }
  if (-not $type -and -not $auto) { throw 'choose a checkpoint setting to change' }
  $v = Get-VM -Id ([guid]$id) -ErrorAction Stop
  if ($type) { Set-VM -VM $v -CheckpointType $type -ErrorAction Stop }
  if ($auto) { Set-VM -VM $v -AutomaticCheckpointsEnabled ($auto -eq 'true') -ErrorAction Stop }
  $v = Get-VM -Id ([guid]$id) -ErrorAction Stop
  Write-Output ('DONE Checkpoints on ' + [string]$v.Name + ': ' + (HVCheckpointType $v) + ', automatic ' + $(if ($v.AutomaticCheckpointsEnabled) { 'on' } else { 'off' }) + '.')
} catch {
  Write-Output ('ERROR: ' + (([string]$_.Exception.Message) -replace '[\r\n]+', ' '))
  exit 1
}
