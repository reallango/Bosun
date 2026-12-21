# File Manager (Windows): the size, SHA-256 and modified time of one regular file, re-read from disk. Parameters: path,
# jail. A link, a folder or a special item is refused. The hash streams through a 1 MB buffer with FileShare.Read, so a
# large file is never loaded into memory and a file another process holds open for writing gives a clear error instead
# of a wrong or partial hash. The answer is the same JSON the POSIX hash script prints.
$ErrorActionPreference = 'Stop'
try {
  $jail = Get-BosunJailPath
  $raw = Get-BosunParam 'path' ''
  $path = Resolve-BosunItemPath $raw $jail
  if (Test-BosunLink $path) { throw 'the path is a symbolic link; links are never hashed' }
  if (Test-BosunIsDir $path) { throw 'the path is a folder, not a file' }
  $file = $null
  try { $file = New-Object -TypeName System.IO.FileInfo -ArgumentList (Get-BosunLongPath $path) } catch { throw 'the path is not a regular file' }
  if (-not $file.Exists) { throw 'the path is not a regular file' }
  if (($file.Attributes -band [IO.FileAttributes]::Directory) -ne 0) { throw 'the path is a folder, not a file' }
  $size = [int64]$file.Length
  $modified = Get-BosunEpoch $file.LastWriteTimeUtc
  $sha = Get-BosunFileSha256 $path
  $out = '{"ok":true,"size":' + $size.ToString([Globalization.CultureInfo]::InvariantCulture) + ',"sha256":"' + $sha +
    '","modified":' + $modified.ToString([Globalization.CultureInfo]::InvariantCulture) + '}'
  Write-BosunJson $out
} catch {
  Exit-BosunFailure $_
}
