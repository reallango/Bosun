# File Manager (Windows): set one file's modified time. Parameters: path, modified (seconds since the epoch), jail.
# A reparse point or a folder is refused: the time of a link can reach a target outside the jail, and a folder's time
# belongs to the tree, not to a transfer. A read-only file is reported, never forced - the transfer contract has no
# force flag, so its ReadOnly attribute is left alone. The answer is the same JSON the POSIX script prints.
$ErrorActionPreference = 'Stop'
try {
  $jail = Get-BosunJailPath
  $raw = Get-BosunParam 'path' ''
  $text = Get-BosunParam 'modified' ''
  $modified = [int64]0
  if (-not [int64]::TryParse($text, [ref]$modified) -or $modified -lt 0) { throw 'modified must be a number of seconds since the epoch' }
  $path = Resolve-BosunItemPath $raw $jail
  if (Test-BosunLink $path) { throw 'the path is a symbolic link; links are never modified' }
  if (Test-BosunIsDir $path) { throw 'the path is a folder, not a file' }
  if (-not (Test-BosunExists $path)) { throw 'the path is not a regular file' }
  if (Test-BosunReadOnly $path) { throw 'cannot set the modified time: the file is read-only' }
  # SetLastWriteTimeUtc reads the ticks as UTC whatever the DateTime's Kind says, so pin the Kind first.
  $utc = [DateTime]::SpecifyKind(([DateTime]'1970-01-01').AddSeconds([double]$modified), [DateTimeKind]::Utc)
  try { [IO.File]::SetLastWriteTimeUtc((Get-BosunLongPath $path), $utc) }
  catch { throw ('cannot set the modified time: ' + (Get-BosunWriteError (Get-BosunInnerError $_))) }
  $body = [ordered]@{ ok = $true; path = $path; modified = $modified }
  Write-BosunJson (ConvertTo-BosunJson $body)
} catch {
  Exit-BosunFailure $_
}
