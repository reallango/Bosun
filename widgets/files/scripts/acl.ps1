# File Manager (Windows): a read-only view of a file's or folder's NTFS permissions. Parameters: path, jail. It returns
# the owner, the primary group, whether inheritance is enabled, and every access rule as { principal, type, rights,
# mask, inherited, appliesTo }. The path is jail-checked and a link is followed only when its target stays inside the
# jail, like the other read datasets. Nothing here changes a permission; editing an ACL is not part of this package.
$ErrorActionPreference = 'Stop'

# The human flags one access mask stands for. The widest standard right wins, so a Modify rule is not also called Read.
function Get-BosunAceRights([int]$mask) {
  if (($mask -band 0x1F01FF) -eq 0x1F01FF) { return @('FullControl') }
  if (($mask -band 0x1301BF) -eq 0x1301BF) { return @('Modify') }
  if (($mask -band 0x200A9) -eq 0x200A9) { return @('ReadAndExecute') }
  if (($mask -band 0x20089) -eq 0x20089) { return @('Read') }
  if (($mask -band 0x116) -eq 0x116) { return @('Write') }
  return @('Special')
}

# The inheritance and propagation flags of one rule, as words.
function Get-BosunAceAppliesTo($ace) {
  $flags = New-Object System.Collections.Generic.List[string]
  $inherit = [Security.AccessControl.InheritanceFlags]$ace.InheritanceFlags
  $propagate = [Security.AccessControl.PropagationFlags]$ace.PropagationFlags
  if (($inherit -band [Security.AccessControl.InheritanceFlags]::ContainerInherit) -ne 0) { [void]$flags.Add('Subfolders') }
  if (($inherit -band [Security.AccessControl.InheritanceFlags]::ObjectInherit) -ne 0) { [void]$flags.Add('Files') }
  if ($flags.Count -eq 0) { [void]$flags.Add('ThisFolderOnly') }
  if (($propagate -band [Security.AccessControl.PropagationFlags]::InheritOnly) -ne 0) { [void]$flags.Add('InheritOnly') }
  if (($propagate -band [Security.AccessControl.PropagationFlags]::NoPropagateInherit) -ne 0) { [void]$flags.Add('NoPropagateInherit') }
  return $flags.ToArray()
}

try {
  $jail = Get-BosunJailPath
  $raw = Get-BosunParam 'path' ''
  $path = Resolve-BosunReadPath $raw $jail
  if (-not (Test-BosunExists $path)) { throw ($raw + ' does not exist') }
  $acl = $null
  try {
    $acl = Get-Acl -LiteralPath (Get-BosunLongPath $path) -ErrorAction Stop
  } catch {
    # Get-Acl refuses some long paths; the .NET accessor takes the same \?\ form the rest of the package uses.
    try {
      if (Test-BosunIsDir $path) { $acl = [System.IO.Directory]::GetAccessControl((Get-BosunLongPath $path)) }
      else { $acl = [System.IO.File]::GetAccessControl((Get-BosunLongPath $path)) }
    } catch {
      $ex = Get-BosunInnerError $_
      $message = $ex.Message
      if ([string]::IsNullOrWhiteSpace($message)) { $message = $ex.GetType().Name }
      throw ('cannot read the permissions: ' + $message)
    }
  }

  $aces = New-Object System.Collections.Generic.List[object]
  foreach ($ace in $acl.Access) {
    $type = 'other'
    if ($ace.AccessControlType -eq [Security.AccessControl.AccessControlType]::Allow) { $type = 'allow' }
    elseif ($ace.AccessControlType -eq [Security.AccessControl.AccessControlType]::Deny) { $type = 'deny' }
    $mask = [int]$ace.AccessMask
    [void]$aces.Add([ordered]@{
      principal = [string]$ace.IdentityReference.Value
      type = $type
      rights = @(Get-BosunAceRights $mask)
      mask = $mask
      inherited = [bool]$ace.IsInherited
      appliesTo = @(Get-BosunAceAppliesTo $ace)
    })
  }
  $body = [ordered]@{
    ok = $true
    path = $path
    owner = [string]$acl.Owner
    group = [string]$acl.Group
    inheritance = (-not [bool]$acl.AreAccessRulesProtected)
    protected = [bool]$acl.AreAccessRulesProtected
    aces = $aces.ToArray()
  }
  Write-BosunJson (ConvertTo-BosunJson $body)
} catch {
  Exit-BosunFailure $_
}
