# File Manager (Windows): one folder, as JSON. Parameters: path, jail. Names carry a UTF-8-safe display form and the
# exact name in name_b64; hidden, system, read-only and link flags let the browser explain what it shows. A junction or
# symbolic link is shown as kind "link" and is followed only when its target resolves inside the jail. The listing is
# capped at 6000 entries and by the same stdout budget the POSIX scripts use.
$ErrorActionPreference = 'Stop'
try {
  $jail = Get-BosunJailPath
  $raw = Get-BosunParam 'path' 'C:\'
  $dir = Resolve-BosunReadPath $raw $jail
  $di = $null
  try { $di = New-Object -TypeName System.IO.DirectoryInfo -ArgumentList (Get-BosunLongPath $dir) } catch { throw ($raw + ' does not exist') }
  if (-not $di.Exists) { throw 'not a folder' }

  $budget = Get-BosunOutputBudget
  $rows = New-Object System.Collections.Generic.List[string]
  $used = [int64]0
  $count = 0
  $total = [int64]0
  $truncated = $false
  $more = $true
  try {
    foreach ($e in $di.EnumerateFileSystemInfos()) {
      $total++
      if (-not $more) { continue }
      if ($count -ge 6000) { $truncated = $true; $more = $false; continue }
      $row = New-BosunItemJson $e $dir $jail
      if ($null -eq $row) { continue }
      $bytes = [int64][Text.Encoding]::UTF8.GetByteCount($row) + 1
      if (($used + $bytes) -gt $budget) { $truncated = $true; $more = $false; continue }
      [void]$rows.Add($row)
      $used += $bytes
      $count++
    }
  } catch {
    $e = Get-BosunInnerError $_
    if ($e -is [System.UnauthorizedAccessException] -or $e -is [System.Security.SecurityException]) { throw 'permission denied' }
    if ($e -is [System.IO.DirectoryNotFoundException]) { throw ($raw + ' does not exist') }
    throw $e.Message
  }

  $vol = Get-BosunVolumeInfo $dir
  $out = '{"path":' + (ConvertTo-BosunJsonString $dir) + ',"items":[' + ($rows -join ',') + ']'
  if ($truncated) { $out += ',"truncated":true' }
  $out += ',"total":' + ([string]$total)
  $out += ',"free":' + ([string]$vol.free) + ',"fs_total":' + ([string]$vol.total) + '}'
  Write-BosunJson $out
} catch {
  Exit-BosunError $_.Exception.Message
}
