$ErrorActionPreference = 'Stop'
$acct = {{account:psq}}
$user = Get-LocalUser -Name $acct -ErrorAction SilentlyContinue
if (-not $user) {
  $sec = ConvertTo-SecureString {{adminPassword:psq}} -AsPlainText -Force
  New-LocalUser -Name $acct -Password $sec -PasswordNeverExpires -AccountNeverExpires -Description 'Bosun service account' | Out-Null
  Write-Output 'CREATED'
} else {
  Write-Output 'EXISTS'
}
$admins = Get-LocalGroup -SID 'S-1-5-32-544'
$isMember = Get-LocalGroupMember -Group $admins | Where-Object { $_.Name -eq $acct -or $_.Name -like ('*\' + $acct) }
if (-not $isMember) { Add-LocalGroupMember -Group $admins -Member $acct }
# Hide the account from the local login screen (Winlogon SpecialAccounts)
$winlogon = 'HKLM:\SOFTWARE\Microsoft\Windows NT\CurrentVersion\Winlogon\SpecialAccounts\UserList'
New-Item -Path $winlogon -Force | Out-Null
New-ItemProperty -Path $winlogon -Name $acct -Value 0 -PropertyType DWord -Force | Out-Null
Write-Output 'READY'