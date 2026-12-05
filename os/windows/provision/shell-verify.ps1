$ErrorActionPreference = 'Stop'
$id = [System.Security.Principal.WindowsIdentity]::GetCurrent()
Write-Output ('WHOAMI ' + $id.Name)
Write-Output ('ADMIN ' + ([System.Security.Principal.WindowsPrincipal]$id).IsInRole([System.Security.Principal.WindowsBuiltInRole]::Administrator))
$names = @()
foreach ($g in $id.Groups) { try { $names += $g.Translate([System.Security.Principal.NTAccount]).Value } catch { $names += $g.Value } }
Write-Output ('GROUPS ' + ($names -join ';'))
Write-Output ('HIGH ' + [bool](whoami /groups | Select-String 'S-1-16-12288' -Quiet))
try { $f = Join-Path $env:windir 'bosun-write-test.tmp'; [System.IO.File]::WriteAllText($f, 'x'); Remove-Item $f -Force; Write-Output 'WRITE_WINDIR YES' } catch { Write-Output 'WRITE_WINDIR NO' }
try { [System.IO.File]::ReadAllText((Join-Path $env:ProgramData 'ssh\administrators_authorized_keys')) | Out-Null; Write-Output 'READ_ADMIN_KEYS YES' } catch { Write-Output 'READ_ADMIN_KEYS NO' }