# File Manager (Windows): add one explicit NTFS rule. Parameters: path, principal, type (allow|deny, default allow),
# rights, applies_to, expected, preview, recursive. The path is jail-checked and the allowed folder, its ancestors, a
# volume mount point and any link or junction in the path are refused. `expected` is the etag the permissions view
# returned; a different one refuses the change with "permissions changed since you opened them; reload". The new
# descriptor is built in memory and applied with one SetAccessControl, so a failure changes nothing. A recursive change
# is bounded at 100000 items, never follows a link and reports every item it changed, skipped or failed.
$ErrorActionPreference = 'Stop'
try {
  $jail = Get-BosunJailPath
  $raw = Get-BosunParam 'path' ''
  $principalRaw = Get-BosunParam 'principal' ''
  $type = Get-BosunParam 'type' 'allow'
  $rights = Get-BosunParam 'rights' ''
  $appliesTo = Get-BosunParam 'applies_to' ''
  $expected = Get-BosunParam 'expected' ''
  $preview = (Get-BosunParam 'preview' 'false') -eq 'true'
  $recursive = (Get-BosunParam 'recursive' 'false') -eq 'true'

  if ($expected.Length -gt 0 -and $expected -notmatch '^[0-9a-fA-F]{64}$') { throw 'expected must be the etag the permissions view returned' }
  if (-not ($type -eq 'allow' -or $type -eq 'deny')) { throw 'type must be allow or deny' }
  $path = Resolve-BosunAclPath $raw $jail
  $isDir = Test-BosunIsDir $path
  if ($recursive -and (-not $isDir)) { throw 'recursive applies to a folder only' }

  $principal = Resolve-BosunPrincipal $principalRaw
  $mask = Get-BosunAclRightsMask $rights
  if ([string]::IsNullOrEmpty($appliesTo)) {
    if ($isDir) { $appliesTo = 'ThisFolderSubfoldersFiles' } else { $appliesTo = 'ThisFolderOnly' }
  }
  $flags = Get-BosunAclAppliesFlags $appliesTo
  if ((-not $isDir) -and ([int]$flags.inherit -ne 0)) { throw 'inheritance flags apply to folders only; a file takes ThisFolderOnly' }
  if ($type -eq 'deny') {
    if (Test-BosunAclProtectedSid $principal.sid) { throw 'refusing to add a Deny rule for SYSTEM or Administrators: that can lock you out of the item' }
    if (Test-BosunAclBroadSid $principal.sid) { throw 'refusing to add a Deny rule for Everyone, Authenticated Users or Users: it denies far more than this item' }
    foreach ($s in (Get-BosunCurrentSids)) {
      if ([string]::Equals($s, $principal.sid, [StringComparison]::OrdinalIgnoreCase)) { throw 'refusing to add a Deny rule for the account running the script or a group it belongs to' }
    }
  }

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
    $itemIsDir = Test-BosunIsDir $item
    $itemIsFile = (-not $itemIsDir)
    $itemAppliesTo = $appliesTo
    if ($itemIsFile) { $itemAppliesTo = 'ThisFolderOnly' }
    $acl = $null
    try { $acl = Get-BosunAclObject $item } catch {
      $message = (Get-BosunInnerError $_).Message
      if ([string]::Equals($item, $path, [StringComparison]::OrdinalIgnoreCase)) { throw $message }
      $failed++
      [void]$results.Add([ordered]@{ path = $item; ok = $false; error = $message })
      continue
    }
    $already = $false
    foreach ($ace in $acl.Access) {
      if ((-not [bool]$ace.IsInherited) -and (Test-BosunAclRuleFields $ace $principal.sid $type $mask $itemAppliesTo $itemIsFile)) { $already = $true; break }
    }
    if ($already) {
      [void]$skipped.Add([ordered]@{ path = $item; reason = 'the rule is already present' })
      if ([string]::Equals($item, $path, [StringComparison]::OrdinalIgnoreCase)) { $previewAces = @(Get-BosunAclRules $acl) }
      continue
    }
    $rule = New-BosunAclRule $principal.sid $type $mask $itemAppliesTo
    $after = Get-BosunAclObject $item
    $after.AddAccessRule($rule)
    $predicted = New-Object System.Collections.Generic.List[object]
    foreach ($ace in $acl.Access) { [void]$predicted.Add($ace) }
    [void]$predicted.Add($rule)
    try { Assert-BosunAclLockout $acl (New-BosunAclSnapshot $predicted.ToArray()) 'add this rule' } catch {
      $message = (Get-BosunInnerError $_).Message
      if ([string]::Equals($item, $path, [StringComparison]::OrdinalIgnoreCase)) { throw $message }
      $failed++
      [void]$results.Add([ordered]@{ path = $item; ok = $false; error = $message })
      continue
    }
    if ($preview) {
      if ([string]::Equals($item, $path, [StringComparison]::OrdinalIgnoreCase)) { $previewAces = @(Get-BosunAclRules $after) }
      $count++
      continue
    }
    try {
      $check = Set-BosunAclObjectGuarded $item $acl $after 'add this rule'
      if (-not (Test-BosunAclRulePresent $check $principal.sid $type $mask $itemAppliesTo $true $itemIsFile)) {
        throw ('the rule was not applied: ' + (Get-BosunAclRuleDiff $check $principal.sid $type $mask $itemAppliesTo $itemIsFile))
      }
    } catch {
      $message = (Get-BosunInnerError $_).Message
      if ([string]::Equals($item, $path, [StringComparison]::OrdinalIgnoreCase)) { throw $message }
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
      owner = [string]$current.Owner
      group = [string]$current.Group
      inheritance = (-not [bool]$current.AreAccessRulesProtected)
      protected = [bool]$current.AreAccessRulesProtected
      aces = @($previewAces)
      count = 0
      skipped = $skipped.ToArray()
      failed = $failed
      message = ('Preview: ' + [string]$count + ' ' + $word + ' would change')
    }
    if ($results.Count -gt 0) { $body['results'] = $results.ToArray() }
    Write-BosunJson (ConvertTo-BosunJson $body)
    exit 0
  }

  $final = Get-BosunAclObject $path
  $rootIsFile = (-not $isDir)
  if (-not (Test-BosunAclRulePresent $final $principal.sid $type $mask $appliesTo $true $rootIsFile)) {
    throw ('the rule was not applied: ' + (Get-BosunAclRuleDiff $final $principal.sid $type $mask $appliesTo $rootIsFile))
  }
  $word = 'items'
  if ($count -eq 1) { $word = 'item' }
  if ($count -eq 0) { $message = 'No change: ' + $type + ' ' + $rights + ' for ' + $principal.name + ' is already present' }
  else { $message = 'Added ' + $type + ' ' + $rights + ' for ' + $principal.name }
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
