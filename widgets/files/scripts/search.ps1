# File Manager (Windows): find names below a folder. Parameters: path, jail, query, limit, depth, kind, min_size,
# max_size, modified_since. A case-insensitive substring match on the name. Like the POSIX script it walks the whole
# tree to depth 8 (depth has no declared parameter, so core never sends one) and reports at most limit items within the
# stdout budget. The kind, size and time filters decide what is reported, never what is walked: a folder whose own name
# does not match is still searched. A junction or symbolic link is reported as a link and never descended into, so a
# link can neither leave the jail nor loop back into it.
$ErrorActionPreference = 'Stop'

# The row for one entry, or $null when it does not pass the filters.
function Get-BosunSearchRow($info, [string]$current, [string]$jail, [string]$query, [string]$kind, [int64]$minSize, [int64]$maxSize, [int64]$since, [string]$fullPath) {
  $attrs = $info.Attributes
  $isReparse = (($attrs -band [IO.FileAttributes]::ReparsePoint) -ne 0)
  $isDir = (($attrs -band [IO.FileAttributes]::Directory) -ne 0)
  $name = $info.Name
  if ($query.Length -gt 0 -and $name.IndexOf($query, [StringComparison]::OrdinalIgnoreCase) -lt 0) { return $null }
  if ($kind -eq 'file' -and ($isDir -or $isReparse)) { return $null }
  if ($kind -eq 'dir' -and ((-not $isDir) -or $isReparse)) { return $null }
  if ($kind -eq 'link' -and (-not $isReparse)) { return $null }
  if ((-not $isDir) -and (-not $isReparse)) {
    $sz = [int64]$info.Length
    if ($minSize -gt 0 -and $sz -lt $minSize) { return $null }
    if ($maxSize -gt 0 -and $sz -gt $maxSize) { return $null }
  }
  if ($since -gt 0) {
    $m = Get-BosunEpoch $info.LastWriteTimeUtc
    if ($m -lt $since) { return $null }
  }
  return (New-BosunItemJson $info $current $jail -WithPath -FullPath $fullPath)
}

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

  # find uses -mindepth 1 only when there is no query, so with a query the folder the search starts in is an entry
  # like any other and can be reported.
  if ($query.Length -gt 0) {
    try {
      $row = Get-BosunSearchRow $root $dir $jail $query $kind $minSize $maxSize $since $dir
      if ($null -ne $row) {
        $bytes = [int64][Text.Encoding]::UTF8.GetByteCount($row) + 1
        if ($bytes -gt $budget) { $truncated = $true; $more = $false }
        else {
          [void]$rows.Add($row)
          $used += $bytes
          $count++
          if ($count -ge $limit) { $truncated = $true; $more = $false }
        }
      }
    } catch { }
  }

  $stack = New-Object System.Collections.Stack
  $stack.Push(@($dir, 0))
  while ($stack.Count -gt 0 -and $more) {
    $frame = $stack.Pop()
    $current = [string]$frame[0]
    $level = [int]$frame[1]
    $currentDir = $null
    try { $currentDir = New-Object -TypeName System.IO.DirectoryInfo -ArgumentList (Get-BosunLongPath $current) }
    catch {
      if ($level -eq 0) { throw ($raw + ' does not exist') }
      continue
    }
    try {
      foreach ($e in $currentDir.EnumerateFileSystemInfos()) {
        $isDir = $false
        $isReparse = $false
        try {
          $attrs = $e.Attributes
          $isDir = (($attrs -band [IO.FileAttributes]::Directory) -ne 0)
          $isReparse = (($attrs -band [IO.FileAttributes]::ReparsePoint) -ne 0)
          $row = Get-BosunSearchRow $e $current $jail $query $kind $minSize $maxSize $since ''
          if ($null -ne $row) {
            $bytes = [int64][Text.Encoding]::UTF8.GetByteCount($row) + 1
            if (($used + $bytes) -gt $budget) { $truncated = $true; $more = $false; break }
            [void]$rows.Add($row)
            $used += $bytes
            $count++
            if ($count -ge $limit) { $truncated = $true; $more = $false; break }
          }
        } catch { }
        # Walk a folder whatever its own name did, so a nested hit is found below a folder that does not match. A link
        # is never walked. Depth counts like find -maxdepth: the start folder is 0 and entries down to depth 8 appear, so
        # the folders walked are those at depth 0-7.
        if ($isDir -and (-not $isReparse) -and (($level + 1) -lt $depth)) {
          $stack.Push(@((Join-BosunPath $current $e.Name), ($level + 1)))
        }
      }
    } catch {
      $ex = Get-BosunInnerError $_
      $refused = ($ex -is [System.UnauthorizedAccessException]) -or ($ex -is [System.Security.SecurityException])
      # A folder below the start is skipped when it cannot be read, like find's 2>/dev/null; the start folder itself
      # reports why nothing was searched.
      if ($level -eq 0) {
        if ($refused) { throw 'permission denied' }
        throw $ex.Message
      }
      continue
    }
  }

  $out = '{"ok":true,"path":' + (ConvertTo-BosunJsonString $dir) + ',"query":' + (ConvertTo-BosunJsonString $query) + ',"items":[' + ($rows -join ',') + ']'
  if ($truncated) { $out += ',"truncated":true' }
  $out += ',"message":' + (ConvertTo-BosunJsonString 'Search finished') + '}'
  Write-BosunJson $out
  Write-BosunJson 'DONE Search finished'
} catch {
  Exit-BosunFailure $_
}
