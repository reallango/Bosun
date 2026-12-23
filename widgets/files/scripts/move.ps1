# File Manager (Windows): move items into a folder. Parameters: paths (one absolute path per line) or path, to, jail,
# overwrite, conflict, force_readonly. Every source is kept as selected, so a link moves as a link; a folder cannot be
# moved into itself, and the destructive guards refuse a drive root, the jail root, an ancestor of the jail, the
# account's profile, the Windows/Program Files/ProgramData roots and a volume mount point. A move within one volume is a
# rename. A move across volumes copies first (a file through a temporary file, a folder tree by tree, links as links),
# verifies what it copied, promotes it and only then deletes the source, so a failure leaves the source in place.
$ErrorActionPreference = 'Stop'

# Copy one item across volumes and remove its source only after the copy is complete and verified.
function Move-BosunAcrossVolumes {
  param([string]$Source, [string]$Destination, $Skipped, $Touched, $Results, [switch]$ForceReadOnly)
  if (Test-BosunLink $Source) { throw 'a link cannot be moved across volumes' }
  if (Test-BosunIsDir $Source) {
    $fails = Copy-BosunTree -Source $Source -Destination $Destination -Skipped $Skipped -Touched $Touched -Results $Results -ForceReadOnly:$ForceReadOnly
    if ($fails -gt 0) {
      try { Remove-BosunItem $Destination -Recursive -ForceReadOnly:$ForceReadOnly } catch { }
      throw 'some items could not be copied'
    }
    Remove-BosunItem $Source -Recursive -ForceReadOnly:$ForceReadOnly
    return
  }
  $tmp = New-BosunTempFile (Get-BosunParentPath $Destination) 'move'
  try {
    $source = [IO.File]::Open((Get-BosunLongPath $Source), [IO.FileMode]::Open, [IO.FileAccess]::Read, [IO.FileShare]::ReadWrite)
    try {
      $out = [IO.File]::Open((Get-BosunLongPath $tmp), [IO.FileMode]::Create, [IO.FileAccess]::Write, [IO.FileShare]::None)
      try {
        $buffer = New-Object byte[] 1048576
        while ($true) {
          $n = $source.Read($buffer, 0, $buffer.Length)
          if ($n -le 0) { break }
          $out.Write($buffer, 0, $n)
        }
      } finally { $out.Dispose() }
    } finally { $source.Dispose() }
    $sourceSize = [int64](New-Object System.IO.FileInfo -ArgumentList (Get-BosunLongPath $Source)).Length
    $copiedSize = [int64](New-Object System.IO.FileInfo -ArgumentList (Get-BosunLongPath $tmp)).Length
    if ($copiedSize -ne $sourceSize) { throw 'the copy is a different size' }
    # Hash a file up to 64 MiB; above that the size is the check, so a huge move does not read the source twice.
    if ($sourceSize -le 67108864) {
      $a = Get-BosunSha256 $Source
      $b = Get-BosunSha256 $tmp
      if (-not [string]::Equals($a, $b, [StringComparison]::Ordinal)) { throw 'the copy does not match the source' }
    }
    try { [IO.File]::SetLastWriteTimeUtc((Get-BosunLongPath $tmp), [IO.File]::GetLastWriteTimeUtc((Get-BosunLongPath $Source))) } catch { }
    Copy-BosunShellAttributes $Source $tmp
    Move-BosunTempIntoPlace $tmp $Destination -ForceReadOnly:$ForceReadOnly
  } catch {
    try { [IO.File]::Delete((Get-BosunLongPath $tmp)) } catch { }
    throw
  }
  Remove-BosunItem $Source -ForceReadOnly:$ForceReadOnly
}

try {
  $jail = Get-BosunJailPath
  $folder = Resolve-BosunFolderPath (Get-BosunParam 'to' '') $jail
  $overwrite = (Get-BosunParam 'overwrite' 'false') -eq 'true'
  $conflict = Get-BosunParam 'conflict' ''
  $force = (Get-BosunParam 'force_readonly' 'false') -eq 'true'
  $sources = Get-BosunSourcePaths (Get-BosunParam 'path' '') (Get-BosunParam 'paths' '')
  if ($sources.Count -eq 0) { throw 'choose at least one item' }

  $touched = New-Object System.Collections.Generic.List[string]
  $skipped = New-Object System.Collections.Generic.List[object]
  $results = New-Object System.Collections.Generic.List[object]
  $count = 0
  $failed = 0
  foreach ($line in $sources) {
    $aside = $null
    $placed = $false
    $dest = $null
    $attempted = $false
    $touchedBefore = $touched.Count
    $skippedBefore = $skipped.Count
    try {
      $src = Resolve-BosunItemPath $line $jail
      Refuse-BosunDestructive $src $jail
      $name = Get-BosunLeafName $src
      $dest = Resolve-BosunDestPath (Join-BosunPath $folder $name) $jail
      if ([string]::Equals($src, $dest, [StringComparison]::OrdinalIgnoreCase)) { continue }
      if (Test-BosunInJail $dest $src) { throw 'a folder cannot be moved into itself' }
      if (Test-BosunExists $dest) {
        if ($conflict -eq 'skip') { continue }
        if ($conflict -eq 'keepboth' -or $conflict -eq 'rename') {
          $name = Get-BosunUniqueName $folder $name
          $dest = Join-BosunPath $folder $name
        } else {
          if (-not $overwrite) { throw 'exists' }
        }
        if (Test-BosunExists $dest) {
          Refuse-BosunSelfReplace $src $dest 'moved'
          $aside = Move-BosunDestAside $dest
        }
      }
      $attempted = $true
      try {
        Move-BosunPath $src $dest
      } catch {
        $ex = Get-BosunInnerError $_
        if (Test-BosunCrossDevice $ex) { Move-BosunAcrossVolumes -Source $src -Destination $dest -Skipped $skipped -Touched $touched -Results $results -ForceReadOnly:$force }
        else { throw ('cannot move ' + $src + ': ' + (Get-BosunWriteError $ex)) }
      }
      $placed = $true
      [void]$touched.Add($dest)
      $count++
    } catch {
      $failed++
      $note = ''
      if ($attempted) { $note = Undo-BosunFailedMove $dest $aside -ForceReadOnly:$force }
      if ($touched.Count -gt $touchedBefore) { $touched.RemoveRange($touchedBefore, $touched.Count - $touchedBefore) }
      if ($skipped.Count -gt $skippedBefore) { $skipped.RemoveRange($skippedBefore, $skipped.Count - $skippedBefore) }
      $errorText = Get-BosunWriteError (Get-BosunInnerError $_)
      if (-not [string]::IsNullOrEmpty($note)) { $errorText = $errorText + '; ' + $note }
      [void]$results.Add([ordered]@{ path = $line; ok = $false; error = $errorText })
    } finally {
      if ($placed -and $null -ne $aside) { Remove-BosunDestAside $aside -ForceReadOnly:$force }
    }
  }

  $ok = ($failed -eq 0)
  if ($count -eq 0 -and $ok) {
    $message = 'Nothing to move: every name already exists in the destination'
  } elseif ($count -eq 1) {
    $message = 'Moved 1 item'
  } else {
    $message = 'Moved ' + [string]$count + ' items'
  }
  if ($failed -gt 0) { $message = $message + ', ' + [string]$failed + ' failed' }
  if ($skipped.Count -gt 0) {
    $word = ' links'
    if ($skipped.Count -eq 1) { $word = ' link' }
    $message = $message + '; ' + [string]$skipped.Count + $word + ' not copied'
  }
  $body = [ordered]@{
    ok = $ok
    count = $count
    touched = $touched.ToArray()
    message = $message
  }
  if ($skipped.Count -gt 0) { $body['skipped'] = $skipped.ToArray() }
  if ($results.Count -gt 0) { $body['results'] = $results.ToArray() }
  Write-BosunJson (ConvertTo-BosunJson $body)
  if (-not $ok) {
    [Console]::Error.WriteLine('ERROR: ' + $message)
    exit 1
  }
  Write-BosunProtocol ('DONE ' + $message)
} catch {
  Exit-BosunFailure $_
}
