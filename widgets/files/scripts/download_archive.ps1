# File Manager (Windows): stream a zip or tar.gz of the selected items. Parameters: paths (one absolute path per line) or
# path, jail, format. This runs through the level-33 Windows stream bootstrap, so it writes to $out (a FileStream over the
# Win32 stdout handle, never [Console]::OpenStandardOutput) and calls Set-BosunBodyStarted before the first body byte.
# The archive is built into a temporary folder in the system temp folder, streamed, and deleted on completion or cancel.
# A link is never followed: it is skipped and reported on stderr. The 2 GB cap matches the download action's maxBytes.
$ErrorActionPreference = 'Stop'
$bodyStarted = $false
$tmp = $null
$tmpDir = $null
$listFile = $null
try {
  $jail = Get-BosunJailPath
  $format = Get-BosunParam 'format' 'tar.gz'
  if (-not ($format -eq 'tar.gz' -or $format -eq 'zip')) { throw 'unknown archive format' }
  $tempDir = [IO.Path]::GetTempPath()
  Remove-BosunStaleTemps $tempDir ''
  $sources = Get-BosunSourcePaths (Get-BosunParam 'path' '') (Get-BosunParam 'paths' '')
  if ($sources.Count -eq 0) { throw 'select at least one item' }

  $parent = ''
  $selected = New-Object System.Collections.Generic.List[string]
  $same = $true
  foreach ($line in $sources) {
    $src = Resolve-BosunItemPath $line $jail
    $sp = Get-BosunParentPath $src
    if ($parent.Length -eq 0) { $parent = $sp }
    elseif (-not [string]::Equals($parent, $sp, [StringComparison]::OrdinalIgnoreCase)) { $same = $false }
    [void]$selected.Add($src)
  }
  if (-not $same) { throw 'select items from one folder to download an archive' }
  foreach ($src in $selected) {
    if ([string]::Equals($src.TrimEnd('\'), $parent.TrimEnd('\'), [StringComparison]::OrdinalIgnoreCase)) {
      throw 'choose items inside a folder, not a drive or share root'
    }
  }

  $items = New-Object System.Collections.Generic.List[object]
  $skipped = New-Object System.Collections.Generic.List[object]
  foreach ($src in $selected) { Get-BosunArchiveItems $src (Get-BosunLeafName $src) $items $skipped }
  if ($items.Count -eq 0) { throw 'the selection contains only links, and links are not archived' }
  foreach ($entry in $skipped) { Write-BosunStep ('Skipped ' + $entry.path + ': ' + $entry.reason) }

  $tar = $null
  if ($format -eq 'zip') { Add-BosunZipAssembly }
  else {
    $tar = Get-BosunTarPath
    if ([string]::IsNullOrEmpty($tar)) { throw 'tar is not available on this host; choose the zip format' }
  }

  $tmpDir = New-BosunTempDir $tempDir 'stream'
  $tmpLeaf = 'files.tar.gz'
  if ($format -eq 'zip') { $tmpLeaf = 'files.zip' }
  $tmp = Join-BosunPath $tmpDir $tmpLeaf
  $listFile = Join-BosunPath $tmpDir 'list'
  if ($format -eq 'zip') {
    $zip = [System.IO.Compression.ZipFile]::Open($tmp, [System.IO.Compression.ZipArchiveMode]::Create)
    try {
      foreach ($item in $items) {
        if ($item.dir) { [void]$zip.CreateEntry(($item.name.TrimEnd('/') + '/')) }
        else {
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
    $exclude = ''
    if ($tmpDir.StartsWith(($parent.TrimEnd('\') + '\'), [StringComparison]::OrdinalIgnoreCase)) {
      $relativeTemp = $tmpDir.Substring(($parent.TrimEnd('\') + '\').Length).Replace('\', '/')
      if ($relativeTemp.Length -gt 0) { $exclude = ' --exclude ' + (ConvertTo-BosunArg $relativeTemp) }
    }
    $run = Invoke-BosunTar $tar ('-czf ' + (ConvertTo-BosunArg $tmpLeaf) + ' --norecurse' + $exclude + ' -C ' + (ConvertTo-BosunArg $parent) + ' --null -T ' + (ConvertTo-BosunArg $listFile)) $tmpDir
    if ($run.code -ne 0) { throw 'cannot create the archive' }
  }

  $fi = New-Object System.IO.FileInfo -ArgumentList (Get-BosunLongPath $tmp)
  if ($fi.Length -gt 2147483648) { throw 'the archive is larger than the 2 GB download limit' }
  $name = $tmpLeaf
  $type = 'application/gzip'
  if ($format -eq 'zip') { $type = 'application/zip' }
  $header = '{"name":' + (ConvertTo-BosunJsonString $name) + ',"type":' + (ConvertTo-BosunJsonString $type) + '}'

  $source = [IO.File]::Open((Get-BosunLongPath $tmp), [IO.FileMode]::Open, [IO.FileAccess]::Read, [IO.FileShare]::Read)
  try {
    Set-BosunBodyStarted
    $bodyStarted = $true
    Write-BosunStreamLine $out $header
    $buffer = New-Object byte[] 1048576
    while ($true) {
      $n = $source.Read($buffer, 0, $buffer.Length)
      if ($n -le 0) { break }
      $out.Write($buffer, 0, $n)
    }
    $out.Flush()
  } finally {
    $source.Dispose()
  }
} catch {
  if (-not $bodyStarted) { Write-BosunStreamError $out (Get-BosunInnerError $_).Message }
  exit 1
} finally {
  if (-not [string]::IsNullOrEmpty($tmpDir)) { try { Remove-BosunItem $tmpDir -Recursive -ForceReadOnly } catch { } }
}
