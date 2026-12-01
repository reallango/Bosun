# VirtualBox on Windows (included by detect.ps1, vms.ps1 and control.ps1). VBoxManage only sees the VMs of the account
# that runs it, so these are the SSH user's VMs (CfgFile points into that profile). The silent installer does not put
# VBoxManage.exe on PATH: it lives under Program Files, and the installer's machine-wide VBOX_MSI_INSTALL_PATH names it.
function VBoxFind {
  $c = @("$env:VBOX_MSI_INSTALL_PATH\VBoxManage.exe", "$env:ProgramFiles\Oracle\VirtualBox\VBoxManage.exe", "${env:ProgramFiles(x86)}\Oracle\VirtualBox\VBoxManage.exe")
  foreach ($p in $c) { if ($p -and (Test-Path $p)) { return $p } }
  $g = Get-Command VBoxManage.exe
  if ($g) { return $g.Source }
}

function VBoxDetect {
  $vb = VBoxFind
  if (-not $vb) { Add 'virtualbox' 'VirtualBox' $false $false '' 0 'VirtualBox (VBoxManage) is not installed'; return }
  $ver = ''; $c = 0; $u = $false
  try { $ver = [string](& $vb --version | Select-Object -First 1); $l = @(& $vb list vms); if ($LASTEXITCODE -eq 0) { $u = $true; $c = @($l | Where-Object { $_ }).Count } } catch {}
  $note = if ($u) { "VirtualBox VMs belong to the account Bosun logs in as ($env:USERNAME)" } else { 'VirtualBox is installed but this account cannot list its VMs' }
  Add 'virtualbox' 'VirtualBox' $true $u $ver $c $note
}

# `showvminfo --machinereadable` as a table: only "key=value" lines are read (some lines are malformed), one pair of
# surrounding quotes is removed and `\\` becomes `\`.
function VBoxInfo($text) {
  $i = @{}
  foreach ($x in $text) {
    if ($x -match '^([A-Za-z0-9_.-]+)=(.*)$') {
      $k = $Matches[1]; $v = $Matches[2]
      if ($v.Length -ge 2 -and $v.StartsWith('"') -and $v.EndsWith('"')) { $v = $v.Substring(1, $v.Length - 2) }
      $i[$k] = $v -replace '\\\\', '\'
    }
  }
  $i
}

function VBoxRow($name, $uuid, $info, $vb) {
  $s = switch -Regex ([string]$info['VMState']) {
    '^running$' { 'running' } '^paused$' { 'paused' } '^saved$' { 'saved' } '^poweroff$' { 'shut off' } default { 'other' }
  }
  $cpu = [int]$info['cpus']; $mem = [int]$info['memory']
  # VMStateChangeTime is UTC without a Z and with 9 fractional digits, which [datetime]::Parse rejects.
  $up = $null
  if ($s -eq 'running' -and $info['VMStateChangeTime']) {
    try { $up = [int]([datetime]::UtcNow - [datetime]::ParseExact(($info['VMStateChangeTime'] -replace '\.\d+', ''), 'yyyy-MM-ddTHH:mm:ss', $null)).TotalSeconds } catch {}
    if ($up -lt 0) { $up = $null }
  }
  $mib = 0
  foreach ($k in @($info.Keys)) {
    if ($k -notmatch '^[A-Za-z0-9]+-\d+-\d+$') { continue }
    $cap = & $vb showhdinfo $info[$k] 2>$null | Select-String -Pattern '^Capacity:\s+(\d+) MBytes'
    if ($cap) { $mib += [int]$cap.Matches[0].Groups[1].Value }
  }
  $gb = if ($mib -gt 0) { [math]::Round($mib / 1024, 1) } else { $null }
  $a = switch -Regex ([string]$info['autostart-enabled']) { '^on$' { 'always' } '^off$' { 'never' } default { $null } }
  $os = ([string]$info['ostype']) -replace '_', ' '
  $d = @('VirtualBox', "$cpu vCPU", "$mem MiB")
  if ($null -ne $gb) { $d += "$gb GB" }
  if ($null -ne $up) { $d += "up $(FmtUp $up)" }
  if ($a) { $d += "autostart $a" }
  if ($os) { $d += $os }
  [ordered]@{ backend = 'virtualbox'; backend_name = 'VirtualBox'; id = $uuid; name = $name; state = $s
    vcpus = $cpu; memory_mb = $mem; disk_gb = $gb; uptime = $up; uptime_text = (FmtUp $up); detail_text = ($d -join ' · ')
    autostart = $a; os = $os; kind = 'vm'; access = '' }
}

function VBoxList($id) {
  $vb = VBoxFind
  if (-not $vb) { Fail $id 'VirtualBox (VBoxManage) is no longer installed; Rescan to look again'; return }
  $defs = @(& $vb list vms)
  if ($LASTEXITCODE -ne 0) { Fail $id 'VirtualBox no longer answers for this account; Rescan to look again'; return }
  $running = (@(& $vb list runningvms) -join ' ')
  $n = 0; $r = 0
  foreach ($l in $defs) {
    # `"name" {uuid}`: names may contain spaces and quotes, so the UUID at the end anchors the parse.
    if ($l -notmatch '^"(.*)" \{([0-9a-fA-F-]{36})\}$') { continue }
    $name = $Matches[1]; $uuid = $Matches[2]
    $info = VBoxInfo @(& $vb showvminfo $uuid --machinereadable)
    # showvminfo is the authority on the state; the running list is the fallback when it is unreadable.
    if (-not $info['VMState']) { $info['VMState'] = if ($running -match [regex]::Escape($uuid)) { 'running' } else { 'poweroff' } }
    $row = VBoxRow $name $uuid $info $vb
    $script:vms += $row
    $n += 1
    if ($row.state -eq 'running') { $r += 1; $script:run += $row }
  }
  $script:total += $n; $script:nr += $r
  $script:back += [ordered]@{ id = $id; name = 'VirtualBox'; ok = $true; vm_count = $n; note = "VMs of $env:USERNAME" }
  $script:sum += "VirtualBox $r/$n running"
}

function VBoxControl($op) {
  # Asked before anything else: a graceful reboot is a capability this backend does not have.
  if ($op -eq 'reboot') { Write-Output 'ERROR: a graceful reboot is not supported by VirtualBox, use Reset'; exit 1 }
  $vb = VBoxFind
  if (-not $vb) { Write-Output 'ERROR: VirtualBox (VBoxManage) is not installed'; exit 1 }
  $uuid = $env:BOSUN_PARAM_id
  $done = @{ start = 'Start requested.'; shutdown = 'Shutdown requested. The guest may take a moment to stop.'
    suspend = 'Suspend requested.'; resume = 'Resume requested.'; destroy = 'The VM was forced off.'; reset = 'Reset requested.' }
  $arg = switch ($op) {
    'start' { @('startvm', $uuid, '--type', 'headless') }
    'shutdown' { @('controlvm', $uuid, 'acpipowerbutton') }
    'suspend' { @('controlvm', $uuid, 'pause') }
    'resume' { @('controlvm', $uuid, 'resume') }
    'destroy' { @('controlvm', $uuid, 'poweroff') }
    'reset' { @('controlvm', $uuid, 'reset') }
  }
  $out = & $vb $arg 2>&1
  if ($LASTEXITCODE -ne 0) { Write-Output ('ERROR: ' + (@($out) | Select-Object -Last 1)); exit 1 }
  Write-Output ('DONE ' + $done[$op])
}
