# File Manager (Windows): the size of every item in one folder, largest first. Parameters: path, jail, limit. Runs as a
# job so the person sees progress and can cancel; a junction or symbolic link is measured as a link and never followed.
$ErrorActionPreference = 'Stop'
try {
  $jail = Get-BosunJailPath
  $raw = Get-BosunParam 'path' 'C:\'
  $limitRaw = Get-BosunParam 'limit' '200'
  if ($limitRaw -notmatch '^[0-9]+$') { throw 'limit must be a number' }
  $limit = [int64]$limitRaw
  if ($limit -lt 1 -or $limit -gt 5000) { throw 'limit must be 1-5000' }

  $dir = Resolve-BosunReadPath $raw $jail
  $root = $null
  try { $root = New-Object -TypeName System.IO.DirectoryInfo -ArgumentList (Get-BosunLongPath $dir) } catch { throw ($raw + ' does not exist') }
  if (-not $root.Exists) { throw 'not a folder' }
  Write-BosunStep ('Measuring ' + $dir)

  $items = New-Object System.Collections.Generic.List[object]
  try {
    foreach ($e in $root.EnumerateFileSystemInfos()) {
      try {
        $attrs = $e.Attributes
        $isReparse = (($attrs -band [IO.FileAttributes]::ReparsePoint) -ne 0)
        $isDir = (($attrs -band [IO.FileAttributes]::Directory) -ne 0)
        $size = [int64]0
        if ($isDir -and (-not $isReparse)) { $size = Get-BosunFolderSize (Join-BosunPath $dir $e.Name) }
        elseif (-not $isReparse) {
          try { $size = [int64]$e.Length } catch { $size = [int64]0 }
        }
        [void]$items.Add([ordered]@{ name = $e.Name; path = (Join-BosunPath $dir $e.Name); size = $size })
      } catch { continue }
    }
  } catch {
    $e = Get-BosunInnerError $_
    if ($e -is [System.UnauthorizedAccessException] -or $e -is [System.Security.SecurityException]) { throw 'permission denied' }
    throw $e.Message
  }

  $sorted = @($items | Sort-Object -Property @{ Expression = { $_.size } } -Descending)
  $rows = New-Object System.Collections.Generic.List[string]
  $n = 0
  foreach ($item in $sorted) {
    if ($n -ge $limit) { break }
    [void]$rows.Add((ConvertTo-BosunJson $item))
    $n++
  }
  $out = '{"ok":true,"path":' + (ConvertTo-BosunJsonString $dir) + ',"items":[' + ($rows -join ',') + ']'
  $out += ',"message":' + (ConvertTo-BosunJsonString 'Folder sizes ready') + '}'
  Write-BosunJson $out
  Write-BosunJson 'DONE Folder sizes ready'
} catch {
  Exit-BosunError $_.Exception.Message
}
