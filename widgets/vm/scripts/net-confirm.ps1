# Virtual Machines (Windows): keep a host-network change that is waiting for its rollback task. The risky switch action
# starts a detached scheduled task that removes the switch unless the confirm marker exists; the job confirms once it
# sees the host still answers, and this action lets a person (or an AI) confirm explicitly. With nothing pending it is a
# no-op success.
# ASCII only: PowerShell 5.1 reads a BOM-less .ps1 as ANSI.
$ErrorActionPreference = 'SilentlyContinue'
$pending = 'C:\ProgramData\Bosun\net-pending'
if (-not (Test-Path -LiteralPath $pending)) { Write-Output 'DONE No network change is waiting for confirmation; nothing changed.'; exit 0 }
$line = Get-Content -LiteralPath $pending -TotalCount 1
$token = ([string]$line).Split('|')[0]
if ($token -notmatch '^[A-Za-z0-9._-]+$') {
  Remove-Item -LiteralPath $pending -Force -ErrorAction SilentlyContinue
  Write-Output 'DONE No usable pending change was found; nothing changed.'
  exit 0
}
NwConfirm $token
Write-Output ('DONE Kept the pending network change (' + $token + ').')
