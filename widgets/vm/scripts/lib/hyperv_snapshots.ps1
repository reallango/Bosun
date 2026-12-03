# Hyper-V (snapshots/checkpoints; included by snapshots.ps1 and the snapshot-*.ps1 scripts). The SSH account must be an
# Administrator or in the "Hyper-V Administrators" group. Only Get-VM takes -Id; the checkpoint cmdlets take the VM
# object. Bosun marks the checkpoints it creates in a small per-VM list under ProgramData, so retention can never touch
# a checkpoint Bosun did not create; Notes is filled in where the host lets us set it.
# ASCII only: PowerShell 5.1 reads a BOM-less .ps1 as ANSI.

function HVState($v) {
  switch -Regex ([string]$v.State) {
    '^Running$' { 'running' }
    '^Off$' { 'shut off' }
    '^Saved' { 'saved' }
    '^Paused' { 'paused' }
    default { 'other' }
  }
}

function HVCheckpointType($v) {
  $t = [string]$v.CheckpointType
  if ($t) { $t } else { 'Unknown' }
}

function HVSnapFormatTime($t) {
  if ($null -eq $t) { return '' }
  try { return ([datetime]$t).ToUniversalTime().ToString('yyyy-MM-ddTHH:mm:ssZ') } catch { return '' }
}

function HVSnapNotesText($s) {
  $n = [string]$s.Notes
  if ($n -like 'bosun: *') { return $n.Substring(7) }
  if ($n -eq 'bosun:') { return '' }
  return $n
}

function HVSnapMarkerFile($vmId) {
  $base = [string]$env:ProgramData
  if (-not $base) { $base = 'C:\ProgramData' }
  return (Join-Path (Join-Path $base 'Bosun\vm-snapshots') ([string]$vmId + '.txt'))
}

function HVSnapMarkerRead($vmId) {
  $f = HVSnapMarkerFile $vmId
  if (Test-Path -LiteralPath $f) { return @(Get-Content -LiteralPath $f -ErrorAction SilentlyContinue) }
  return @()
}

function HVSnapMarkerWrite($vmId, $ids) {
  $f = HVSnapMarkerFile $vmId
  $dir = Split-Path -Parent $f
  if (-not (Test-Path -LiteralPath $dir)) { New-Item -ItemType Directory -Path $dir -Force | Out-Null }
  $clean = @($ids | Where-Object { $_ } | ForEach-Object { [string]$_ } | Sort-Object -Unique)
  if ($clean.Count -eq 0) { Remove-Item -LiteralPath $f -Force -ErrorAction SilentlyContinue }
  else { Set-Content -LiteralPath $f -Value $clean -Encoding ASCII }
}

function HVSnapMarkerAdd($vmId, $snapId) {
  $ids = @(HVSnapMarkerRead $vmId)
  $ids += [string]$snapId
  HVSnapMarkerWrite $vmId $ids
}

function HVSnapMarkerRemove($vmId, $snapId) {
  $ids = @(HVSnapMarkerRead $vmId | Where-Object { [string]$_ -ne [string]$snapId })
  HVSnapMarkerWrite $vmId $ids
}

function HVSnapIsBosun($s, $vmId) {
  $id = [string]$s.Id
  foreach ($m in @(HVSnapMarkerRead $vmId)) { if ([string]$m -eq $id) { return $true } }
  if (([string]$s.Notes) -like 'bosun:*') { return $true }
  return $false
}

function HVSnapState($s) {
  switch -Regex ([string]$s.State) {
    '^Running$' { 'running' }
    '^Off$' { 'off' }
    '^Paused$' { 'paused' }
    '^Saved' { 'saved' }
    default { '' }
  }
}

function HVSnapHasMemory($s, $vmState) {
  # Standard checkpoints of a running or paused VM carry memory. A Standard checkpoint taken while the VM was Off has
  # no memory state, even though the type is Standard; use the snapshot's own state when the host reports it, and the
  # VM state right after a create when the snapshot object does not carry one.
  if ([string]$s.SnapshotType -ne 'Standard') { return $false }
  $state = [string]$s.State
  if (-not $state) { $state = [string]$vmState }
  if ($state -and $state -match '^Off$') { return $false }
  return $true
}

function HVSnapIsCurrent($s, $v) {
  if ($s.PSObject.Properties.Name -contains 'IsCurrentSnapshot') { return [bool]$s.IsCurrentSnapshot }
  if ($v.ParentSnapshotId) { return ([string]$v.ParentSnapshotId -eq [string]$s.Id) }
  return $false
}

function HVSnapParentName($s, $v) {
  if (-not $s.ParentSnapshotId) { return '' }
  $p = @(Get-VMSnapshot -VM $v -ErrorAction SilentlyContinue |
    Where-Object { [string]$_.Id -eq [string]$s.ParentSnapshotId } | Select-Object -First 1)
  if ($p.Count) { return [string]$p[0].Name }
  if ($s.ParentSnapshotName) { return [string]$s.ParentSnapshotName }
  return ''
}

# Best effort: Hyper-V has no Set-VMSnapshot; the notes live in the snapshot's CIM setting data.
function HVSnapSetNotes($v, $s, $notes) {
  try {
    $q = "Select * From Msvm_ComputerSystem Where ElementName='" + ([string]$v.Name).Replace("'", "''") + "'"
    $cimVm = Get-CimInstance -Namespace 'root\virtualization\v2' -Query $q -ErrorAction Stop
    $setting = @($cimVm | Get-CimAssociatedInstance -ResultClassName Msvm_VirtualSystemSettingData -Association Msvm_SnapshotOfVirtualSystem -ErrorAction Stop |
      Where-Object { $_.ElementName -eq [string]$s.Name } | Select-Object -First 1)
    if (-not $setting.Count) { return $false }
    $setting[0].Notes = @($notes)
    $serializer = [Microsoft.Management.Infrastructure.Serialization.CimSerializer]::Create()
    $bytes = $serializer.Serialize($setting[0], [Microsoft.Management.Infrastructure.Serialization.InstanceSerializationOptions]::None)
    $str = [Text.Encoding]::Unicode.GetString($bytes)
    $service = Get-CimInstance -Namespace 'root\virtualization\v2' -ClassName Msvm_VirtualSystemManagementService -ErrorAction Stop
    $r = $service | Invoke-CimMethod -MethodName ModifySystemSettings -Arguments @{ SystemSettings = $str } -ErrorAction Stop
    return ($r.ReturnValue -eq 0 -or $r.ReturnValue -eq 4096)
  } catch {
    return $false
  }
}

function HVSnapFind($v, $name) {
  # Do not use Get-VMSnapshot -Name here: the name filter and a stale VM object have both been seen to return nothing
  # right after Checkpoint-VM. Read the VM's checkpoints and match the name exactly instead.
  $all = @(Get-VMSnapshot -VM $v -ErrorAction SilentlyContinue | Where-Object { [string]$_.Name -eq [string]$name } | Sort-Object CreationTime)
  if ($all.Count) { return $all[$all.Count - 1] }
  return $null
}

function HVSnapVmMeta($v) {
  $snaps = @(Get-VMSnapshot -VM $v -ErrorAction SilentlyContinue)
  $cur = ''
  $current = @($snaps | Where-Object { HVSnapIsCurrent $_ $v } | Select-Object -First 1)
  if ($current.Count) { $cur = [string]$current[0].Name }
  elseif ($v.ParentSnapshotId) {
    $parent = @($snaps | Where-Object { [string]$_.Id -eq [string]$v.ParentSnapshotId } | Select-Object -First 1)
    if ($parent.Count) { $cur = [string]$parent[0].Name }
  } elseif ($v.ParentSnapshot) { $cur = [string]$v.ParentSnapshot.Name }
  $auto = $null
  try { $auto = [bool]$v.AutomaticCheckpointsEnabled } catch {}
  $autoText = if ($null -eq $auto) { '' } elseif ($auto) { 'On' } else { 'Off' }
  return [ordered]@{
    backend = 'hyperv'; id = [string]$v.Id; name = [string]$v.Name; state = (HVState $v)
    snapshot_count = $snaps.Count; current_snapshot = $cur
    checkpoint_type = (HVCheckpointType $v); auto_checkpoints = $auto; auto_checkpoints_text = $autoText
  }
}

function HVSnapRows($v) {
  $out = @()
  foreach ($s in @(Get-VMSnapshot -VM $v -ErrorAction SilentlyContinue | Sort-Object CreationTime)) {
    $cur = HVSnapIsCurrent $s $v
    $mem = HVSnapHasMemory $s
    $bosun = HVSnapIsBosun $s ([string]$v.Id)
    $out += [ordered]@{
      backend = 'hyperv'; access = ''; vm_id = [string]$v.Id; vm_name = [string]$v.Name; vm_state = (HVState $v)
      name = [string]$s.Name; id = [string]$s.Id; description = (HVSnapNotesText $s)
      created_at = (HVSnapFormatTime $s.CreationTime); parent = (HVSnapParentName $s $v)
      is_current = $cur; has_memory = $mem; state = (HVSnapState $s); kind = [string]$s.SnapshotType
      size_gb = $null; created_by_bosun = $bosun; revertible = $true; revert_text = 'Yes'
      current_text = $(if ($cur) { 'current' } else { '' }); memory_text = $(if ($mem) { 'memory' } else { '' })
      created_by_text = $(if ($bosun) { 'Bosun' } else { '' })
      checkpoint_type = (HVCheckpointType $v); auto_checkpoints = [bool]$v.AutomaticCheckpointsEnabled
    }
  }
  return @($out)
}

function HVSnapFail($msg) {
  Write-Output ('ERROR: ' + (([string]$msg) -replace '[\r\n]+', ' '))
  exit 1
}
