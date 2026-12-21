# File Manager (Windows): the entries of an archive. Parameters: path, jail. zip entries carry their uncompressed size;
# tar entries are listed by name and kind (tar.exe does not report a portable size in its listing). The result has the
# same shape as the POSIX script: { path, items: [{ name, kind, size }] }, with at most 2000 members.
$ErrorActionPreference = 'Stop'
try {
  $jail = Get-BosunJailPath
  $path = Get-BosunParam 'path' ''
  $archive = Resolve-BosunReadPath $path $jail
  if (-not (Test-BosunExists $archive) -or (Test-BosunIsDir $archive)) { throw 'not a file' }
  $kind = Get-BosunArchiveKind $archive
  if ($kind.Length -eq 0) { throw 'unknown archive type' }
  $folder = Get-BosunParentPath $archive
  Remove-BosunStaleTemps $folder 'archive'
  Remove-BosunStaleTemps $folder 'extract'

  $rows = New-Object System.Collections.Generic.List[object]
  if ($kind -eq 'zip') {
    Add-BosunZipAssembly
    $zip = [System.IO.Compression.ZipFile]::OpenRead((Get-BosunLongPath $archive))
    try {
      foreach ($entry in $zip.Entries) {
        if ($rows.Count -ge 2000) { break }
        $entryKind = 'file'
        $size = [int64]$entry.Length
        if ($entry.FullName.EndsWith('/') -or $entry.Name.Length -eq 0) { $entryKind = 'dir'; $size = [int64]0 }
        [void]$rows.Add([ordered]@{ name = $entry.FullName; kind = $entryKind; size = $size })
      }
    } finally {
      $zip.Dispose()
    }
  } else {
    $tar = Get-BosunTarPath
    if ([string]::IsNullOrEmpty($tar)) { throw 'tar is not available on this host' }
    $run = Invoke-BosunTar $tar ('-tf ' + (ConvertTo-BosunArg (Get-BosunLeafName $archive))) $folder 2001
    if ($run.code -ne 0 -and -not $run.truncated) { throw 'cannot read the archive' }
    foreach ($line in [regex]::Split($run.stdout, '\r?\n')) {
      if ($line.Length -eq 0) { continue }
      if ($rows.Count -ge 2000) { break }
      $entryKind = 'file'
      if ($line.EndsWith('/') -or $line.EndsWith('\')) { $entryKind = 'dir' }
      [void]$rows.Add([ordered]@{ name = $line; kind = $entryKind; size = [int64]0 })
    }
  }
  $body = [ordered]@{ path = $archive; items = $rows.ToArray() }
  Write-BosunJson (ConvertTo-BosunJson $body)
} catch {
  Exit-BosunFailure $_
}
