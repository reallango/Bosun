# File Manager (Windows): a whole tree as a JSON manifest for a cross-server transfer. Parameters: path, jail.
# A folder's manifest lists everything below it (the root itself is not an entry); a single file, a link or a special
# item is one entry at rel ''. Names travel as rel_b64 (the exact UTF-8 bytes) and every rel is '/'-separated, exactly
# like the POSIX tree script, so the transfer adapter decodes both hosts the same way and maps the rel to the host
# separator itself. Any reparse point - a junction, a symbolic link or a volume mount point - is reported as kind "link"
# and is never followed. A folder the account cannot read is an entry with unreadable:true, so the engine refuses the
# whole transfer instead of copying an incomplete tree. The listing stops at 200000 entries or the stdout budget
# (8 MiB for the tree dataset); either one sets truncated:true, which the engine also refuses.
$ErrorActionPreference = 'Stop'

# One row of the manifest. rel is '/'-separated and relative to the root.
function New-BosunTreeRow([string]$rel, [string]$kind, [int64]$size, [int64]$modified, [switch]$Unreadable) {
  $row = '{"rel_b64":"' + (Get-BosunNameB64 $rel) + '","kind":"' + $kind + '","size":' +
    $size.ToString([Globalization.CultureInfo]::InvariantCulture) + ',"modified":' +
    $modified.ToString([Globalization.CultureInfo]::InvariantCulture)
  if ($Unreadable) { $row = $row + ',"unreadable":true' }
  return $row + '}'
}

# The kind, size and modified time of one enumerated item. A reparse point is a link whatever it points at, and only a
# regular file carries a size.
function Get-BosunTreeFacts($info) {
  $attrs = $info.Attributes
  $isReparse = (($attrs -band [IO.FileAttributes]::ReparsePoint) -ne 0)
  $isDir = (($attrs -band [IO.FileAttributes]::Directory) -ne 0)
  $kind = 'file'
  if ($isReparse) { $kind = 'link' }
  elseif ($isDir) { $kind = 'dir' }
  $size = [int64]0
  if ($kind -eq 'file') {
    try { $size = [int64]$info.Length } catch { $size = [int64]0 }
  }
  $modified = [int64]0
  try { $modified = Get-BosunEpoch $info.LastWriteTimeUtc } catch { $modified = [int64]0 }
  return @($kind, $size, $modified)
}

try {
  $jail = Get-BosunJailPath
  $raw = Get-BosunParam 'path' 'C:\'
  $budget = Get-BosunOutputBudget
  $limit = 200000

  # The root is kept as selected: a link is an item in its own right and is never followed, while a link in a parent
  # part of the path is resolved and must stay inside the jail.
  $root = Resolve-BosunItemPath $raw $jail
  if (Test-BosunInvalidName $root) { throw 'a file name contains a character the manifest cannot represent' }
  $rootLong = Get-BosunLongPath $root
  $rootKind = 'file'
  if (Test-BosunLink $root) { $rootKind = 'link' }
  elseif (Test-BosunIsDir $root) { $rootKind = 'dir' }
  $rootSize = [int64]0
  $rootModified = [int64]0
  if ($rootKind -eq 'file') {
    $rootFile = New-Object -TypeName System.IO.FileInfo -ArgumentList $rootLong
    $rootSize = [int64]$rootFile.Length
    $rootModified = Get-BosunEpoch $rootFile.LastWriteTimeUtc
  } elseif ($rootKind -eq 'dir') {
    $rootDir = New-Object -TypeName System.IO.DirectoryInfo -ArgumentList $rootLong
    $rootModified = Get-BosunEpoch $rootDir.LastWriteTimeUtc
  } else {
    $rootFile = New-Object -TypeName System.IO.FileInfo -ArgumentList $rootLong
    try { $rootModified = Get-BosunEpoch $rootFile.LastWriteTimeUtc } catch { $rootModified = [int64]0 }
  }

  $head = '{"root":' + (ConvertTo-BosunJsonString $root) + ',"root_b64":"' + (Get-BosunNameB64 $root) + '"'

  if ($rootKind -ne 'dir') {
    # A file, a link or a special item is the whole manifest: exactly one entry at rel ''.
    $manifestKind = 'dir'
    $entrySize = [int64]0
    $manifestFiles = [int64]0
    $manifestBytes = [int64]0
    if ($rootKind -eq 'file') {
      $manifestKind = 'file'
      $entrySize = $rootSize
      $manifestFiles = 1
      $manifestBytes = $rootSize
    }
    $out = $head + ',"kind":"' + $manifestKind + '","entries":[{"rel_b64":"","kind":"' + $rootKind + '","size":' +
      $entrySize.ToString([Globalization.CultureInfo]::InvariantCulture) + ',"modified":' +
      $rootModified.ToString([Globalization.CultureInfo]::InvariantCulture) + '}],"files":' + $manifestFiles + ',"bytes":' + $manifestBytes + '}'
    Write-BosunJson $out
  } else {
    $rows = New-Object System.Collections.Generic.List[string]
    $used = [int64]0
    $emitted = [int64]0
    $fileCount = [int64]0
    $byteCount = [int64]0
    $truncated = $false
    $badName = $false
    $rootFailed = $false

    $stack = New-Object System.Collections.Stack
    $stack.Push(@($root, ''))
    while ($stack.Count -gt 0 -and -not $truncated -and -not $badName) {
      $frame = $stack.Pop()
      $dir = [string]$frame[0]
      $relBase = [string]$frame[1]
      $di = $null
      try { $di = New-Object -TypeName System.IO.DirectoryInfo -ArgumentList (Get-BosunLongPath $dir) } catch { $di = $null }
      if ($null -eq $di) {
        if ($relBase.Length -eq 0) { $rootFailed = $true; break }
        continue
      }
      $dirModified = [int64]0
      try { $dirModified = Get-BosunEpoch $di.LastWriteTimeUtc } catch { $dirModified = [int64]0 }

      # The folder's own row (the root is not an entry), emitted before its contents are listed so a folder that
      # cannot be read can be marked unreadable without a second pass.
      $rowIndex = -1
      if ($relBase.Length -gt 0) {
        if ($emitted -ge $limit) { $truncated = $true; break }
        $row = New-BosunTreeRow $relBase 'dir' ([int64]0) $dirModified
        $add = [int64][Text.Encoding]::UTF8.GetByteCount($row)
        if ($emitted -gt 0) { $add = $add + 1 }
        if (($used + $add) -gt $budget) { $truncated = $true; break }
        $rowIndex = $rows.Count
        [void]$rows.Add($row)
        $used = $used + $add
        $emitted = $emitted + 1
      }

      try {
        foreach ($e in $di.EnumerateFileSystemInfos()) {
          if ($emitted -ge $limit) { $truncated = $true; break }
          $name = $e.Name
          $rel = $name
          if ($relBase.Length -gt 0) { $rel = $relBase + '/' + $name }
          if (Test-BosunInvalidName $rel) { $badName = $true; break }
          $facts = Get-BosunTreeFacts $e
          $kind = [string]$facts[0]
          $size = [int64]$facts[1]
          $row = New-BosunTreeRow $rel $kind $size ([int64]$facts[2])
          $add = [int64][Text.Encoding]::UTF8.GetByteCount($row)
          if ($emitted -gt 0) { $add = $add + 1 }
          if (($used + $add) -gt $budget) { $truncated = $true; break }
          [void]$rows.Add($row)
          $used = $used + $add
          $emitted = $emitted + 1
          if ($kind -eq 'file') {
            $fileCount = $fileCount + 1
            $byteCount = $byteCount + $size
          } elseif ($kind -eq 'dir') {
            $stack.Push(@((Join-BosunPath $dir $name), $rel))
          }
        }
      } catch {
        # A folder the account cannot enter is reported instead of being silently left out.
        if ($rowIndex -ge 0) {
          $rows[$rowIndex] = New-BosunTreeRow $relBase 'dir' ([int64]0) $dirModified -Unreadable
          $used = $used + 17
          continue
        }
        $rootFailed = $true
        break
      }
      if ($truncated -or $badName) { break }
    }

    if ($badName) { throw 'a file name contains a character the manifest cannot represent' }
    if ($rootFailed -and $rows.Count -eq 0) {
      $out = $head + ',"kind":"dir","entries":[{"rel_b64":"","kind":"dir","size":0,"modified":' +
        $rootModified.ToString([Globalization.CultureInfo]::InvariantCulture) + ',"unreadable":true}],"files":0,"bytes":0}'
    } else {
      $out = $head + ',"kind":"dir","entries":[' + ($rows -join ',') + '],"files":' + $fileCount + ',"bytes":' + $byteCount
      if ($truncated -or $rootFailed) { $out = $out + ',"truncated":true' }
      $out = $out + '}'
    }
    Write-BosunJson $out
  }
} catch {
  Exit-BosunFailure $_
}
