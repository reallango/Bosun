# File Manager (Windows): delete items. Parameters: paths (one absolute path per line) or path, jail, recursive,
# force_readonly. The final component is kept as selected: a junction or symbolic link is removed as a link, never
# followed, and a recursive delete of a folder removes every link inside it as a link. A folder is removed only with
# recursive, and a non-empty folder without it reports the POSIX message. The destructive guards refuse a drive root,
# the jail root, an ancestor of the jail, the account's profile, the Windows/Program Files/ProgramData roots and a
# volume mount point. One item that fails never stops the others: the result carries a per-item `results` list.
$ErrorActionPreference = 'Stop'
try {
  $jail = Get-BosunJailPath
  $recursive = (Get-BosunParam 'recursive' 'false') -eq 'true'
  $force = (Get-BosunParam 'force_readonly' 'false') -eq 'true'
  $sources = Get-BosunSourcePaths (Get-BosunParam 'path' '') (Get-BosunParam 'paths' '')
  if ($sources.Count -eq 0) { throw 'choose at least one item' }

  $results = New-Object System.Collections.Generic.List[object]
  $count = 0
  $missing = 0
  $failed = 0
  $lastMissing = ''
  foreach ($line in $sources) {
    try {
      $src = Resolve-BosunItemPath $line $jail
      Refuse-BosunDestructive $src $jail
      Remove-BosunItem $src -Recursive:$recursive -ForceReadOnly:$force
      $count++
    } catch {
      $message = (Get-BosunWriteError (Get-BosunInnerError $_))
      if ($message -match 'does not exist') { $missing++; $lastMissing = $message }
      else {
        $failed++
        [void]$results.Add([ordered]@{ path = $line; ok = $false; error = $message })
      }
    }
  }

  if ($count -eq 0 -and $failed -eq 0) { throw ($lastMissing) }
  $ok = ($failed -eq 0)
  if ($count -eq 1) { $message = 'Deleted 1 item' } else { $message = 'Deleted ' + [string]$count + ' items' }
  if ($missing -gt 0) { $message = $message + ', ' + [string]$missing + ' not found' }
  if ($failed -gt 0) { $message = $message + ', ' + [string]$failed + ' failed' }
  $body = [ordered]@{
    ok = $ok
    count = $count
    missing = $missing
    message = $message
  }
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
