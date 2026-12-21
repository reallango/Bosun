# File Manager (Windows): the places shown in the browser's sidebar. Parameters: roots (comma or newline separated),
# jail. A place outside the jail is left out instead of failing the whole listing.
# The unchanged POSIX default ("/,/home,/srv,/var/log,/tmp") means "the drives this jail covers": every ready fixed,
# removable or network drive whose root is inside the jail. When the jail is a folder on a drive (C:\Users) no drive
# root is inside it, so the jail itself is the one place shown.
$ErrorActionPreference = 'Stop'

function Add-BosunRoot($items, [string]$path, [string]$name) {
  $vol = Get-BosunVolumeInfo $path
  $entry = [ordered]@{
    name = $name
    path = $path
    label = $vol.label
    drive = $vol.drive
    free = $vol.free
    total = $vol.total
  }
  [void]$items.Add((ConvertTo-BosunJson $entry))
}

try {
  $jail = Get-BosunJailPath
  $default = '/,/home,/srv,/var/log,/tmp'
  $roots = Get-BosunParam 'roots' $default
  $items = New-Object System.Collections.Generic.List[string]
  $isDefault = [string]::IsNullOrWhiteSpace($roots) -or [string]::Equals($roots.Trim(), $default, [StringComparison]::OrdinalIgnoreCase)
  if ($isDefault) {
    foreach ($d in [IO.DriveInfo]::GetDrives()) {
      $type = Get-BosunDriveTypeName $d.DriveType
      if (-not ($type -eq 'fixed' -or $type -eq 'removable' -or $type -eq 'network')) { continue }
      if (-not $d.IsReady) { continue }
      $root = $d.Name
      if (-not (Test-BosunInJail $root $jail)) { continue }
      Add-BosunRoot $items $root (Get-BosunLeafName $root)
    }
    if ($items.Count -eq 0) {
      Add-BosunRoot $items $jail (Get-BosunLeafName $jail)
    }
  } else {
    foreach ($r in ($roots -split "[,`r`n]+")) {
      if ([string]::IsNullOrWhiteSpace($r)) { continue }
      $normal = $null
      try { $normal = ConvertTo-BosunNormalPath $r.Trim() } catch { continue }
      $real = $null
      try { $real = Resolve-BosunFinalPath $normal } catch { continue }
      if (-not (Test-BosunInJail $real $jail)) { continue }
      $di = $null
      try { $di = New-Object -TypeName System.IO.DirectoryInfo -ArgumentList (Get-BosunLongPath $real) } catch { continue }
      if (-not $di.Exists) { continue }
      Add-BosunRoot $items $real (Get-BosunLeafName $real)
    }
  }
  Write-BosunJson ('{"roots":[' + ($items -join ',') + ']}')
} catch {
  Exit-BosunFailure $_
}
