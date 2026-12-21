# File Manager (Windows): create one empty file, or update the time of an existing file (the Unix `touch` meaning).
# Parameters: dir, name, jail. A folder or a link with that name is refused, and the name must be valid on Windows.
$ErrorActionPreference = 'Stop'
try {
  $jail = Get-BosunJailPath
  $dir = Get-BosunParam 'dir' ''
  $name = Get-BosunParam 'name' ''
  if (-not (Test-BosunValidName $name)) { throw 'invalid file name' }
  $folder = Resolve-BosunFolderPath $dir $jail
  $dest = Resolve-BosunDestPath (Join-BosunPath $folder $name) $jail
  if (Test-BosunLink $dest) { throw 'a file or folder with that name exists' }
  if (Test-BosunExists $dest) {
    if (Test-BosunIsDir $dest) { throw 'a file or folder with that name exists' }
    try { [IO.File]::SetLastWriteTimeUtc((Get-BosunLongPath $dest), [DateTime]::UtcNow) }
    catch { throw ('cannot create the file: ' + (Get-BosunWriteError (Get-BosunInnerError $_))) }
    $message = 'Touched ' + $name
  } else {
    try {
      $stream = [IO.File]::Open((Get-BosunLongPath $dest), [IO.FileMode]::CreateNew, [IO.FileAccess]::Write, [IO.FileShare]::None)
      $stream.Dispose()
    } catch {
      throw ('cannot create the file: ' + (Get-BosunWriteError (Get-BosunInnerError $_)))
    }
    $message = 'Created file ' + $name
  }
  $body = [ordered]@{
    ok = $true
    path = $dest
    touched = @($dest)
    message = $message
  }
  Write-BosunJson (ConvertTo-BosunJson $body)
} catch {
  Exit-BosunFailure $_
}
