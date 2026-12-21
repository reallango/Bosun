# File Manager (Windows): create a tar, tar.gz or zip archive from items in one folder. Parameters: paths (one absolute
# path per line), path (one item), dir (where the archive goes), name (archive name without or with its extension),
# format, jail, overwrite. The archive is written to a temporary name and renamed on success. zip uses
# System.IO.Compression; tar and tar.gz need tar.exe (bsdtar, Windows 10 1803 / Server 2019 or later). A junction or
# symbolic link is never followed: it is skipped and reported in `skipped`, like the copy and move scripts.
$ErrorActionPreference = 'Stop'
try {
  $jail = Get-BosunJailPath
  $dir = Get-BosunParam 'dir' ''
  $name = Get-BosunParam 'name' ''
  $format = Get-BosunParam 'format' 'tar.gz'
  $overwrite = (Get-BosunParam 'overwrite' 'false') -eq 'true'

  if (-not ($format -eq 'tar' -or $format -eq 'tar.gz' -or $format -eq 'zip')) { throw 'format must be tar, tar.gz or zip' }
  if (-not (Test-BosunValidName $name)) { throw 'invalid archive name' }
  if ($format -eq 'tar') {
    if (-not $name.ToLowerInvariant().EndsWith('.tar')) { $name = $name + '.tar' }
  } elseif ($format -eq 'tar.gz') {
    if (-not ($name.ToLowerInvariant().EndsWith('.tar.gz') -or $name.ToLowerInvariant().EndsWith('.tgz'))) { $name = $name + '.tar.gz' }
  } else {
    if (-not $name.ToLowerInvariant().EndsWith('.zip')) { $name = $name + '.zip' }
  }
  if (-not (Test-BosunValidName $name)) { throw 'invalid archive name' }

  $folder = Resolve-BosunFolderPath $dir $jail
  Remove-BosunStaleTemps $folder 'archive'
  Remove-BosunStaleTemps $folder ''
  $dest = Resolve-BosunDestPath (Join-BosunPath $folder $name) $jail
  if ((Test-BosunExists $dest) -or (Test-BosunLink $dest)) {
    if (-not $overwrite) { throw 'exists' }
    if (Test-BosunLink $dest) { throw 'refusing to write through a link' }
    if (Test-BosunIsDir $dest) { throw 'a folder with that name exists' }
  }

  $sources = Get-BosunSourcePaths (Get-BosunParam 'path' '') (Get-BosunParam 'paths' '')
  if ($sources.Count -eq 0) { throw 'choose at least one item' }

  $parent = ''
  $selected = New-Object System.Collections.Generic.List[string]
  foreach ($line in $sources) {
    $src = Resolve-BosunItemPath $line $jail
    $sp = Get-BosunParentPath $src
    if ($parent.Length -eq 0) { $parent = $sp }
    elseif (-not [string]::Equals($parent, $sp, [StringComparison]::OrdinalIgnoreCase)) { throw 'all items must be in one folder' }
    [void]$selected.Add($src)
  }
  foreach ($src in $selected) {
    if ([string]::Equals($src.TrimEnd('\'), $parent.TrimEnd('\'), [StringComparison]::OrdinalIgnoreCase)) {
      throw 'choose items inside a folder, not a drive or share root'
    }
  }
  if (-not (Test-BosunInJail $dest $parent)) { throw 'the archive must be in the same folder as the items' }

  $items = New-Object System.Collections.Generic.List[object]
  $skipped = New-Object System.Collections.Generic.List[object]
  foreach ($src in $selected) { Get-BosunArchiveItems $src (Get-BosunLeafName $src) $items $skipped }
  # Replacing an archive inside a selected folder must not archive the old archive into the new one.
  for ($i = $items.Count - 1; $i -ge 0; $i--) {
    if ([string]::Equals([string]$items[$i].path, $dest, [StringComparison]::OrdinalIgnoreCase)) { $items.RemoveAt($i) }
  }
  if ($items.Count -eq 0) { throw 'the selection contains only links, and links are not archived' }

  $tar = $null
  if ($format -eq 'zip') { Add-BosunZipAssembly }
  else {
    $tar = Get-BosunTarPath
    if ([string]::IsNullOrEmpty($tar)) { throw 'tar is not available on this host; choose the zip format' }
  }

  $tmpDir = New-BosunTempDir $folder 'archive'
  $tmpLeaf = 'archive.tar'
  if ($format -eq 'zip') { $tmpLeaf = 'archive.zip' }
  $tmp = Join-BosunPath $tmpDir $tmpLeaf
  $listFile = Join-BosunPath $tmpDir 'list'
  try {
    if ($format -eq 'zip') {
      $zip = [System.IO.Compression.ZipFile]::Open($tmp, [System.IO.Compression.ZipArchiveMode]::Create)
      try {
        foreach ($item in $items) {
          if ($item.dir) {
            [void]$zip.CreateEntry(($item.name.TrimEnd('/') + '/'))
          } else {
            if (Test-BosunLink $item.path) { throw 'a selected item became a link' }
            [void][System.IO.Compression.ZipFileExtensions]::CreateEntryFromFile(
              $zip, (Get-BosunLongPath $item.path), $item.name, [System.IO.Compression.CompressionLevel]::Optimal)
          }
        }
      } finally {
        $zip.Dispose()
      }
    } else {
      $lines = New-Object System.Collections.Generic.List[string]
      foreach ($item in $items) {
        if (Test-BosunLink $item.path) { throw 'a selected item became a link' }
        [void]$lines.Add($item.name)
      }
      $bytes = [Text.Encoding]::UTF8.GetBytes(($lines -join [string][char]0) + [string][char]0)
      [IO.File]::WriteAllBytes((Get-BosunLongPath $listFile), $bytes)
      $flag = '-cf'
      if ($format -eq 'tar.gz') { $flag = '-czf' }
      $exclude = ''
      $parentPrefix = $parent.TrimEnd('\') + '\'
      if ($tmpDir.StartsWith($parentPrefix, [StringComparison]::OrdinalIgnoreCase)) {
        $relativeTemp = $tmpDir.Substring($parentPrefix.Length).Replace('\', '/')
        if ($relativeTemp.Length -gt 0) { $exclude = $exclude + ' --exclude ' + (ConvertTo-BosunArg $relativeTemp) }
      }
      if ($dest.StartsWith($parentPrefix, [StringComparison]::OrdinalIgnoreCase)) {
        $relativeDest = $dest.Substring($parentPrefix.Length).Replace('\', '/')
        if ($relativeDest.Length -gt 0) { $exclude = $exclude + ' --exclude ' + (ConvertTo-BosunArg $relativeDest) }
      }
      $arguments = $flag + ' ' + (ConvertTo-BosunArg $tmpLeaf) + ' --norecurse' + $exclude + ' -C ' + (ConvertTo-BosunArg $parent) + ' --null -T ' + (ConvertTo-BosunArg $listFile)
      $run = Invoke-BosunTar $tar $arguments $tmpDir
      if ($run.code -ne 0) { throw 'cannot create the archive' }
    }
    Move-BosunTempIntoPlace $tmp $dest -ForceReadOnly:$overwrite
  } finally {
    if (Test-BosunExists $tmpDir) { try { Remove-BosunItem $tmpDir -Recursive -ForceReadOnly } catch { } }
  }

  $fi = New-Object System.IO.FileInfo -ArgumentList (Get-BosunLongPath $dest)
  $message = 'Created archive ' + (Get-BosunLeafName $dest)
  if ($skipped.Count -gt 0) {
    $word = ' links'
    if ($skipped.Count -eq 1) { $word = ' link' }
    $message = $message + '; ' + [string]$skipped.Count + $word + ' not archived'
  }
  $body = [ordered]@{
    ok = $true
    path = $dest
    size = [int64]$fi.Length
    touched = @($dest)
    warning = ''
    message = $message
  }
  if ($skipped.Count -gt 0) { $body['skipped'] = $skipped.ToArray() }
  Write-BosunJson (ConvertTo-BosunJson $body)
  Write-BosunProtocol ('DONE ' + $message)
} catch {
  Exit-BosunFailure $_
}
