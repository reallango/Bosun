$ErrorActionPreference = 'Stop'
$ak = Join-Path (Join-Path $env:ProgramData 'ssh') 'administrators_authorized_keys'
$keep = {{publicKeyBody:psq}}
$drop = @({{bodies:ps}})
if (-not (Test-Path $ak)) {
  Write-Output 'BOSUN_NOFILE'
} else {
  $lines = [System.IO.File]::ReadAllLines($ak)
  if (-not ($lines | Where-Object { $_.Contains($keep) })) {
    Write-Output 'BOSUN_NEWKEY_MISSING'
  } else {
    $kept = New-Object System.Collections.Generic.List[string]
    $removed = 0
    foreach ($l in $lines) {
      $parts = $l.Trim() -split '\s+'
      if ($parts.Count -ge 2 -and -not $l.Contains($keep) -and ($drop -ccontains $parts[1])) { $removed++; continue }
      $kept.Add($l)
    }
    $ok = $true
    if ($removed -gt 0) {
      Copy-Item -Path $ak -Destination ($ak + '.bosun-bak') -Force
      [System.IO.File]::WriteAllLines($ak, $kept.ToArray(), (New-Object System.Text.UTF8Encoding($false)))
      if (-not ([System.IO.File]::ReadAllLines($ak) | Where-Object { $_.Contains($keep) })) {
        Copy-Item -Path ($ak + '.bosun-bak') -Destination $ak -Force
        $ok = $false
        Write-Output 'BOSUN_RESTORED'
      }
    }
    if ($ok) { Write-Output ('BOSUN_REMOVED=' + $removed) }
  }
}