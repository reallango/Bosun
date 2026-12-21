# File Manager (Windows): rename one item in place. Parameters: path, to (the new name), jail. The source is kept as
# selected, so a link is renamed as a link; the destination is checked through its real parent and may not exist. A
# case-only rename is allowed and goes through a temporary name, because Windows treats the two names as the same file.
$ErrorActionPreference = 'Stop'
try {
  $jail = Get-BosunJailPath
  $to = Get-BosunParam 'to' ''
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
    if (Test-BosunExists $dest) { throw 'a file or folder with that name exists' }
    try { Move-BosunPath $src $dest }
    catch { throw ('cannot rename the item: ' + (Get-BosunWriteError (Get-BosunInnerError $_))) }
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
