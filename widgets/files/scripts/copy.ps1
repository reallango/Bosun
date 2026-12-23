# File Manager (Windows): copy items into a folder. Parameters: paths (one absolute path per line) or path, to, jail,
# overwrite, conflict, force_readonly. Sources are kept as selected, so a link is an item in its own right: it is never
# followed and never copied (Windows cannot create a link), and it is reported in `skipped`. A folder cannot be copied
# into itself. One item that fails never stops the others: the result carries a per-item `results` list and `ok` is
# false when anything failed. A file is copied through a temporary file and promoted with File.Replace.
$ErrorActionPreference = 'Stop'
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
      $name = Get-BosunLeafName $src
      $dest = Resolve-BosunDestPath (Join-BosunPath $folder $name) $jail
      if ([string]::Equals($src, $dest, [StringComparison]::OrdinalIgnoreCase)) { throw 'an item cannot be copied onto itself' }
      if (Test-BosunInJail $dest $src) { throw 'a folder cannot be copied into itself' }
      if (Test-BosunExists $dest) {
        if ($conflict -eq 'skip') { continue }
        if ($conflict -eq 'keepboth' -or $conflict -eq 'rename') {
          $name = Get-BosunUniqueName $folder $name
          $dest = Join-BosunPath $folder $name
        } else {
          if (-not $overwrite) { throw 'exists' }
        }
      }
      if (Test-BosunLink $src) {
        [void]$skipped.Add([ordered]@{ path = $src; reason = 'link (not copied)' })
        continue
      }
      if (Test-BosunExists $dest) {
        Refuse-BosunSelfReplace $src $dest 'copied'
        $aside = Move-BosunDestAside $dest
      }
      $attempted = $true
      if (Test-BosunIsDir $src) {
        $fails = Copy-BosunTree -Source $src -Destination $dest -Skipped $skipped -Touched $touched -Results $results -ForceReadOnly:$force
        if ($fails -gt 0) {
          # With nothing set aside, keep what was copied and the per-file results, as before. Only a replaced
          # destination is undone, so the old item can go back.
          if ([string]::IsNullOrEmpty($aside)) { $failed++; continue }
          throw 'some items could not be copied'
        }
        $count++
      } else {
        Copy-BosunFileTo $src $dest -ForceReadOnly:$force
        [void]$touched.Add($dest)
        $count++
      }
      $placed = $true
    } catch {
      $failed++
      $note = ''
      if ($attempted -and -not [string]::IsNullOrEmpty($aside)) {
        $note = Undo-BosunFailedCopy $dest $aside -ForceReadOnly:$force
        if ($touched.Count -gt $touchedBefore) { $touched.RemoveRange($touchedBefore, $touched.Count - $touchedBefore) }
        if ($skipped.Count -gt $skippedBefore) { $skipped.RemoveRange($skippedBefore, $skipped.Count - $skippedBefore) }
      }
      $errorText = Get-BosunWriteError (Get-BosunInnerError $_)
      if (-not [string]::IsNullOrEmpty($note)) { $errorText = $errorText + '; ' + $note }
      [void]$results.Add([ordered]@{ path = $line; ok = $false; error = $errorText })
    } finally {
      if ($placed -and $null -ne $aside) { Remove-BosunDestAside $aside -ForceReadOnly:$force }
    }
  }

  $ok = ($failed -eq 0)
  if ($count -eq 0 -and $ok) {
    $message = 'Nothing to copy: every name already exists in the destination'
  } elseif ($count -eq 1) {
    $message = 'Copied 1 item'
  } else {
    $message = 'Copied ' + [string]$count + ' items'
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
