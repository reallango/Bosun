# File Manager (Windows): the ownership post step is a no-op here. The POSIX policy (nobody:users and the 0666/0777
# preset) is meaningless on NTFS, where an administrator sets ACLs in Windows and this widget never changes them. Core
# only hands a post step paths that start with "/", so a Windows write's C:\ paths never reach this script; it answers
# "skipped" if a later change ever does run it, and it never touches a file.
$ErrorActionPreference = 'Stop'
try {
  $body = [ordered]@{
    ok = $true
    skipped = $true
    message = 'Ownership is not changed on Windows: NTFS permissions are managed in Windows'
  }
  Write-BosunJson (ConvertTo-BosunJson $body)
} catch {
  Exit-BosunFailure $_
}
