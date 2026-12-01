# Virtual Machines (Windows): installs Hyper-V. Windows Server installs the role with Install-WindowsFeature, a
# Pro/Enterprise/Education client enables Microsoft-Hyper-V-All with Enable-WindowsOptionalFeature. Windows Home is
# refused. The feature install can take longer than an SSH session lives (OpenSSH kills child processes), so it runs as a
# one-off scheduled task under SYSTEM and this script follows its result file. A restart is never started here: the job
# ends with "Restart required" and the widget offers the power action. At the end the host is scanned again, so the
# install action stores a fresh result.
# ASCII only: PowerShell 5.1 reads a BOM-less .ps1 as ANSI.
# The Hyper-V and scan fragments (hyperv.ps1, scan.ps1) are included above this comment by the package.
$ErrorActionPreference = 'Stop'
$ProgressPreference = 'SilentlyContinue'
function Step($m) { Write-Output ('[step] ' + $m) }
try {
  $doc = ScanHost
  $hv = @($doc.backends | Where-Object { $_.id -eq 'hyperv' })[0]
  if ($hv -and $hv.usable) {
    $doc.install_result = [ordered]@{ ok = $true; target = 'hyperv'; message = 'Hyper-V is already installed and usable; nothing was changed.'; restart_required = $false }
    $doc | ConvertTo-Json -Depth 8 -Compress
    Write-Output 'DONE Hyper-V is already installed and usable; nothing was changed.'
    exit 0
  }
  if (-not $doc.install.offer) {
    if ($doc.restart_required) {
      $doc.install_result = [ordered]@{ ok = $true; target = 'hyperv'; message = 'Hyper-V is installed; restart required to finish.'; restart_required = $true }
      $doc | ConvertTo-Json -Depth 8 -Compress
      Write-Output 'DONE Hyper-V is installed; restart required to finish.'
      exit 0
    }
    $why = ([string]$doc.install.blocker + ' ' + [string]$doc.install.message).Trim()
    throw $(if ($why) { $why } else { 'This host is not a candidate for a Hyper-V install' })
  }
  $edition = [string]$doc.host.edition
  $command = HypervInstallCommand $edition
  Step "Installing Hyper-V with $command"
  $dir = Join-Path $env:ProgramData 'Bosun'
  New-Item -ItemType Directory -Force -Path $dir | Out-Null
  $task = 'BosunVMInstall'
  $resultFile = Join-Path $dir 'vm-install-result.json'
  $scriptPath = Join-Path $dir 'vm-install.ps1'
  $installer = @'
$ErrorActionPreference = 'Stop'
$out = Join-Path $env:ProgramData 'Bosun\vm-install-result.json'
function Save($o) { $o | ConvertTo-Json -Compress | Set-Content -Path $out -Encoding ASCII }
try {
  Save @{ state = 'running'; step = 'installing Hyper-V' }
  $r = CMD
  if ($r -and ($r.PSObject.Properties.Name -contains 'Success') -and -not [bool]$r.Success) { throw 'The feature install reported failure.' }
  $needed = [bool]$r.RestartNeeded
  Save @{ state = 'done'; restart_required = $needed }
} catch {
  Save @{ state = 'failed'; error = [string]$_.Exception.Message }
}
'@
  $installer = $installer -replace 'CMD', $command
  $existing = Get-ScheduledTask -TaskName $task -ErrorAction SilentlyContinue
  if ($existing -and $existing.State -eq 'Running') {
    Step 'An install from an earlier request is still running; following it'
  } else {
    [System.IO.File]::WriteAllBytes($scriptPath, [System.Text.Encoding]::UTF8.GetBytes($installer))
    Remove-Item $resultFile -Force -ErrorAction SilentlyContinue
    $action = New-ScheduledTaskAction -Execute 'powershell.exe' -Argument ('-NoLogo -NoProfile -NonInteractive -ExecutionPolicy Bypass -File "' + $scriptPath + '"')
    $principal = New-ScheduledTaskPrincipal -UserId 'SYSTEM' -LogonType ServiceAccount -RunLevel Highest
    $settings = New-ScheduledTaskSettingsSet -ExecutionTimeLimit (New-TimeSpan -Hours 1) -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries
    Register-ScheduledTask -TaskName $task -Action $action -Principal $principal -Settings $settings -Force | Out-Null
    Start-ScheduledTask -TaskName $task
    Step 'Install started on the host'
  }
  $last = ''; $restart = $false; $finished = $false
  $deadline = (Get-Date).AddMinutes(25)
  while ((Get-Date) -lt $deadline) {
    Start-Sleep -Seconds 4
    $t = Get-ScheduledTask -TaskName $task -ErrorAction SilentlyContinue
    $r = $null
    if (Test-Path $resultFile) { try { $r = (Get-Content -Raw $resultFile) | ConvertFrom-Json } catch {} }
    if ($t -and ($t.State -eq 'Running' -or $t.State -eq 'Queued')) {
      if ($r -and $r.step -and [string]$r.step -ne $last) { $last = [string]$r.step; Step $last }
      continue
    }
    if ($t) { Unregister-ScheduledTask -TaskName $task -Confirm:$false -ErrorAction SilentlyContinue }
    if ($r -and $r.state -eq 'done') { $restart = [bool]$r.restart_required; $finished = $true; break }
    elseif ($r -and $r.state -eq 'failed') { throw ('The Hyper-V install failed: ' + [string]$r.error) }
    else { throw 'The install stopped before it finished (the host may have restarted). Check Hyper-V, then try again.' }
  }
  if (-not $finished) { throw 'Still installing Hyper-V after 25 minutes. The install carries on on the host; start the install again to follow it.' }
  $doc = ScanHost
  $usable = [bool](@($doc.backends | Where-Object { $_.id -eq 'hyperv' })[0].usable)
  $restart = ($restart -or [bool]$doc.restart_required)
  $message = HypervOutcome $restart $usable
  $doc.restart_required = $restart
  $doc.install_result = [ordered]@{ ok = $true; target = 'hyperv'; message = $message; restart_required = $restart }
  $doc | ConvertTo-Json -Depth 8 -Compress
  Write-Output ('DONE ' + $message)
} catch {
  Write-Output ('ERROR: ' + $_.Exception.Message)
  exit 1
}
