# Hyper-V (included by detect.ps1, vms.ps1, control.ps1, display.ps1 and the console scripts). The SSH account must be an Administrator or in the
# "Hyper-V Administrators" group. Only Get-VM takes -Id; the power cmdlets take the VM object (never a name).
function HVDetect {
  $gv = Get-Command Get-VM
  $en = [bool](Get-Service vmms)
  $u = $false; $c = 0; $note = ''
  if ($gv) { try { $l = @(Get-VM -ErrorAction Stop); $u = $true; $c = $l.Count } catch { $note = 'Hyper-V is installed but not reachable' } }
  elseif ($en) { $note = 'Hyper-V is enabled but Get-VM is missing' }
  else { $note = 'Hyper-V is not installed' }
  $ver = if ($en) { [string](Get-Item "$env:SystemRoot\System32\vmms.exe").VersionInfo.ProductVersion } else { '' }
  Add 'hyperv' 'Hyper-V' ([bool]($en -or $gv)) $u $ver $c $note
}

# AutomaticStartAction is Nothing, StartIfRunning or Start (older documentation also writes Always): the row reports the
# real value, not just "on". The words are the ones libvirt uses too: always, if-running, never.
function HVStart($v) {
  switch -Regex ([string]$v.AutomaticStartAction) { '^(Start|Always)$' { 'always' } '^StartIfRunning$' { 'if-running' } default { 'never' } }
}

function HVRow($v) {
  $s = switch -Regex ([string]$v.State) { '^Running$' { 'running' } '^Off$' { 'shut off' } '^Saved' { 'saved' } '^Paused' { 'paused' } default { 'other' } }
  $a = HVStart $v
  $b = 0
  foreach ($d in @(Get-VMHardDiskDrive -VM $v)) { try { $b += (Get-VHD -Path $d.Path).Size } catch {} }
  $os = ''; $k = @($v.KVPItems | Where-Object { $_.Name -eq 'OSName' })
  if ($k.Count) { $os = [string]$k[0].Data }
  $m = if ($v.MemoryAssigned -gt 0) { $v.MemoryAssigned } else { $v.MemoryStartup }
  $up = if ($s -eq 'running') { [int]$v.Uptime.TotalSeconds } else { $null }
  $gb = if ($b -gt 0) { [math]::Round($b / 1GB, 1) } else { 0 }
  $d = @('Hyper-V', "$([int]$v.ProcessorCount) vCPU", "$([int]($m / 1MB)) MiB", "$gb GB")
  if ($null -ne $up) { $d += "up $(FmtUp $up)" }
  $d += "autostart $a"
  if ($os) { $d += $os }
  $consoleNote = if ($s -in @('running', 'paused')) { '' } else { 'Start the VM to open its console' }
  [ordered]@{ backend = 'hyperv'; backend_name = 'Hyper-V'; id = [string]$v.Id; name = [string]$v.Name; state = $s
    vcpus = [int]$v.ProcessorCount; memory_mb = [int]($m / 1MB); disk_gb = $gb; uptime = $up; uptime_text = (FmtUp $up)
    detail_text = ($d -join ' · '); autostart = $a; os = $os; kind = 'vm'; access = ''
    console = 'snapshot'; console_available = $true; console_note = $consoleNote }
}

function HVList($id) {
  if (-not (Get-Command Get-VM -ErrorAction SilentlyContinue)) { Fail $id 'Hyper-V is no longer installed; Rescan to look again'; return }
  try { $list = @(Get-VM -ErrorAction Stop) } catch { Fail $id 'Hyper-V no longer answers for this account; Rescan to look again'; return }
  $n = 0; $r = 0
  foreach ($v in $list) {
    $row = HVRow $v
    $script:vms += $row
    $n += 1
    if ($row.state -eq 'running') { $r += 1; $script:run += $row }
  }
  $script:total += $n; $script:nr += $r
  $script:back += [ordered]@{ id = $id; name = 'Hyper-V'; ok = $true; vm_count = $n; note = '' }
  $script:sum += "Hyper-V $r/$n running"
}

function HVControl($op) {
  $vm = [guid]$env:BOSUN_PARAM_id
  $done = @{
    start = 'Start requested.'; shutdown = 'Shutdown requested. The guest may take a moment to stop.'
    reboot = 'Reboot requested.'; suspend = 'Suspend requested.'; resume = 'Resume requested.'
    destroy = 'The VM was forced off.'; reset = 'Reset requested.'
  }
  $ErrorActionPreference = 'Stop'
  try {
    $v = Get-VM -Id $vm
    if ($op -in @('shutdown', 'reboot')) {
      # A graceful shutdown or reboot needs the guest's shutdown integration service (matched by its id: names are
      # localised). Without it Stop-VM would cut the power, so refuse instead of silently forcing the VM off.
      $ic = Get-VMIntegrationService -VM $v | Where-Object { $_.Id -like '*9F8233AC-BE49-4C79-8EE3-E7E1985B2077*' }
      if (-not $ic -or -not $ic.Enabled -or $ic.PrimaryStatusDescription -ne 'OK') {
        Write-Output 'ERROR: The guest does not answer graceful shutdown requests (Hyper-V integration services are not running in it). Use Force off instead.'
        exit 1
      }
    }
    switch ($op) {
      'start' { Start-VM -VM $v }
      'shutdown' { Stop-VM -VM $v -Force }
      'reboot' { Restart-VM -VM $v -Type Reboot -Force }
      'suspend' { Suspend-VM -VM $v }
      'resume' { Resume-VM -VM $v }
      'destroy' { Stop-VM -VM $v -TurnOff -Force }
      'reset' { Restart-VM -VM $v -Force }
    }
    Write-Output ('DONE ' + $done[$op])
  } catch {
    Write-Output ('ERROR: ' + $_.Exception.Message)
    exit 1
  }
}

# --- Graphical console (snapshot provider) -------------------------------------------------------------------------
# Hyper-V has no VNC. The core asks for a frame and sends input; these helpers use the WMI objects the Hyper-V role
# exposes. Keyboard input works through the emulated keyboard device. The synthetic mouse needs the guest's integration
# services: when they are absent (or the device refuses input with 32775) the caller gets a clear error instead of a
# silent no-op.
function HVConsoleVm($id) {
  if ($id -notmatch '^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$') {
    throw 'invalid VM id'
  }
  $v = Get-VM -Id ([guid]$id) -ErrorAction Stop
  if ($v.State -notin @('Running', 'Paused')) {
    throw "The VM is $($v.State); start it to open the console."
  }
  return $v
}

function HVConsoleVideoHead($vm, $id) {
  $head = Get-CimInstance -Namespace 'root\virtualization\v2' -ClassName Msvm_VideoHead -Filter "SystemName='$id'" -ErrorAction SilentlyContinue | Select-Object -First 1
  if ($head) { return $head }
  $controller = Get-CimAssociatedInstance -InputObject $vm -ResultClassName Msvm_VideoController -ErrorAction SilentlyContinue | Select-Object -First 1
  if ($controller) {
    $head = Get-CimAssociatedInstance -InputObject $controller -ResultClassName Msvm_VideoHead -ErrorAction SilentlyContinue | Select-Object -First 1
  }
  return $head
}

function HVConsoleKeyboard($id) {
  $k = Get-CimInstance -Namespace 'root\virtualization\v2' -ClassName Msvm_Keyboard -Filter "SystemName='$id'" -ErrorAction SilentlyContinue | Select-Object -First 1
  if (-not $k) {
    $vm = Get-CimInstance -Namespace 'root\virtualization\v2' -ClassName Msvm_ComputerSystem -Filter "Name='$id'" -ErrorAction SilentlyContinue | Select-Object -First 1
    if ($vm) {
      $k = Get-CimAssociatedInstance -InputObject $vm -ResultClassName Msvm_Keyboard -ErrorAction SilentlyContinue | Select-Object -First 1
    }
  }
  if (-not $k) { throw 'The VM has no keyboard device; is it running?' }
  return $k
}

function HVConsoleMouse($id) {
  $m = Get-CimInstance -Namespace 'root\virtualization\v2' -ClassName Msvm_SyntheticMouse -Filter "SystemName='$id'" -ErrorAction SilentlyContinue | Select-Object -First 1
  if (-not $m) {
    $vm = Get-CimInstance -Namespace 'root\virtualization\v2' -ClassName Msvm_ComputerSystem -Filter "Name='$id'" -ErrorAction SilentlyContinue | Select-Object -First 1
    if ($vm) {
      $m = Get-CimAssociatedInstance -InputObject $vm -ResultClassName Msvm_SyntheticMouse -ErrorAction SilentlyContinue | Select-Object -First 1
    }
  }
  if (-not $m) { throw 'mouse input needs Hyper-V integration services in the guest' }
  return $m
}

function HVConsoleInvoke($obj, $method, $arguments, $mouse) {
  $result = Invoke-CimMethod -InputObject $obj -MethodName $method -Arguments $arguments -ErrorAction Stop
  $code = [int]$result.ReturnValue
  if ($code -eq 32775 -and $mouse) { throw 'mouse input needs Hyper-V integration services in the guest' }
  if ($code -ne 0 -and $code -ne 4096) { throw "Hyper-V $method failed (code $code)" }
}

function HVConsoleScreenshot($id, $width) {
  $v = HVConsoleVm $id
  $vm = Get-CimInstance -Namespace 'root\virtualization\v2' -ClassName Msvm_ComputerSystem -Filter "Name='$id'" -ErrorAction Stop | Select-Object -First 1
  $head = HVConsoleVideoHead $vm $id
  $nativeW = if ($head) { [int]$head.CurrentHorizontalResolution } else { 0 }
  $nativeH = if ($head) { [int]$head.CurrentVerticalResolution } else { 0 }
  if ($nativeW -le 0 -or $nativeH -le 0) { $nativeW = 1024; $nativeH = 768 }
  $w = $nativeW
  $h = $nativeH
  $cap = 1280
  if ($w -gt $cap) {
    $h = [int][math]::Round($h * $cap / $w)
    $w = $cap
  }
  # The frame travels as base64 in the script's stdout (core caps that at 4 MiB): keep the raw image below ~1.5 MP.
  $maxPixels = 1500000
  if ($w * $h -gt $maxPixels) {
    $scale = [math]::Sqrt($maxPixels / ($w * $h))
    $w = [int][math]::Max(1, [math]::Floor($w * $scale))
    $h = [int][math]::Max(1, [math]::Floor($h * $scale))
  }
  if ($width -gt 0 -and $width -lt $w) {
    $h = [int][math]::Max(1, [math]::Round($h * $width / $w))
    $w = $width
  }
  $service = Get-CimInstance -Namespace 'root\virtualization\v2' -ClassName Msvm_VirtualSystemManagementService -ErrorAction Stop | Select-Object -First 1
  $summary = Get-CimInstance -Namespace 'root\virtualization\v2' -ClassName Msvm_SummaryInformation -Filter "Name='$id'" -ErrorAction SilentlyContinue | Select-Object -First 1
  $setting = Get-CimAssociatedInstance -InputObject $vm -ResultClassName Msvm_VirtualSystemSettingData -ErrorAction SilentlyContinue |
    Where-Object { [string]$_.VirtualSystemType -match 'Realized' } | Select-Object -First 1
  # The method wants the VM's setting data (the Realized one for a running VM); the others are fallbacks for hosts
  # whose association data differs.
  $targets = @($setting, $summary, $vm) | Where-Object { $_ }
  $image = $null
  $code = 0
  foreach ($target in $targets) {
    for ($attempt = 0; $attempt -lt 5 -and -not $image; $attempt++) {
      $result = Invoke-CimMethod -InputObject $service -MethodName GetVirtualSystemThumbnailImage -Arguments @{
        TargetSystem = $target; WidthPixels = [uint16]$w; HeightPixels = [uint16]$h
      } -ErrorAction Stop
      $code = [int]$result.ReturnValue
      if ($code -eq 0 -and $result.ImageData) { $image = [byte[]]$result.ImageData; break }
      # 32775: the video device is not ready while the guest starts. 4096: the provider started a job.
      if ($code -eq 32775 -or $code -eq 4096) { Start-Sleep -Milliseconds 500; continue }
      break
    }
    if ($image) { break }
  }
  if (-not $image) {
    throw "Hyper-V did not return a thumbnail (code $code); the VM may still be starting. Try again in a moment."
  }
  if ($image.Length -ne ($w * $h * 2)) {
    throw "Hyper-V returned $($image.Length) bytes for ${w}x${h} RGB565; expected $($w * $h * 2)."
  }
  return [ordered]@{ width = $w; height = $h; screen_width = $nativeW; screen_height = $nativeH; data = $image }
}

function HVConsoleInput($id, $action, $x, $y, $button, $double, $dy, $text, $keys, $vk, $down, $events) {
  $v = HVConsoleVm $id
  if ($v.State -eq 'Paused') { throw 'The VM is paused; resume it before sending input.' }
  switch ($action) {
    'type' {
      if (-not $text) { throw 'text is required' }
      $kbd = HVConsoleKeyboard $id
      HVConsoleInvoke $kbd 'TypeText' @{ text = $text } $false
      return 'DONE Typed text.'
    }
    'keyseq' {
      $list = @($events | ConvertFrom-Json)
      if (-not $list.Count) { throw 'events is empty' }
      $kbd = HVConsoleKeyboard $id
      foreach ($e in $list) {
        $code = [int]$e.vk
        if ($code -lt 1 -or $code -gt 255) { throw "invalid virtual-key code: $code" }
        if ([bool]$e.down) { HVConsoleInvoke $kbd 'PressKey' @{ keyCode = [uint32]$code } $false }
        else { HVConsoleInvoke $kbd 'ReleaseKey' @{ keyCode = [uint32]$code } $false }
      }
      return 'DONE Pressed keys.'
    }
    'vk' {
      $code = [int]$vk
      if ($code -lt 1 -or $code -gt 255) { throw 'invalid virtual-key code' }
      $kbd = HVConsoleKeyboard $id
      if ($down -eq 'true') { HVConsoleInvoke $kbd 'PressKey' @{ keyCode = [uint32]$code } $false }
      else { HVConsoleInvoke $kbd 'ReleaseKey' @{ keyCode = [uint32]$code } $false }
      return 'DONE Key event.'
    }
    'ctrl-alt-del' {
      $kbd = HVConsoleKeyboard $id
      HVConsoleInvoke $kbd 'TypeCtrlAltDel' @{} $false
      return 'DONE Sent Ctrl+Alt+Del.'
    }
    { $_ -in @('click', 'move', 'scroll') } {
      $mouse = HVConsoleMouse $id
      HVConsoleInvoke $mouse 'SetAbsolutePosition' @{ horizontalPosition = [int]$x; verticalPosition = [int]$y } $true
      if ($action -eq 'move') { return 'DONE Moved the pointer.' }
      if ($action -eq 'scroll') {
        $delta = [int]$dy
        if ($delta -ne 0) { HVConsoleInvoke $mouse 'SetScrollPosition' @{ scrollPositionDelta = [int](-$delta) } $true }
        return 'DONE Scrolled.'
      }
      $index = switch ($button) { 'right' { 2 } 'middle' { 4 } default { 1 } }
      HVConsoleInvoke $mouse 'ClickButton' @{ buttonIndex = [uint32]$index } $true
      if ($double -eq 'true') {
        Start-Sleep -Milliseconds 60
        HVConsoleInvoke $mouse 'ClickButton' @{ buttonIndex = [uint32]$index } $true
      }
      return 'DONE Clicked.'
    }
    default { throw "unknown input action: $action" }
  }
}
