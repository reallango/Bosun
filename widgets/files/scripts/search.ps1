# File Manager (Windows): find names below a folder. Parameters: path, jail, query, limit, depth, kind, min_size,
# max_size, modified_since. A case-insensitive substring match on the name, bounded by depth (default 8), limit
# (default 200, at most 5000) and the job timeout. A link is reported as a link and never followed out of the jail or
# into a loop. Filters apply to the item itself; a folder's size is not measured here (use the folder-size action).
$ErrorActionPreference = 'Stop'
try {
  $jail = Get-BosunJailPath
  $raw = Get-BosunParam 'path' 'C:\'
  $query = Get-BosunParam 'query' ''
  $limitRaw = Get-BosunParam 'limit' '200'
  $depthRaw = Get-BosunParam 'depth' '8'
  $minRaw = Get-BosunParam 'min_size' '0'
  $maxRaw = Get-BosunParam 'max_size' '0'
  $sinceRaw = Get-BosunParam 'modified_since' '0'
  foreach ($n in @($limitRaw, $depthRaw, $minRaw, $maxRaw, $sinceRaw)) {
    if ($n -notmatch '^[0-9]+$') { throw 'numeric parameters must be numbers' }
  }
  $limit = [int64]$limitRaw
  $depth = [int]$depthRaw
  $minSize = [int64]$minRaw
  $maxSize = [int64]$maxRaw
  $since = [int64]$sinceRaw
  if ($limit -lt 1 -or $limit -gt 5000) { throw 'limit must be 1-5000' }
  if ($depth -lt 1 -or $depth -gt 32) { throw 'depth must be 1-32' }
  $kind = Get-BosunParam 'kind' 'any'
  if (-not ($kind -eq 'any' -or $kind -eq 'file' -or $kind -eq 'dir' -or $kind -eq 'link')) {
    throw 'kind must be any, file, dir or link'
  }

  $dir = Resolve-BosunReadPath $raw $jail
  $root = $null
  try { $root = New-Object -TypeName System.IO.DirectoryInfo -ArgumentList (Get-BosunLongPath $dir) } catch { throw ($raw + ' does not exist') }
  if (-not $root.Exists) { throw 'not a folder' }
  Write-BosunStep ('Searching ' + $dir)

  $budget = Get-BosunOutputBudget
  $rows = New-Object System.Collections.Generic.List[string]
  $used = [int64]0
  $count = 0
  $truncated = $false
  $more = $true
  $stack = New-Object System.Collections.Stack
  $stack.Push(@($dir, 0))
  while ($stack.Count -gt 0 -and $more) {
    $frame = $stack.Pop()
    $current = [string]$frame[0]
    $level = [int]$frame[1]
    $currentDir = $null
    try { $currentDir = New-Object -TypeName System.IO.DirectoryInfo -ArgumentList (Get-BosunLongPath $current) } catch { continue }
    try {
      foreach ($e in $currentDir.EnumerateFileSystemInfos()) {
        try {
          $name = $e.Name
          $attrs = $e.Attributes
          $isReparse = (($attrs -band [IO.FileAttributes]::ReparsePoint) -ne 0)
          $isDir = (($attrs -band [IO.FileAttributes]::Directory) -ne 0)
          if ($query.Length -gt 0 -and $name.IndexOf($query, [StringComparison]::OrdinalIgnoreCase) -lt 0) { continue }
          if ($kind -eq 'file' -and ($isDir -or $isReparse)) { continue }
          if ($kind -eq 'dir' -and ((-not $isDir) -or $isReparse)) { continue }
          if ($kind -eq 'link' -and (-not $isReparse)) { continue }
          if ((-not $isDir) -and (-not $isReparse)) {
            $sz = [int64]$e.Length
            if ($minSize -gt 0 -and $sz -lt $minSize) { continue }
            if ($maxSize -gt 0 -and $sz -gt $maxSize) { continue }
          }
          if ($since -gt 0) {
            $m = Get-BosunEpoch $e.LastWriteTimeUtc
            if ($m -lt $since) { continue }
          }
          $row = New-BosunItemJson $e $current $jail -WithPath
          if ($null -eq $row) { continue }
          $bytes = [int64][Text.Encoding]::UTF8.GetByteCount($row) + 1
          if (($used + $bytes) -gt $budget) { $truncated = $true; $more = $false; break }
          [void]$rows.Add($row)
          $used += $bytes
          $count++
          if ($count -ge $limit) { $truncated = $true; $more = $false; break }
          if ($isDir -and (-not $isReparse) -and ($level + 1) -lt $depth) {
            $stack.Push(@((Join-BosunPath $current $name), ($level + 1)))
          }
        } catch { continue }
      }
    } catch {
      $e = Get-BosunInnerError $_
      if ($e -is [System.UnauthorizedAccessException] -or $e -is [System.Security.SecurityException]) { continue }
      throw $e.Message
    }
  }

  $out = '{"ok":true,"path":' + (ConvertTo-BosunJsonString $dir) + ',"query":' + (ConvertTo-BosunJsonString $query) + ',"items":[' + ($rows -join ',') + ']'
  if ($truncated) { $out += ',"truncated":true' }
  $out += ',"message":' + (ConvertTo-BosunJsonString 'Search finished') + '}'
  Write-BosunJson $out
  Write-BosunJson 'DONE Search finished'
} catch {
  Exit-BosunError $_.Exception.Message
}
