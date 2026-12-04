# Virtual Machines (Windows): keep a host-network change that is waiting for its rollback task. The risky switch action
# starts a detached scheduled task and returns; this action runs as its follow-up over a NEW SSH connection (the page's
# "Keep the change" button also calls it). Running at all proves the new connection works; it still checks the default
# route and the SSH address before writing the marker. With nothing pending it reports an error, so a caller that
# retries a dropped action does not mistake an old, absent pending change for a confirmation.
# ASCII only: PowerShell 5.1 reads a BOM-less .ps1 as ANSI.
$ErrorActionPreference = 'SilentlyContinue'
$pending = Join-Path $script:NwStateDir 'net-pending'
if (-not (Test-Path -LiteralPath $pending)) { Write-Output 'ERROR: No network change is waiting for confirmation; nothing changed.'; exit 1 }
if (-not (NwProbe)) { Write-Output 'ERROR: the host has no default route or no SSH address; not confirming, so the rollback task will run.'; exit 1 }
$line = Get-Content -LiteralPath $pending -TotalCount 1
$pendingToken = ([string]$line).Split('|')[0]
$token = $env:BOSUN_PARAM_token
if ($token) {
  if ($token -notmatch '^[A-Za-z0-9._-]+$') { Write-Output 'ERROR: the token is not valid.'; exit 1 }
  if ($token -ne $pendingToken) { Write-Output ('ERROR: the pending change is ' + $pendingToken + ', not ' + $token + '; not confirming.'); exit 1 }
} else { $token = $pendingToken }
if ($token -notmatch '^[A-Za-z0-9._-]+$') {
  Remove-Item -LiteralPath $pending -Force -ErrorAction SilentlyContinue
  Write-Output 'DONE No usable pending change was found; nothing changed.'
  exit 0
}
NwConfirm $token
Write-Output ('DONE Kept the pending network change (' + $token + ').')
