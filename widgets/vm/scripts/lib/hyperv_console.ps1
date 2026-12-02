# Hyper-V graphical console (included by display.ps1, console-screenshot.ps1 and console-input.ps1). Hyper-V has no
# VNC: core asks for a frame and sends input. These helpers use the WMI objects the Hyper-V role exposes. Keyboard input
# works through the emulated keyboard device. The synthetic mouse needs the guest's integration services: when they are
# absent (or the VM is in firmware before the guest driver) the caller gets a clear error instead of a silent no-op.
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
  $head = Get-CimInstance -Namespace 'root\virtualization\v2' -ClassName Msvm_VideoHead -Filter "SystemName='$id'" -ErrorAction SilentlyContinue | Sort-Object { $_.EnabledState -ne 2 } | Select-Object -First 1
  if ($head) { return $head }
  $controller = Get-CimAssociatedInstance -InputObject $vm -ResultClassName Msvm_VideoController -ErrorAction SilentlyContinue | Select-Object -First 1
  if ($controller) {
    $head = Get-CimAssociatedInstance -InputObject $controller -ResultClassName Msvm_VideoHead -ErrorAction SilentlyContinue | Sort-Object { $_.EnabledState -ne 2 } | Select-Object -First 1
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
  if ($mouse -and ($code -eq 32768 -or $code -eq 32775)) {
    throw 'The mouse is not available yet (the VM is in firmware or its OS has not loaded Hyper-V''s mouse driver). Use the keyboard (e.g. Enter, Tab) for now.'
  }
  if ($code -ne 0 -and $code -ne 4096) { throw "Hyper-V $method failed (code $code)" }
}

function HVConsoleKeyInvoke($kbd, $method, $arguments, $retryGeneric = $true) {
  # 32775 means the VM is still restarting. The firmware screen can also throw a CIM "Generic failure" for a key;
  # retry that too, but let TypeCtrlAltDel handle its own Generic failure (the reset is still sent).
  for ($attempt = 0; $attempt -lt 4; $attempt++) {
    try {
      HVConsoleInvoke $kbd $method $arguments $false
      return
    } catch {
      $message = $_.Exception.Message
      $retry = ($message -match '32775') -or ($retryGeneric -and $message -match 'Generic failure')
      if (-not $retry) { throw }
      if ($attempt -eq 3) { throw 'The VM is restarting; try again in a moment.' }
      Start-Sleep -Milliseconds 300
    }
  }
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
  # GetVirtualSystemThumbnailImage prefixes the pixels with a 4-byte big-endian total length on Server 2025.
  if ($image.Length -eq ($w * $h * 2 + 4)) {
    $pixels = New-Object byte[] ($w * $h * 2)
    [Array]::Copy($image, 4, $pixels, 0, $pixels.Length)
    $image = $pixels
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
    'keyseq' {
      $list = @((ConvertFrom-Json $events) | ForEach-Object { $_ })
      if (-not $list.Count) { throw 'events is empty' }
      $kbd = HVConsoleKeyboard $id
      foreach ($e in $list) {
        $code = [int]$e.vk
        if ($code -lt 1 -or $code -gt 255) { throw "invalid virtual-key code: $code" }
        if ([bool]$e.down) { HVConsoleKeyInvoke $kbd 'PressKey' @{ KeyCode = [uint32]$code } }
        else { HVConsoleKeyInvoke $kbd 'ReleaseKey' @{ KeyCode = [uint32]$code } }
      }
      return 'DONE Pressed keys.'
    }
    'vk' {
      $code = [int]$vk
      if ($code -lt 1 -or $code -gt 255) { throw 'invalid virtual-key code' }
      $kbd = HVConsoleKeyboard $id
      if ($down -eq 'true') { HVConsoleKeyInvoke $kbd 'PressKey' @{ KeyCode = [uint32]$code } }
      else { HVConsoleKeyInvoke $kbd 'ReleaseKey' @{ KeyCode = [uint32]$code } }
      return 'DONE Key event.'
    }
    'ctrl-alt-del' {
      $kbd = HVConsoleKeyboard $id
      try {
        HVConsoleKeyInvoke $kbd 'TypeCtrlAltDel' @{} $false
      } catch {
        # Hyper-V reports a CIM "Generic failure" on the firmware screen even though the reset is sent.
        if ($_.Exception.Message -match 'Generic failure') { return 'DONE Ctrl+Alt+Del sent; the firmware may restart the VM.' }
        throw
      }
      return 'DONE Sent Ctrl+Alt+Del.'
    }
    { $_ -in @('click', 'move', 'scroll') } {
      $mouse = HVConsoleMouse $id
      HVConsoleInvoke $mouse 'SetAbsolutePosition' @{ HorizontalPosition = [int]$x; VerticalPosition = [int]$y } $true
      if ($action -eq 'move') { return 'DONE Moved the pointer.' }
      if ($action -eq 'scroll') {
        $delta = [int]$dy
        # SetScrollPosition takes Windows wheel units (WHEEL_DELTA = 120 per notch), not notches.
        if ($delta -ne 0) { HVConsoleInvoke $mouse 'SetScrollPosition' @{ ScrollPositionDelta = [int](-$delta * 120) } $true }
        return 'DONE Scrolled.'
      }
      $index = switch ($button) { 'right' { 2 } 'middle' { 4 } default { 1 } }
      HVConsoleInvoke $mouse 'ClickButton' @{ ButtonIndex = [uint32]$index } $true
      if ($double -eq 'true') {
        Start-Sleep -Milliseconds 60
        HVConsoleInvoke $mouse 'ClickButton' @{ ButtonIndex = [uint32]$index } $true
      }
      return 'DONE Clicked.'
    }
    default { throw "unknown input action: $action" }
  }
}
