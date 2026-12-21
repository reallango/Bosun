# File Manager (Windows): turn NTFS inheritance on or off. Parameters: path, enabled, convert (copy|remove, default
# copy), expected, preview, recursive. Turning inheritance off copies the inherited rules into explicit ones (copy) or
# drops them (remove); remove is refused when it would leave no Allow access for SYSTEM, Administrators or the acting
# account. The path is jail-checked and the allowed folder, its ancestors, a volume mount point and a link or junction
# are refused. `expected` is the etag the permissions view returned. One SetAccessControl applies the whole descriptor,
# so a failure changes nothing. A recursive change is bounded at 100000 items and reports every item.
$ErrorActionPreference = 'Stop'
try {
  $jail = Get-BosunJailPath
  $raw = Get-BosunParam 'path' ''
  $enabled = (Get-BosunParam 'enabled' 'true') -eq 'true'
  $convert = Get-BosunParam 'convert' 'copy'
  $expected = Get-BosunParam 'expected' ''
  $preview = (Get-BosunParam 'preview' 'false') -eq 'true'
  $recursive = (Get-BosunParam 'recursive' 'false') -eq 'true'

  if ($expected.Length -gt 0 -and $expected -notmatch '^[0-9a-fA-F]{64}$') { throw 'expected must be the etag the permissions view returned' }
  if (-not ($convert -eq 'copy' -or $convert -eq 'remove')) { throw 'convert must be copy or remove' }
  $path = Resolve-BosunAclPath $raw $jail
  $isDir = Test-BosunIsDir $path
  if ($recursive -and (-not $isDir)) { throw 'recursive applies to a folder only' }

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
    $acl = $null
    try { $acl = Get-BosunAclObject $item } catch {
      $message = (Get-BosunInnerError $_).Message
      if ([string]::Equals($item, $path, [StringComparison]::OrdinalIgnoreCase)) { throw $message }
      $failed++
      [void]$results.Add([ordered]@{ path = $item; ok = $false; error = $message })
      continue
    }
    $root = [string]::Equals($item, $path, [StringComparison]::OrdinalIgnoreCase)
    $protectedNow = [bool]$acl.AreAccessRulesProtected
    $wanted = (-not $enabled)
    if ($protectedNow -eq $wanted) {
      [void]$skipped.Add([ordered]@{ path = $item; reason = $(if ($enabled) { 'inheritance is already enabled' } else { 'inheritance is already disabled' }) })
      if ($root) { $previewAces = @(Get-BosunAclRules $acl) }
      continue
    }
    $after = Get-BosunAclObject $item
    if ($enabled) { $after.SetAccessRuleProtection($false, $false) }
    elseif ($convert -eq 'copy') { $after.SetAccessRuleProtection($true, $true) }
    else { $after.SetAccessRuleProtection($true, $false) }
    $predicted = New-Object System.Collections.Generic.List[object]
    foreach ($ace in $acl.Access) {
      if ($enabled -or $convert -eq 'copy' -or (-not [bool]$ace.IsInherited)) { [void]$predicted.Add($ace) }
    }
    try { if (-not $enabled) { Assert-BosunAclLockout $acl (New-BosunAclSnapshot $predicted.ToArray()) 'change inheritance' } } catch {
      $message = (Get-BosunInnerError $_).Message
      if ($root) { throw $message }
      $failed++
      [void]$results.Add([ordered]@{ path = $item; ok = $false; error = $message })
      continue
    }
    if ($preview) {
      if ($root) {
        if ($enabled) { $previewAces = @(@(Get-BosunAclRules $after -ExplicitOnly) + @(Get-BosunInheritedAclRules $item $itemIsDir)) }
        elseif ($convert -eq 'copy') { $previewAces = @(@(Get-BosunAclRules $after -ExplicitOnly) + @(Get-BosunAclRules $acl -InheritedOnly -AsExplicit)) }
        else { $previewAces = @(Get-BosunAclRules $acl -ExplicitOnly) }
      }
      $count++
      continue
    }
    try {
      $check = Set-BosunAclObjectGuarded $item $acl $after 'change inheritance'
      if ([bool]$check.AreAccessRulesProtected -ne $wanted) { throw 'the inheritance change was not applied' }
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
    $state = 'disabled'
    if ($enabled) { $state = 'enabled' }
    $body = [ordered]@{
      ok = $true
      path = $path
      preview = $true
      changed = $false
      items = $count
      etag = (Get-BosunAclEtag $current)
      owner = [string]$current.Owner
      group = [string]$current.Group
      inheritance = $enabled
      protected = (-not $enabled)
      aces = @($previewAces)
      count = 0
      skipped = $skipped.ToArray()
      failed = $failed
      message = ('Preview: inheritance would be ' + $state + ' on ' + [string]$count + ' ' + $word)
    }
    if ($results.Count -gt 0) { $body['results'] = $results.ToArray() }
    Write-BosunJson (ConvertTo-BosunJson $body)
    exit 0
  }

  $final = Get-BosunAclObject $path
  if ([bool]$final.AreAccessRulesProtected -ne (-not $enabled)) { throw 'the inheritance change was not applied' }
  $word = 'items'
  if ($count -eq 1) { $word = 'item' }
  $state = 'disabled'
  if ($enabled) { $state = 'enabled' }
  if ($count -eq 0) { $message = 'No change: inheritance is already ' + $state }
  else { $message = 'Inheritance ' + $state }
  if ($count -gt 0 -and (-not $enabled) -and $convert -eq 'copy') { $message = $message + ' (inherited rules copied)' }
  if ($count -gt 0 -and (-not $enabled) -and $convert -eq 'remove') { $message = $message + ' (inherited rules removed)' }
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
