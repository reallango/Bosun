$ErrorActionPreference = 'Stop'
$dir = Join-Path $env:ProgramData 'ssh'
New-Item -ItemType Directory -Force -Path $dir | Out-Null
$ak = Join-Path $dir 'administrators_authorized_keys'
$key = {{publicKey:psq}}
$existing = if (Test-Path $ak) { Get-Content $ak -Raw } else { '' }
if (-not $existing.Contains($key)) { Add-Content -Path $ak -Value $key }
# sshd requires this file to be owned by and readable only by SYSTEM/Administrators
$acl = Get-Acl $ak
$acl.SetAccessRuleProtection($true, $false)
foreach ($rule in @($acl.Access)) { $acl.RemoveAccessRule($rule) | Out-Null }
$adminsSid = New-Object System.Security.Principal.SecurityIdentifier('S-1-5-32-544')
$systemSid = New-Object System.Security.Principal.SecurityIdentifier('S-1-5-18')
$acl.SetOwner($adminsSid)
$acl.AddAccessRule((New-Object System.Security.AccessControl.FileSystemAccessRule($adminsSid, 'FullControl', 'Allow')))
$acl.AddAccessRule((New-Object System.Security.AccessControl.FileSystemAccessRule($systemSid, 'FullControl', 'Allow')))
Set-Acl -Path $ak -AclObject $acl
Write-Output 'OK'