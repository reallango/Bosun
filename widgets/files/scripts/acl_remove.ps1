# File Manager (Windows): remove ONE explicit NTFS rule. Parameters: path, principal, type, rights, applies_to,
# expected, preview, recursive. The rule is named exactly as the permissions view reports it. An inherited rule cannot
# be removed here: turn inheritance off first. SYSTEM and the local Administrators group are never removed, and a change
# that would take away the last Allow access of SYSTEM, Administrators or the acting account is refused. The path is
# jail-checked and a link or junction in it is refused. The new descriptor is built in memory and applied with one
# SetAccessControl. A recursive change is bounded at 100000 items and reports every item changed, skipped or failed.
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
  if ([string]::IsNullOrEmpty($appliesTo)) { throw 'choose the applies-to value of the rule to remove' }
  if ($appliesTo -eq 'Special') { throw 'that rule uses inheritance flags this action cannot remove; change it in Windows' }
  $path = Resolve-BosunAclPath $raw $jail
  $isDir = Test-BosunIsDir $path
  if ($recursive -and (-not $isDir)) { throw 'recursive applies to a folder only' }

  $principal = Resolve-BosunPrincipal $principalRaw
  $mask = Get-BosunAclRightsMask $rights
  $flags = Get-BosunAclAppliesFlags $appliesTo
  if ((-not $isDir) -and ([int]$flags.inherit -ne 0)) { throw 'inheritance flags apply to folders only; a file takes ThisFolderOnly' }
  if (Test-BosunAclProtectedSid $principal.sid) {
    throw 'refusing to remove SYSTEM or Administrators access: that can lock you out of the item; change it in Windows if you must'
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
    if ($itemIsFile -and ([int]$flags.inherit -ne 0)) {
      [void]$skipped.Add([ordered]@{ path = $item; reason = 'a file cannot carry inheritance flags (ThisFolderOnly is the only choice for a file)' })
      continue
    }
    $acl = $null
    try { $acl = Get-BosunAclObject $item } catch {
      $message = (Get-BosunInnerError $_).Message
      if ([string]::Equals($item, $path, [StringComparison]::OrdinalIgnoreCase)) { throw $message }
      $failed++
      [void]$results.Add([ordered]@{ path = $item; ok = $false; error = $message })
      continue
    }
    $explicit = $false
    $inherited = $false
    $removeAce = $null
    foreach ($ace in $acl.Access) {
      if (Test-BosunAclRuleFields $ace $principal.sid $type $mask $appliesTo $itemIsFile) {
        if ([bool]$ace.IsInherited) { $inherited = $true }
        elseif ($null -eq $removeAce) { $explicit = $true; $removeAce = $ace }
      }
    }
    $root = [string]::Equals($item, $path, [StringComparison]::OrdinalIgnoreCase)
    if (-not $explicit) {
      if ($root) {
        if ($inherited) { throw 'that rule is inherited from the parent folder; turn off inheritance first to change it' }
        throw 'no explicit rule matches that principal, type, rights and applies-to'
      }
      if ($inherited) { [void]$skipped.Add([ordered]@{ path = $item; reason = 'the rule is inherited from the parent folder' }) }
      else { [void]$skipped.Add([ordered]@{ path = $item; reason = 'no matching explicit rule' }) }
      continue
    }
    $after = Get-BosunAclObject $item
    $after.RemoveAccessRuleSpecific($removeAce)
    $predicted = New-Object System.Collections.Generic.List[object]
    $dropped = $false
    foreach ($ace in $acl.Access) {
      if ((-not $dropped) -and (-not [bool]$ace.IsInherited) -and (Test-BosunAclRuleFields $ace $principal.sid $type $mask $appliesTo $itemIsFile)) { $dropped = $true; continue }
      [void]$predicted.Add($ace)
    }
    try { Assert-BosunAclLockout $acl (New-BosunAclSnapshot $predicted.ToArray()) 'remove this rule' } catch {
      $message = (Get-BosunInnerError $_).Message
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
      $check = Set-BosunAclObjectGuarded $item $acl $after 'remove this rule'
      if (Test-BosunAclRulePresent $check $principal.sid $type $mask $appliesTo $true $itemIsFile) {
        throw ('the rule is still present: ' + (Get-BosunAclRuleDiff $check $principal.sid $type $mask $appliesTo $itemIsFile))
      }
    } catch {
      $message = (Get-BosunInnerError $_).Message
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
  if (Test-BosunAclRulePresent $final $principal.sid $type $mask $appliesTo $true $rootIsFile) {
    throw ('the rule is still present: ' + (Get-BosunAclRuleDiff $final $principal.sid $type $mask $appliesTo $rootIsFile))
  }
  $word = 'items'
  if ($count -eq 1) { $word = 'item' }
  $message = 'Removed ' + $type + ' ' + $rights + ' for ' + $principal.name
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
