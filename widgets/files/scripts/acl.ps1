# File Manager (Windows): a view of a file's or folder's NTFS permissions. Parameters: path, jail. It returns the
# owner, the primary group, whether inheritance is enabled, and every access rule as { principal, sid, type, rights,
# mask, inherited, appliesTo, applies_to }. `etag` is the SHA-256 of the item's SDDL: every ACL edit sends it back as
# `expected`, so a change made elsewhere is refused instead of overwritten. The path is jail-checked and a link is
# followed only when its target stays inside the jail, like the other read datasets.
$ErrorActionPreference = 'Stop'

try {
  $jail = Get-BosunJailPath
  $raw = Get-BosunParam 'path' ''
  $path = Resolve-BosunReadPath $raw $jail
  if (-not (Test-BosunExists $path)) { throw ($raw + ' does not exist') }
  $acl = Get-BosunAclObject $path

  $body = [ordered]@{
    ok = $true
    path = $path
    owner = [string]$acl.Owner
    group = [string]$acl.Group
    inheritance = (-not [bool]$acl.AreAccessRulesProtected)
    protected = [bool]$acl.AreAccessRulesProtected
    etag = (Get-BosunAclEtag $acl)
    aces = @(Get-BosunAclRules $acl)
  }
  Write-BosunJson (ConvertTo-BosunJson $body)
} catch {
  Exit-BosunFailure $_
}
