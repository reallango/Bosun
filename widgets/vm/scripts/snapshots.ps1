# Virtual Machines (Windows): the checkpoints of one Hyper-V VM, or of every VM, as one JSON object. Read-only; the
# same row shape as the Linux snapshots.sh. `state` is empty because Hyper-V does not keep the VM state of a checkpoint.
# The Hyper-V fragment (hyperv_snapshots.ps1) is included above this comment by the package.
# ASCII only: PowerShell 5.1 reads a BOM-less .ps1 as ANSI.
$ErrorActionPreference = 'SilentlyContinue'
$ProgressPreference = 'SilentlyContinue'
$backend = $env:BOSUN_PARAM_backend
$id = $env:BOSUN_PARAM_id
$note = ''
$vm = $null
$vms = @()
$rows = @()
if ($backend -and $backend -ne 'hyperv') {
  $note = 'Hyper-V snapshots are listed by the Windows agent.'
} else {
  try {
    if ($id) {
      $v = Get-VM -Id ([guid]$id) -ErrorAction Stop
      $vm = HVSnapVmMeta $v
      $rows = @(HVSnapRows $v)
      $vms = @($vm)
    } else {
      foreach ($v in @(Get-VM -ErrorAction Stop)) {
        $vms += HVSnapVmMeta $v
        $rows += @(HVSnapRows $v)
      }
    }
  } catch {
    $note = 'Hyper-V is not installed or this account cannot manage it.'
    $vm = $null
    $vms = @()
    $rows = @()
  }
}
[ordered]@{
  checked_at = (Get-Date).ToUniversalTime().ToString('s') + 'Z'; backend = 'hyperv'
  vm = $vm; vms = @($vms); rows = @($rows); note = $note
} | ConvertTo-Json -Depth 6 -Compress
