# Virtual Machines (Windows): download an ISO into C:\ISOs, checked against its SHA-256 and/or exact size before it is
# moved into place. The download runs as a one-off SYSTEM scheduled task, so it survives the SSH session; this script
# follows the task for up to 45 seconds and prints PROGRESS, then says it continues in the background. curl.exe ships
# with Windows 10 1803 and Server 2019.
# ASCII only: PowerShell 5.1 reads a BOM-less .ps1 as ANSI.
$ErrorActionPreference = 'Stop'
$ProgressPreference = 'SilentlyContinue'
$url = $env:BOSUN_PARAM_url
$filename = $env:BOSUN_PARAM_filename
$sha256 = $env:BOSUN_PARAM_sha256
$size_bytes = $env:BOSUN_PARAM_size_bytes
try {
  if ($url -notmatch '^https://[^"'' ]+$') { throw 'the URL must start with https:// and contain no quotes or spaces' }
  if ($filename -notmatch '^[A-Za-z0-9][A-Za-z0-9._-]{0,99}\.(iso|ISO)$') { throw 'the file name must end in .iso and use letters, digits, dots, underscores and dashes' }
  if ($sha256 -and $sha256 -notmatch '^[0-9a-fA-F]{64}$') { throw 'the SHA-256 must be 64 hex characters' }
  if ($size_bytes -and $size_bytes -notmatch '^[0-9]{1,19}$') { throw 'the size must be a whole number of bytes' }
  if (-not $sha256 -and -not $size_bytes) { throw 'give a SHA-256 or the exact size to check the download' }
  if (-not (Get-Command curl.exe -ErrorAction SilentlyContinue)) { throw 'curl.exe is not available on this host' }
  $folder = 'C:\ISOs'
  New-Item -ItemType Directory -Force -Path $folder | Out-Null
  $dest = Join-Path $folder $filename
  if (Test-Path -LiteralPath $dest) { throw ('a file already exists at ' + $dest) }
  $total = 0
  if ($size_bytes) { $total = [int64]$size_bytes }
  else { try { $head = Invoke-WebRequest -Uri $url -Method Head -UseBasicParsing -TimeoutSec 20; $total = [int64]$head.Headers['Content-Length'] } catch {} }
  $dir = Join-Path $env:ProgramData 'Bosun'
  New-Item -ItemType Directory -Force -Path $dir | Out-Null
  $task = 'BosunVMISODownload'
  $scriptPath = Join-Path $dir 'vm-iso-download.ps1'
  $resultFile = Join-Path $dir 'vm-iso-download.json'
  $part = $dest + '.part'
  $worker = @'
$ErrorActionPreference = 'Stop'
$out = '@@RESULT@@'
$part = '@@PART@@'
function Save($o) { $o | ConvertTo-Json -Compress | Set-Content -Path $out -Encoding ASCII }
try {
  Save @{ state = 'running' }
  & curl.exe -L --fail --silent --show-error -o $part '@@URL@@'
  if ($LASTEXITCODE -ne 0) { throw 'curl could not download the ISO' }
  if ('@@SHA@@') {
    $h = (Get-FileHash -Algorithm SHA256 -Path $part).Hash.ToLower()
    if ($h -ne '@@SHA@@'.ToLower()) { throw ('SHA-256 mismatch: expected @@SHA@@, got ' + $h) }
  }
  if ('@@SIZE@@') {
    $n = (Get-Item -LiteralPath $part).Length
    if ($n -ne [int64]'@@SIZE@@') { throw ('size mismatch: expected @@SIZE@@ bytes, got ' + $n) }
  }
  Move-Item -LiteralPath $part -Destination '@@DEST@@' -Force
  Save @{ state = 'done'; path = '@@DEST@@' }
} catch {
  Remove-Item -LiteralPath $part -Force -ErrorAction SilentlyContinue
  Save @{ state = 'failed'; error = $_.Exception.Message }
}
'@
  $worker = $worker.Replace('@@RESULT@@', $resultFile).Replace('@@PART@@', $part).Replace('@@URL@@', $url).Replace('@@SHA@@', [string]$sha256).Replace('@@SIZE@@', [string]$size_bytes).Replace('@@DEST@@', $dest)
  [System.IO.File]::WriteAllBytes($scriptPath, [System.Text.Encoding]::UTF8.GetBytes($worker))
  Remove-Item -LiteralPath $resultFile -Force -ErrorAction SilentlyContinue
  Remove-Item -LiteralPath $part -Force -ErrorAction SilentlyContinue
  $action = New-ScheduledTaskAction -Execute 'powershell.exe' -Argument ('-NoLogo -NoProfile -NonInteractive -ExecutionPolicy Bypass -File "' + $scriptPath + '"')
  $principal = New-ScheduledTaskPrincipal -UserId 'SYSTEM' -LogonType ServiceAccount -RunLevel Highest
  $settings = New-ScheduledTaskSettingsSet -ExecutionTimeLimit (New-TimeSpan -Hours 2) -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries
  Register-ScheduledTask -TaskName $task -Action $action -Principal $principal -Settings $settings -Force | Out-Null
  Start-ScheduledTask -TaskName $task
  $done = $false; $failed = ''; $last = -1
  $deadline = (Get-Date).AddSeconds(45)
  while ((Get-Date) -lt $deadline) {
    Start-Sleep -Seconds 2
    if (Test-Path -LiteralPath $resultFile) {
      $r = (Get-Content -Raw -LiteralPath $resultFile) | ConvertFrom-Json
      if ($r.state -eq 'done') { $done = $true; break }
      if ($r.state -eq 'failed') { $failed = [string]$r.error; break }
    }
    if (Test-Path -LiteralPath $part) {
      $n = (Get-Item -LiteralPath $part).Length
      if ($n -ne $last) { $last = $n; Write-Output ('PROGRESS ' + $n + '/' + $total) }
    }
  }
  if ($done) {
    Unregister-ScheduledTask -TaskName $task -Confirm:$false -ErrorAction SilentlyContinue
    Write-Output ('DONE The ISO was saved to ' + $dest + ' and passed its check.')
  } elseif ($failed) {
    Unregister-ScheduledTask -TaskName $task -Confirm:$false -ErrorAction SilentlyContinue
    throw $failed
  } else {
    Write-Output 'DONE The download is still running in the background; it will appear in the ISO list when its check passes.'
  }
} catch {
  Write-Output ('ERROR: ' + $_.Exception.Message)
  exit 1
}
