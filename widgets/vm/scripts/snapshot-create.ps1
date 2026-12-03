# Virtual Machines (Windows): take a Hyper-V checkpoint of one VM. A Production checkpoint has no memory state; the
# DONE line says so. Bosun records the checkpoint id in its per-VM list, and keep_last removes only those oldest
# checkpoints, never one Bosun did not create. Notes carries the description where the host allows setting it.
# The Hyper-V fragment (hyperv_snapshots.ps1) is included above this comment by the package.
# ASCII only: PowerShell 5.1 reads a BOM-less .ps1 as ANSI.
$ErrorActionPreference = 'Stop'
$ProgressPreference = 'SilentlyContinue'
$id = $env:BOSUN_PARAM_id
$backend = $env:BOSUN_PARAM_backend
$name = $env:BOSUN_PARAM_name
$description = $env:BOSUN_PARAM_description
$memory = $env:BOSUN_PARAM_memory
$keep = $env:BOSUN_PARAM_keep_last
try {
  if ($id -notmatch '^[0-9a-fA-F-]{36}$') { throw 'invalid VM id' }
  if ($backend -ne 'hyperv') { throw 'this VM is not managed by Hyper-V' }
  if ($memory -and $memory -notin @('true', 'false')) { throw 'memory must be true or false' }
  if ($keep -and $keep -notmatch '^([1-9]|[1-4][0-9]|50)$') { throw 'keep_last must be 1-50, or empty to keep every snapshot' }
  if (-not $name) { $name = 'bosun-' + (Get-Date).ToString('yyyyMMdd-HHmmss') }
  if ($name -notmatch '^[A-Za-z0-9][A-Za-z0-9._ -]{0,99}$') { throw 'the snapshot name may use letters, digits, dots, dashes, underscores and spaces' }
  $v = Get-VM -Id ([guid]$id) -ErrorAction Stop
  $type = HVCheckpointType $v
  if ($type -eq 'Disabled') { throw 'Checkpoints are disabled for this VM; enable them in Checkpoint settings first.' }
  if ($name -and @(Get-VMSnapshot -VM $v -Name $name -ErrorAction SilentlyContinue).Count) { throw ('a checkpoint named ' + $name + ' already exists on this VM') }
  Checkpoint-VM -VM $v -SnapshotName $name -ErrorAction Stop
  $snap = HVSnapFind $v $name
  if (-not $snap) { throw 'Hyper-V created no checkpoint with that name' }
  HVSnapMarkerAdd ([string]$v.Id) ([string]$snap.Id) | Out-Null
  $marker = 'bosun: ' + ([string]$description)
  HVSnapSetNotes $v $snap $marker | Out-Null
  $note = ''
  if ($memory -eq 'true' -and $type -ne 'Standard') { $note = ' Production checkpoints do not include memory state.' }
  if ($memory -eq 'true' -and $type -eq 'Standard') { $note = ' The checkpoint includes memory state.' }
  if ($keep) {
    $ids = @(HVSnapMarkerRead ([string]$v.Id))
    while ($ids.Count -gt [int]$keep) {
      $victim = $null
      foreach ($sid in $ids) {
        $s = @(Get-VMSnapshot -VM $v -ErrorAction SilentlyContinue | Where-Object { [string]$_.Id -eq [string]$sid } | Select-Object -First 1)
        if (-not $s.Count) { continue }
        if (@(Get-VMSnapshot -ChildOf $s[0] -ErrorAction SilentlyContinue).Count) { continue }
        $victim = $s[0]
        break
      }
      if (-not $victim) { $note += ' Could not prune older checkpoints: one has a child checkpoint Bosun did not create.'; break }
      try { Remove-VMSnapshot -VMSnapshot $victim -Confirm:$false -ErrorAction Stop } catch { $note += ' Could not prune an older checkpoint.'; break }
      $ids = @($ids | Where-Object { [string]$_ -ne [string]$victim.Id })
      HVSnapMarkerWrite ([string]$v.Id) $ids
    }
  }
  Write-Output ('DONE Snapshot ' + $name + ' created (' + $type + ').' + $note)
} catch {
  Write-Output ('ERROR: ' + (([string]$_.Exception.Message) -replace '[\r\n]+', ' '))
  exit 1
}
