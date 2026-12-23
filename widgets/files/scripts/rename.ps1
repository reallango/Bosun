# File Manager (Windows): rename one item in place. Parameters: path, to (the new name), jail, overwrite. The source is
# kept as selected, so a link is renamed as a link; the destination is checked through its real parent and may not
# exist, unless overwrite is true, which atomically replaces one regular file (the destination's attributes and ACL are
# kept). A case-only rename is allowed and goes through a temporary name, because Windows treats the two names as the
# same file.
$ErrorActionPreference = 'Stop'
try {
  $jail = Get-BosunJailPath
  $to = Get-BosunParam 'to' ''
  $overwrite = (Get-BosunParam 'overwrite' 'false') -eq 'true'
  if (-not (Test-BosunValidName $to)) { throw 'invalid new name' }
  $src = Resolve-BosunItemPath (Get-BosunParam 'path' '') $jail
  Refuse-BosunDestructive $src $jail
  $parent = Get-BosunParentPath $src
  $dest = Resolve-BosunDestPath (Join-BosunPath $parent $to) $jail

  $same = [string]::Equals($src, $dest, [StringComparison]::OrdinalIgnoreCase)
  if ($same -and [string]::Equals($src, $dest, [StringComparison]::Ordinal)) {
    $body = [ordered]@{ ok = $true; path = $dest; touched = @($dest); message = ('Renamed to ' + $to) }
    Write-BosunJson (ConvertTo-BosunJson $body)
    exit 0
  }
  if ($same) {
    $tmp = New-BosunTempName $parent 'rename'
    try { Move-BosunPath $src $tmp }
    catch { throw ('cannot rename the item: ' + (Get-BosunWriteError (Get-BosunInnerError $_))) }
    try { Move-BosunPath $tmp $dest }
    catch {
      $reason = Get-BosunWriteError (Get-BosunInnerError $_)
      try { Move-BosunPath $tmp $src } catch { }
      throw ('cannot rename the item: ' + $reason)
    }
  } else {
    if (Test-BosunExists $dest) {
      if (-not $overwrite) { throw 'a file or folder with that name exists' }
      if (Test-BosunIsDir $dest) { throw 'only a regular file can be replaced' }
      if (Test-BosunLink $dest) { throw 'the destination is a symbolic link' }
      try { Move-BosunTempIntoPlace $src $dest }
      catch { throw ('cannot replace the item: ' + (Get-BosunWriteError (Get-BosunInnerError $_))) }
    } else {
      try { Move-BosunPath $src $dest }
      catch { throw ('cannot rename the item: ' + (Get-BosunWriteError (Get-BosunInnerError $_))) }
    }
  }
  $body = [ordered]@{
    ok = $true
    path = $dest
    touched = @($dest)
    message = ('Renamed to ' + $to)
  }
  Write-BosunJson (ConvertTo-BosunJson $body)
} catch {
  Exit-BosunFailure $_
}
