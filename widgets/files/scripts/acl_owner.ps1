# File Manager (Windows): change the owner of one item. Parameters: path, owner, expected, preview, recursive. The
# owner is a principal (DOMAIN\name, name, BUILTIN\name or SID) and is returned in its canonical form. Changing the owner
# needs privileges only the service account normally holds; when the shell account lacks them the script answers
# "changing the owner needs the service account" and changes nothing. The path is jail-checked and the allowed folder,
# its ancestors, a volume mount point and a link or junction are refused. `expected` is the etag the permissions view
# returned. One SetAccessControl applies the whole descriptor. A recursive change is bounded at 100000 items.
$ErrorActionPreference = 'Stop'
try {
  $jail = Get-BosunJailPath
  $raw = Get-BosunParam 'path' ''
  $ownerRaw = Get-BosunParam 'owner' ''
  $expected = Get-BosunParam 'expected' ''
  $preview = (Get-BosunParam 'preview' 'false') -eq 'true'
  $recursive = (Get-BosunParam 'recursive' 'false') -eq 'true'

  if ($expected.Length -gt 0 -and $expected -notmatch '^[0-9a-fA-F]{64}$') { throw 'expected must be the etag the permissions view returned' }
  $path = Resolve-BosunAclPath $raw $jail
  $isDir = Test-BosunIsDir $path
  if ($recursive -and (-not $isDir)) { throw 'recursive applies to a folder only' }

  $owner = Resolve-BosunPrincipal $ownerRaw
  $targets = Get-BosunAclTargets $path $recursive
  $before = Get-BosunAclObject $path
  $etag = Get-BosunAclEtag $before
  if ($expected.Length -gt 0 -and (-not [string]::Equals($expected.ToLowerInvariant(), $etag, [StringComparison]::Ordinal))) {
    throw 'permissions changed since you opened them; reload the permissions and try again'
  }

  $count = 0
  $failed = 0
  $skipped = New-Object System.Collections.Generic.List[object]
  foreach ($s in $targets.skipped) { [void]$skipped.Add($s) }
  $results = New-Object System.Collections.Generic.List[object]
  $previewAces = $null

  foreach ($item in $targets.targets) {
    $acl = $null
    try { $acl = Get-BosunAclObject $item } catch {
      $message = (Get-BosunInnerError $_).Message
      if ([string]::Equals($item, $path, [StringComparison]::OrdinalIgnoreCase)) { throw $message }
      $failed++
      [void]$results.Add([ordered]@{ path = $item; ok = $false; error = $message })
      continue
    }
    $root = [string]::Equals($item, $path, [StringComparison]::OrdinalIgnoreCase)
    $ownerSid = $null
    try { $ownerSid = $acl.GetOwner([System.Security.Principal.SecurityIdentifier]) } catch { $ownerSid = $null }
    if ($null -ne $ownerSid -and [string]::Equals($ownerSid.Value, $owner.sid, [StringComparison]::OrdinalIgnoreCase)) {
      [void]$skipped.Add([ordered]@{ path = $item; reason = 'already the owner' })
      if ($root) { $previewAces = @(Get-BosunAclRules $acl) }
      continue
    }
    $after = Get-BosunAclObject $item
    try {
      $sid = New-Object -TypeName System.Security.Principal.SecurityIdentifier -ArgumentList $owner.sid
      $after.SetOwner($sid)
    } catch {
      $message = 'changing the owner needs the service account: ' + (Get-BosunInnerError $_).Message
      if ($root) { throw $message }
      $failed++
      [void]$results.Add([ordered]@{ path = $item; ok = $false; error = $message })
      continue
    }
    if ($preview) {
      if ($root) { $previewAces = @(Get-BosunAclRules $after) }
      $count++
      continue
    }
    try {
      Set-BosunAclObject $item $after
      $check = Get-BosunAclObject $item
      $checkSid = $null
      try { $checkSid = $check.GetOwner([System.Security.Principal.SecurityIdentifier]) } catch { $checkSid = $null }
      if ($null -eq $checkSid -or (-not [string]::Equals($checkSid.Value, $owner.sid, [StringComparison]::OrdinalIgnoreCase))) { throw 'the owner change was not applied; changing the owner needs the service account' }
    } catch {
      $message = (Get-BosunInnerError $_).Message
      if ($message -match 'permission denied|privilege') { $message = 'changing the owner needs the service account: ' + $message }
      if ($root) { throw $message }
      $failed++
      [void]$results.Add([ordered]@{ path = $item; ok = $false; error = $message })
      continue
    }
    $count++
  }

  if ($preview) {
    $current = Get-BosunAclObject $path
    if ($null -eq $previewAces) { $previewAces = @(Get-BosunAclRules $current) }
    $word = 'items'
    if ($count -eq 1) { $word = 'item' }
    $body = [ordered]@{
      ok = $true
      path = $path
      preview = $true
      changed = $false
      items = $count
      etag = (Get-BosunAclEtag $current)
      owner = $owner.name
      group = [string]$current.Group
      inheritance = (-not [bool]$current.AreAccessRulesProtected)
      protected = [bool]$current.AreAccessRulesProtected
      aces = @($previewAces)
      count = 0
      skipped = $skipped.ToArray()
      failed = $failed
      message = ('Preview: the owner would change on ' + [string]$count + ' ' + $word + ' to ' + $owner.name)
    }
    if ($results.Count -gt 0) { $body['results'] = $results.ToArray() }
    Write-BosunJson (ConvertTo-BosunJson $body)
    exit 0
  }

  $final = Get-BosunAclObject $path
  $finalSid = $null
  try { $finalSid = $final.GetOwner([System.Security.Principal.SecurityIdentifier]) } catch { $finalSid = $null }
  if ($null -eq $finalSid -or (-not [string]::Equals($finalSid.Value, $owner.sid, [StringComparison]::OrdinalIgnoreCase))) {
    throw 'the owner change was not applied; changing the owner needs the service account'
  }
  $word = 'items'
  if ($count -eq 1) { $word = 'item' }
  if ($count -eq 0) { $message = 'No change: ' + $owner.name + ' is already the owner' }
  else { $message = 'Owner changed to ' + $owner.name }
  if ($recursive) { $message = $message + ' on ' + [string]$count + ' ' + $word }
  if ($failed -gt 0) { $message = $message + ', ' + [string]$failed + ' failed' }
  $body = [ordered]@{
    ok = ($failed -eq 0)
    path = $path
    preview = $false
    changed = ($count -gt 0)
    etag = (Get-BosunAclEtag $final)
    owner = [string]$final.Owner
    group = [string]$final.Group
    inheritance = (-not [bool]$final.AreAccessRulesProtected)
    protected = [bool]$final.AreAccessRulesProtected
    aces = @(Get-BosunAclRules $final)
    count = $count
    skipped = $skipped.ToArray()
    failed = $failed
    message = $message
  }
  if ($results.Count -gt 0) { $body['results'] = $results.ToArray() }
  Write-BosunJson (ConvertTo-BosunJson $body)
  if ($failed -gt 0) { [Console]::Error.WriteLine('ERROR: ' + $message); exit 1 }
} catch {
  Exit-BosunAclFailure $_
}
