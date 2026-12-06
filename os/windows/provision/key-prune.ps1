$ErrorActionPreference = 'Stop'
$ak = Join-Path (Join-Path $env:ProgramData 'ssh') 'administrators_authorized_keys'
$key = {{publicKey:psq}}
$label = {{label:psq}}
$suffix = {{accountSuffix:psq}}
$body = ($key.Trim() -split '\s+')[1]
if (-not (Test-Path $ak)) {
  Write-Output 'BOSUN_NOFILE'
} else {
  $lines = [System.IO.File]::ReadAllLines($ak)
  if (-not ($lines | Where-Object { $_.Contains($body) })) {
    Write-Output 'BOSUN_NEWKEY_MISSING'
  } else {
    $keep = New-Object System.Collections.Generic.List[string]
    $removed = 0
    $lookalike = 0
    foreach ($l in $lines) {
      $t = $l.Trim()
      if ($t -ne '' -and -not $t.Contains($body)) {
        $last = ($t -split '\s+')[-1]
        if ($last -ceq $label) { $removed++; continue }
        if ($last.EndsWith($suffix, [System.StringComparison]::Ordinal)) { $lookalike++; Write-Output ('BOSUN_CAND ' + ($t -split '\s+')[1] + ' ' + $last) }
      }
      $keep.Add($l)
    }
    $ok = $true
    if ($removed -gt 0) {
      Copy-Item -Path $ak -Destination ($ak + '.bosun-bak') -Force
      [System.IO.File]::WriteAllLines($ak, $keep.ToArray(), (New-Object System.Text.UTF8Encoding($false)))
      $verify = [System.IO.File]::ReadAllLines($ak)
      if (-not ($verify | Where-Object { $_.Contains($body) })) {
        Copy-Item -Path ($ak + '.bosun-bak') -Destination $ak -Force
        $ok = $false
        Write-Output 'BOSUN_RESTORED'
      }
    }
    if ($ok) {
      Write-Output ('BOSUN_REMOVED=' + $removed)
      Write-Output ('BOSUN_LOOKALIKE=' + $lookalike)
    }
  }
}