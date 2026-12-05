$cfg = Join-Path $env:ProgramData 'ssh\sshd_config'
$lines = if (Test-Path $cfg) { Get-Content $cfg } else { @() }
$found = $false
$out = foreach ($l in $lines) {
  if ($l -match '^\s*#?\s*PasswordAuthentication\s') { $found = $true; 'PasswordAuthentication yes' }
  else { $l }
}
if (-not $found) { $out += 'PasswordAuthentication yes' }
Set-Content -Path $cfg -Value $out
Write-Output 'OK'
Restart-Service sshd -ErrorAction SilentlyContinue