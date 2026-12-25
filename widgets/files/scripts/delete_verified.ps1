# File Manager (Windows): delete only the files a transfer verified, then remove the empty folders it names. Parameters:
# base, files, dirs, jail. `files` is one `rel_b64<TAB>size<TAB>modified<TAB>sha256` line per file; `dirs` is one rel_b64
# per line; `-` means rel '' (the base itself). Each file is re-read immediately before it is deleted: a link, a folder
# or an item whose size, modified time or SHA-256 changed is refused or skipped. A file without a valid content hash is
# skipped, never deleted on size and time alone. Then each named folder is removed with Directory.Delete(path,false),
# deepest first, and only when it is empty and is not the jail root, a drive root, an ancestor of the jail, the account's
# profile, a system folder or a volume mount point. There is no recursive delete here: files are removed one by one and
# no folder is ever walked. "Already gone" is reported only when the account can prove the path is absent: a path under a
# folder it may not enter is a failure (permission denied), never a skip, and one bad item never stops the others. Any
# reparse point (a junction, a symbolic link or a mount point) is a link: it is never deleted through or
# into, and a folder in an item's path that is now a link refuses that item. A read-only file is skipped as read-only;
# the transfer contract has no force flag, so its source is kept.
$ErrorActionPreference = 'Stop'

# Decode one rel field. `-` is the base folder itself; anything else is base64 of the exact UTF-8 bytes. A field that is
# not valid base64 or not valid UTF-8 answers $null, which the caller reports as an invalid relative path.
function ConvertFrom-BosunDeleteRel([string]$field) {
  if ($field -eq '-') { return '' }
  $bytes = $null
  try { $bytes = [Convert]::FromBase64String($field) } catch { return $null }
  $strict = New-Object -TypeName System.Text.UTF8Encoding -ArgumentList @($false, $true)
  try { return $strict.GetString($bytes) } catch { return $null }
}

# A rel is a '/'-separated path below base; '' means base itself. An absolute path, a drive letter, an alternate data
# stream, a backslash, an empty component or any '.' or '..' component is refused, so a hostile manifest cannot walk out
# of base.
function Test-BosunDeleteRel([string]$rel) {
  if ($rel.Length -eq 0) { return $true }
  if ($rel.StartsWith('/')) { return $false }
  if ($rel.IndexOf('\') -ge 0) { return $false }
  if ($rel.IndexOf(':') -ge 0) { return $false }
  foreach ($part in $rel.Split('/')) {
    if ($part.Length -eq 0) { return $false }
    if ($part -eq '.' -or $part -eq '..') { return $false }
  }
  return $true
}

function Get-BosunDeleteItemPath([string]$baseReal, [string]$rel) {
  if ($rel.Length -eq 0) { return $baseReal }
  return (Join-BosunPath $baseReal ($rel.Replace('/', '\')))
}

# True when no folder between base and the item is a reparse point, so an item is never reached through a link.
function Test-BosunDeletePathClear([string]$baseReal, [string]$rel) {
  if ($rel.Length -eq 0) { return $true }
  $parts = $rel.Split('/')
  $current = $baseReal
  $i = 0
  while ($i -lt ($parts.Length - 1)) {
    $current = Join-BosunPath $current $parts[$i]
    if (Test-BosunLink $current) { return $false }
    $i++
  }
  return $true
}

function New-BosunDeleteResult([string]$status, [string]$relB64, [string]$reason) {
  return [ordered]@{ status = $status; rel_b64 = $relB64; reason = $reason }
}

# What a read of the path proves: 'present', 'absent' (ERROR_FILE_NOT_FOUND or ERROR_PATH_NOT_FOUND) or 'denied'
# (ERROR_ACCESS_DENIED). A missing path under a folder the account may not enter answers 'denied', so it is never
# mistaken for "already gone".
function Get-BosunDeleteProbe([string]$path) {
  try {
    [void][IO.File]::GetAttributes((Get-BosunLongPath $path))
    return 'present'
  } catch {
    return (Get-BosunDeleteProbeError (Get-BosunInnerError $_))
  }
}

function Get-BosunDeleteProbeError($ex) {
  if ($ex -is [System.UnauthorizedAccessException] -or $ex -is [System.Security.SecurityException]) { return 'denied' }
  if ($ex -is [System.IO.FileNotFoundException] -or $ex -is [System.IO.DirectoryNotFoundException]) { return 'absent' }
  if ($ex -is [System.IO.IOException]) {
    $code = $ex.HResult -band 0xFFFF
    if ($code -eq 2 -or $code -eq 3) { return 'absent' }
    if ($code -eq 5) { return 'denied' }
  }
  if ($ex -is [System.ComponentModel.Win32Exception]) {
    $code = $ex.NativeErrorCode
    if ($code -eq 2 -or $code -eq 3) { return 'absent' }
    if ($code -eq 5) { return 'denied' }
  }
  return 'unknown'
}

# The nearest ancestor that exists when the path is proven absent, else $null. The walk stops at the first ancestor
# that exists; the child's own read must have said "not found", never "access denied".
function Get-BosunDeleteAbsentAncestor([string]$path) {
  $child = $path
  $probe = Get-BosunDeleteProbe $child
  while ($true) {
    if ($probe -ne 'absent') { return $null }
    $parent = Get-BosunParentPath $child
    if ([string]::Equals($parent, $child, [StringComparison]::OrdinalIgnoreCase)) { return $null }
    $parentProbe = Get-BosunDeleteProbe $parent
    if ($parentProbe -eq 'present') { return $parent }
    if ($parentProbe -ne 'absent') { return $null }
    $child = $parent
    $probe = $parentProbe
  }
}

function Test-BosunDeleteAbsent([string]$path) {
  return ($null -ne (Get-BosunDeleteAbsentAncestor $path))
}

# Re-read one file and delete it only when size, modified time and content hash still match the manifest.
function Invoke-BosunDeleteFile([string]$baseReal, [bool]$baseMissing, [bool]$baseDenied, [string]$jail, [string]$field, [string]$sizeField, [string]$modifiedField, [string]$shaField) {
  $wantSize = [int64]0
  $wantModified = [int64]0
  if (-not [int64]::TryParse($sizeField, [ref]$wantSize) -or -not [int64]::TryParse($modifiedField, [ref]$wantModified)) {
    return (New-BosunDeleteResult 'failed' $field 'invalid manifest entry')
  }
  $rel = ConvertFrom-BosunDeleteRel $field
  if ($null -eq $rel) { return (New-BosunDeleteResult 'failed' $field 'invalid relative path') }
  $relB64 = Get-BosunNameB64 $rel
  if (-not (Test-BosunDeleteRel $rel)) { return (New-BosunDeleteResult 'failed' $relB64 'invalid relative path') }
  if ($baseDenied) { return (New-BosunDeleteResult 'failed' $relB64 'permission denied') }
  if ($baseMissing) { return (New-BosunDeleteResult 'skipped' $relB64 'already gone') }
  $itemPath = Get-BosunDeleteItemPath $baseReal $rel
  # A `dirs` list that names one folder twice is not a failure: the first delete removed it, so the second is gone,
  # but only when the absence is proven and not merely hidden by a folder the account may not enter.
  $item = $null
  try { $item = Resolve-BosunItemPath $itemPath $jail }
  catch {
    $message = (Get-BosunInnerError $_).Message
    if ($message -match 'does not exist' -or $message -match 'permission denied') {
      if (Test-BosunDeleteAbsent $itemPath) { return (New-BosunDeleteResult 'skipped' $relB64 'already gone') }
      return (New-BosunDeleteResult 'failed' $relB64 'permission denied')
    }
    return (New-BosunDeleteResult 'failed' $relB64 $message)
  }
  if (Test-BosunLink $item) { return (New-BosunDeleteResult 'failed' $relB64 'it is now a symbolic link') }
  if (Test-BosunIsDir $item) { return (New-BosunDeleteResult 'failed' $relB64 'it is now a folder') }
  if (-not (Test-BosunInJail $item $baseReal)) { return (New-BosunDeleteResult 'failed' $relB64 'it is outside the transfer root') }
  if (-not (Test-BosunDeletePathClear $baseReal $rel)) { return (New-BosunDeleteResult 'failed' $relB64 'a folder in the path is now a symbolic link') }
  $sha = $shaField.ToLowerInvariant()
  if ($sha -notmatch '^[0-9a-f]{64}$') { return (New-BosunDeleteResult 'skipped' $relB64 'no content hash') }
  $currentSize = [int64]0
  $currentModified = [int64]0
  try {
    $info = New-Object -TypeName System.IO.FileInfo -ArgumentList (Get-BosunLongPath $item)
    $currentSize = [int64]$info.Length
    $currentModified = Get-BosunEpoch $info.LastWriteTimeUtc
  } catch {
    return (New-BosunDeleteResult 'failed' $relB64 'cannot read the item')
  }
  if ($currentSize -ne $wantSize -or $currentModified -ne $wantModified) {
    return (New-BosunDeleteResult 'skipped' $relB64 'changed since the copy')
  }
  # The content hash is the last read before the unlink: a missing or different hash always keeps the file.
  $currentSha = ''
  try { $currentSha = Get-BosunFileSha256 $item } catch { $currentSha = '' }
  if ($currentSha -ne $sha) { return (New-BosunDeleteResult 'skipped' $relB64 'changed since the copy') }
  if (Test-BosunReadOnly $item) { return (New-BosunDeleteResult 'skipped' $relB64 'read-only') }
  try {
    [IO.File]::Delete((Get-BosunLongPath $item))
  } catch {
    $reason = Get-BosunWriteError (Get-BosunInnerError $_)
    if ([string]::IsNullOrWhiteSpace($reason)) { return (New-BosunDeleteResult 'failed' $relB64 'cannot delete the item') }
    if ($reason.Length -gt 200) { $reason = $reason.Substring(0, 200) }
    return (New-BosunDeleteResult 'failed' $relB64 ('cannot delete the item: ' + $reason))
  }
  return (New-BosunDeleteResult 'deleted' $relB64 '')
}

# Remove one named folder with Directory.Delete(path,false), so a folder that still holds anything is skipped.
function Invoke-BosunDeleteDir([string]$baseReal, [bool]$baseMissing, [bool]$baseDenied, [string]$jail, [string]$field) {
  $rel = ConvertFrom-BosunDeleteRel $field
  if ($null -eq $rel) { return (New-BosunDeleteResult 'failed' $field 'invalid relative path') }
  $relB64 = Get-BosunNameB64 $rel
  if (-not (Test-BosunDeleteRel $rel)) { return (New-BosunDeleteResult 'failed' $relB64 'invalid relative path') }
  if ($baseDenied) { return (New-BosunDeleteResult 'failed' $relB64 'permission denied') }
  if ($baseMissing) { return (New-BosunDeleteResult 'skipped' $relB64 'already gone') }
  $itemPath = Get-BosunDeleteItemPath $baseReal $rel
  # A `dirs` list that names one folder twice is not a failure: the first delete removed it, so the second is gone,
  # but only when the absence is proven and not merely hidden by a folder the account may not enter.
  $item = $null
  try { $item = Resolve-BosunItemPath $itemPath $jail }
  catch {
    $message = (Get-BosunInnerError $_).Message
    if ($message -match 'does not exist' -or $message -match 'permission denied') {
      if (Test-BosunDeleteAbsent $itemPath) { return (New-BosunDeleteResult 'skipped' $relB64 'already gone') }
      return (New-BosunDeleteResult 'failed' $relB64 'permission denied')
    }
    return (New-BosunDeleteResult 'failed' $relB64 $message)
  }
  if (Test-BosunLink $item) { return (New-BosunDeleteResult 'failed' $relB64 'it is now a symbolic link') }
  if (-not (Test-BosunIsDir $item)) { return (New-BosunDeleteResult 'failed' $relB64 'it is no longer a folder') }
  if (-not (Test-BosunInJail $item $baseReal)) { return (New-BosunDeleteResult 'failed' $relB64 'it is outside the transfer root') }
  if (-not (Test-BosunDeletePathClear $baseReal $rel)) { return (New-BosunDeleteResult 'failed' $relB64 'a folder in the path is now a symbolic link') }
  try { Refuse-BosunDestructive $item $jail }
  catch { return (New-BosunDeleteResult 'skipped' $relB64 (Get-BosunInnerError $_).Message) }
  try {
    [IO.Directory]::Delete((Get-BosunLongPath $item), $false)
  } catch {
    $ex = Get-BosunInnerError $_
    $code = 0
    if ($ex -is [System.IO.IOException]) { $code = $ex.HResult -band 0xFFFF }
    if ($code -eq 145) { return (New-BosunDeleteResult 'skipped' $relB64 'not empty') }
    if ($code -eq 2 -or $code -eq 3) {
      if (Test-BosunDeleteAbsent $item) { return (New-BosunDeleteResult 'skipped' $relB64 'already gone') }
      return (New-BosunDeleteResult 'failed' $relB64 'permission denied')
    }
    if ($code -eq 5) { return (New-BosunDeleteResult 'failed' $relB64 'permission denied') }
    $reason = Get-BosunWriteError $ex
    if ([string]::IsNullOrWhiteSpace($reason)) { return (New-BosunDeleteResult 'failed' $relB64 'cannot remove the folder') }
    if ($reason.Length -gt 200) { $reason = $reason.Substring(0, 200) }
    return (New-BosunDeleteResult 'failed' $relB64 ('cannot remove the folder: ' + $reason))
  }
  return (New-BosunDeleteResult 'deleted' $relB64 '')
}

try {
  $jail = Get-BosunJailPath
  $base = Get-BosunParam 'base' ''
  if ($base.Length -eq 0) { throw 'a base path is required' }
  $baseMissing = $false
  $baseDenied = $false
  $baseReal = ''
  $basePath = ''
  $baseNormal = ConvertTo-BosunNormalPath $base
  $baseProbe = Get-BosunDeleteProbe $baseNormal
  if ($baseProbe -eq 'present') {
    try { $basePath = Resolve-BosunItemPath $baseNormal $jail }
    catch {
      $message = (Get-BosunInnerError $_).Message
      if ($message -match 'permission denied') {
        $baseDenied = $true
      } elseif ($message -match 'does not exist') {
        $ancestor = Get-BosunDeleteAbsentAncestor $baseNormal
        if ($null -eq $ancestor) { $baseDenied = $true }
        else {
          if (-not (Test-BosunInJail $ancestor $jail)) { throw 'the transfer root is outside the allowed folder' }
          $baseMissing = $true
        }
      } else { throw }
    }
  } elseif ($baseProbe -eq 'denied') {
    $baseDenied = $true
  } else {
    $ancestor = Get-BosunDeleteAbsentAncestor $baseNormal
    if ($null -eq $ancestor) { $baseDenied = $true }
    else {
      if (-not (Test-BosunInJail $ancestor $jail)) { throw 'the transfer root is outside the allowed folder' }
      $baseMissing = $true
    }
  }
  if (-not $baseMissing -and -not $baseDenied) {
    if (Test-BosunLink $basePath) { throw 'the transfer root is a symbolic link' }
    $baseReal = Resolve-BosunFinalPath $basePath
    if (-not (Test-BosunInJail $baseReal $jail)) { throw 'the transfer root is outside the allowed folder' }
  }

  $deleted = New-Object System.Collections.Generic.List[string]
  $skipped = New-Object System.Collections.Generic.List[object]
  $failed = New-Object System.Collections.Generic.List[object]

  $filesText = Get-BosunParam 'files' ''
  if ($filesText.Length -gt 0) {
    foreach ($line in [regex]::Split($filesText, '\r?\n')) {
      if ($line.Length -eq 0) { continue }
      $parts = $line.Split([char]9)
      if ($parts.Length -lt 3) {
        [void]$failed.Add([ordered]@{ rel_b64 = $line; reason = 'invalid manifest entry' })
        continue
      }
      $sizeField = $parts[1]
      $modifiedField = $parts[2]
      $shaField = ''
      if ($parts.Length -ge 4) { $shaField = ($parts[3..($parts.Length - 1)] -join "`t") }
      $result = $null
      try { $result = Invoke-BosunDeleteFile $baseReal $baseMissing $baseDenied $jail $parts[0] $sizeField $modifiedField $shaField }
      catch { $result = New-BosunDeleteResult 'failed' $parts[0] (Get-BosunInnerError $_).Message }
      if ($result.status -eq 'deleted') { [void]$deleted.Add($result.rel_b64) }
      elseif ($result.status -eq 'skipped') { [void]$skipped.Add([ordered]@{ rel_b64 = $result.rel_b64; reason = $result.reason }) }
      else { [void]$failed.Add([ordered]@{ rel_b64 = $result.rel_b64; reason = $result.reason }) }
    }
  }

  $dirsText = Get-BosunParam 'dirs' ''
  if ($dirsText.Length -gt 0) {
    foreach ($line in [regex]::Split($dirsText, '\r?\n')) {
      if ($line.Length -eq 0) { continue }
      $result = $null
      try { $result = Invoke-BosunDeleteDir $baseReal $baseMissing $baseDenied $jail $line }
      catch { $result = New-BosunDeleteResult 'failed' $line (Get-BosunInnerError $_).Message }
      if ($result.status -eq 'deleted') { [void]$deleted.Add($result.rel_b64) }
      elseif ($result.status -eq 'skipped') { [void]$skipped.Add([ordered]@{ rel_b64 = $result.rel_b64; reason = $result.reason }) }
      else { [void]$failed.Add([ordered]@{ rel_b64 = $result.rel_b64; reason = $result.reason }) }
    }
  }

  $body = [ordered]@{ ok = $true; deleted = $deleted; skipped = $skipped; failed = $failed }
  Write-BosunJson (ConvertTo-BosunJson $body)
} catch {
  Exit-BosunFailure $_
}
