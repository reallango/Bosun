# File Manager (Windows): extract an archive into a folder. Parameters: path (the archive), to (the folder), jail,
# force_readonly. Every member name is checked before anything is written (no absolute paths, drive letters, "..",
# alternate-data-stream colons, reserved device names, trailing dots or spaces), the whole archive is held to the entry,
# total-size and compression-ratio limits, and a link member is skipped with a reason. The archive is extracted into a
# temporary folder beside the destination and only then merged in, so a broken or hostile archive leaves no half tree.
$ErrorActionPreference = 'Stop'

# Refuse before a move when a file would replace a read-only file without force_readonly, or when a file would replace a
# folder (or the other way round). It touches nothing.
function Assert-BosunMergeSafe {
  param([string]$Source, [string]$Destination, [switch]$ForceReadOnly)
  if (-not (Test-BosunExists $Destination)) { return }
  if (Test-BosunLink $Destination) { throw 'refusing to write through a link' }
  $sourceDir = Test-BosunIsDir $Source
  $destDir = Test-BosunIsDir $Destination
  if ($sourceDir -ne $destDir) {
    $kind = 'file'
    if ($destDir) { $kind = 'folder' }
    throw ('cannot replace ' + (Get-BosunLeafName $Destination) + ': a ' + $kind + ' with that name exists')
  }
  if (-not $sourceDir) {
    if ((Test-BosunReadOnly $Destination) -and (-not $ForceReadOnly)) {
      throw ('"' + (Get-BosunLeafName $Destination) + '" is read-only; choose force_readonly to replace it')
    }
    return
  }
  $di = New-Object -TypeName System.IO.DirectoryInfo -ArgumentList (Get-BosunLongPath $Source)
  foreach ($e in $di.EnumerateFileSystemInfos()) {
    Assert-BosunMergeSafe (Join-BosunPath $Source $e.Name) (Join-BosunPath $Destination $e.Name) -ForceReadOnly:$ForceReadOnly
  }
}

# Move an extracted tree into place. Both sides are folders here; a missing destination child is renamed in one step, an
# existing folder is merged and an existing file is replaced through File.Replace.
function Merge-BosunExtractedTree {
  param([string]$Source, [string]$Destination, $Touched, [switch]$ForceReadOnly)
  if (-not (Test-BosunExists $Destination)) {
    Move-BosunPath $Source $Destination
    [void]$Touched.Add($Destination)
    return
  }
  $di = New-Object -TypeName System.IO.DirectoryInfo -ArgumentList (Get-BosunLongPath $Source)
  foreach ($e in $di.EnumerateFileSystemInfos()) {
    $from = Join-BosunPath $Source $e.Name
    $to = Join-BosunPath $Destination $e.Name
    if (Test-BosunIsDir $from) {
      Merge-BosunExtractedTree $from $to $Touched -ForceReadOnly:$ForceReadOnly
    } elseif (Test-BosunExists $to) {
      Move-BosunTempIntoPlace $from $to -ForceReadOnly:$ForceReadOnly
      [void]$Touched.Add($to)
    } else {
      Move-BosunPath $from $to
      [void]$Touched.Add($to)
    }
  }
  try { [IO.Directory]::Delete((Get-BosunLongPath $Source), $false) } catch { }
}

# True when any folder or file below the root is a reparse point. The extraction folder is fresh, so this is a last
# check that no link slipped past the member filter.
function Test-BosunTreeHasLink([string]$Root) {
  $stack = New-Object System.Collections.Stack
  $stack.Push($Root)
  while ($stack.Count -gt 0) {
    $dir = [string]$stack.Pop()
    $di = New-Object -TypeName System.IO.DirectoryInfo -ArgumentList (Get-BosunLongPath $dir)
    foreach ($e in $di.EnumerateFileSystemInfos()) {
      if (($e.Attributes -band [IO.FileAttributes]::ReparsePoint) -ne 0) { return $true }
      if (($e.Attributes -band [IO.FileAttributes]::Directory) -ne 0) { $stack.Push((Join-BosunPath $dir $e.Name)) }
    }
  }
  return $false
}

# The type and size of every tar member, from `tar -tvf`. The name comes from `tar -tf`; the two listings are in the
# same order. An unparsable size counts as 0, and the extraction still checks the bytes it writes.
function Get-BosunTarMembers([string]$Tar, [string]$Archive, [int]$MaxLines = 0) {
  $folder = Get-BosunParentPath $Archive
  $leaf = ConvertTo-BosunArg (Get-BosunLeafName $Archive)
  $names = Invoke-BosunTar $Tar ('-tf ' + $leaf) $folder $MaxLines
  if ($names.code -ne 0 -and -not $names.truncated) { throw 'cannot read the archive' }
  $verbose = Invoke-BosunTar $Tar ('-tvf ' + $leaf) $folder $MaxLines
  if ($verbose.code -ne 0 -and -not $verbose.truncated) { throw 'cannot read the archive' }
  $nameList = New-Object System.Collections.Generic.List[string]
  foreach ($line in [regex]::Split($names.stdout, '\r?\n')) { if ($line.Length -gt 0) { [void]$nameList.Add($line) } }
  $lineList = New-Object System.Collections.Generic.List[string]
  foreach ($line in [regex]::Split($verbose.stdout, '\r?\n')) { if ($line.Length -gt 0) { [void]$lineList.Add($line) } }
  if ($lineList.Count -ne $nameList.Count) { throw 'cannot read the archive' }
  $members = New-Object System.Collections.Generic.List[object]
  $i = 0
  while ($i -lt $nameList.Count) {
    $line = $lineList[$i]
    $type = $line.Substring(0, 1)
    $size = [int64]0
    $m = [regex]::Match($line, '^(\S+).*?\s+(\d+)\s+(?:\w{3}\s+\d+\s+[\d:]+|\w{3}\s+\d+\s+\d{4}|\d{4}-\d{2}-\d{2}\s+[\d:]+)\s')
    if ($m.Success) { $size = [int64]$m.Groups[2].Value }
    [void]$members.Add([ordered]@{ name = $nameList[$i]; type = $type; size = $size })
    $i++
  }
  return $members
}

try {
  $jail = Get-BosunJailPath
  $path = Get-BosunParam 'path' ''
  $to = Get-BosunParam 'to' ''
  $force = (Get-BosunParam 'force_readonly' 'false') -eq 'true'

  $archive = Resolve-BosunReadPath $path $jail
  if (-not (Test-BosunExists $archive) -or (Test-BosunIsDir $archive)) { throw 'not a file' }
  $folder = Resolve-BosunFolderPath $to $jail
  $kind = Get-BosunArchiveKind $archive
  if ($kind.Length -eq 0) { throw 'unknown archive type' }
  Remove-BosunStaleTemps $folder 'extract'
  Remove-BosunStaleTemps $folder ''

  $tar = $null
  if ($kind -eq 'zip') { Add-BosunZipAssembly }
  else {
    $tar = Get-BosunTarPath
    if ([string]::IsNullOrEmpty($tar)) { throw 'tar is not available on this host' }
  }

  $limits = Get-BosunArchiveLimits
  $archiveSize = [int64](New-Object System.IO.FileInfo -ArgumentList (Get-BosunLongPath $archive)).Length
  $skipped = New-Object System.Collections.Generic.List[object]
  $safeNames = New-Object System.Collections.Generic.List[string]
  $safeDirs = New-Object System.Collections.Generic.List[string]
  $tarFiles = New-Object System.Collections.Generic.List[string]
  $total = [int64]0
  $entries = 0
  $tmp = New-BosunTempDir $folder 'extract'
  $listFile = $null
  try {
    if ($kind -eq 'zip') {
      $zip = [System.IO.Compression.ZipFile]::OpenRead((Get-BosunLongPath $archive))
      try {
        foreach ($entry in $zip.Entries) {
          $entries++
          if ($entries -gt $limits.entries) { throw ('the archive has more than ' + [string]$limits.entries + ' members') }
          $relative = ConvertTo-BosunMemberPath $entry.FullName
          if ($relative.Length -eq 0) { continue }
          [void](Resolve-BosunMemberPath $tmp $entry.FullName $jail)
          $isDir = $entry.FullName.EndsWith('/') -or $entry.Name.Length -eq 0
          $unixType = [int]((($entry.ExternalAttributes -shr 16) -band 0xF000))
          if ($unixType -eq 0xA000) {
            [void]$skipped.Add([ordered]@{ name = $entry.FullName; reason = 'link (not extracted)' })
            continue
          }
          if (-not $isDir) {
            $total += [int64]$entry.Length
            if ($total -gt $limits.total) { throw ('the archive expands to more than ' + [string]$limits.total + ' bytes') }
          }
          [void]$safeNames.Add($entry.FullName)
        }
      } finally {
        $zip.Dispose()
      }
      if ($archiveSize -gt 0 -and $total -gt $limits.ratioFloor -and $total -gt ($archiveSize * $limits.ratio)) {
        throw 'the archive looks like a compression bomb (its members are far larger than the archive)'
      }
      $written = [int64]0
      $zip = [System.IO.Compression.ZipFile]::OpenRead((Get-BosunLongPath $archive))
      try {
        foreach ($entry in $zip.Entries) {
          if (-not $safeNames.Contains($entry.FullName)) { continue }
          $target = Resolve-BosunMemberPath $tmp $entry.FullName $jail
          $isDir = $entry.FullName.EndsWith('/') -or $entry.Name.Length -eq 0
          if ($isDir) {
            [void][IO.Directory]::CreateDirectory((Get-BosunLongPath $target))
            continue
          }
          $parent = Get-BosunParentPath $target
          if (-not [string]::Equals($parent, $tmp, [StringComparison]::OrdinalIgnoreCase)) {
            [void][IO.Directory]::CreateDirectory((Get-BosunLongPath $parent))
          }
          $input = $entry.Open()
          try {
            $output = [IO.File]::Open((Get-BosunLongPath $target), [IO.FileMode]::CreateNew, [IO.FileAccess]::Write, [IO.FileShare]::None)
            try {
              $buffer = New-Object byte[] 1048576
              while ($true) {
                $n = $input.Read($buffer, 0, $buffer.Length)
                if ($n -le 0) { break }
                $written += $n
                if ($written -gt $limits.total) { throw ('the archive expands to more than ' + [string]$limits.total + ' bytes') }
                $output.Write($buffer, 0, $n)
              }
            } finally { $output.Dispose() }
          } finally { $input.Dispose() }
        }
      } finally {
        $zip.Dispose()
      }
    } else {
      $members = @(Get-BosunTarMembers $tar $archive ($limits.entries + 1))
      foreach ($member in $members) {
        $entries++
        if ($entries -gt $limits.entries) { throw ('the archive has more than ' + [string]$limits.entries + ' members') }
        $relative = ConvertTo-BosunMemberPath $member.name
        if ($relative.Length -eq 0) { continue }
        [void](Resolve-BosunMemberPath $tmp $member.name $jail)
        if ($member.type -eq 'l' -or $member.type -eq 'h') {
          [void]$skipped.Add([ordered]@{ name = $member.name; reason = 'link (not extracted)' })
          continue
        }
        if ($member.type -ne '-' -and $member.type -ne 'd') {
          [void]$skipped.Add([ordered]@{ name = $member.name; reason = 'special file (not extracted)' })
          continue
        }
        if ($member.type -eq '-') {
          $total += [int64]$member.size
          if ($total -gt $limits.total) { throw ('the archive expands to more than ' + [string]$limits.total + ' bytes') }
        }
        $isDirMember = $member.type -eq 'd' -or $member.name.EndsWith('/') -or $member.name.EndsWith('\')
        if ($isDirMember) { [void]$safeDirs.Add($member.name) }
        elseif ($member.type -eq '-') { [void]$tarFiles.Add($member.name) }
      }
      if ($kind -eq 'tar.gz' -and $archiveSize -gt 0 -and $total -gt $limits.ratioFloor -and $total -gt ($archiveSize * $limits.ratio)) {
        throw 'the archive looks like a compression bomb (its members are far larger than the archive)'
      }
      if ($tarFiles.Count -gt 0) {
        foreach ($fileName in $tarFiles) {
          $fileTarget = Resolve-BosunMemberPath $tmp $fileName $jail
          $fileParent = Get-BosunParentPath $fileTarget
          if (-not [string]::Equals($fileParent, $tmp, [StringComparison]::OrdinalIgnoreCase)) {
            [void][IO.Directory]::CreateDirectory((Get-BosunLongPath $fileParent))
          }
        }
        $listFile = New-BosunTempFile ([IO.Path]::GetTempPath()) 'extract-list'
        $bytes = [Text.Encoding]::UTF8.GetBytes(($tarFiles -join [string][char]0) + [string][char]0)
        [IO.File]::WriteAllBytes((Get-BosunLongPath $listFile), $bytes)
        # Extract files one by one; passing a directory name would let tar recurse into links it did not list.
        $run = Invoke-BosunTar $tar ('-xf ' + (ConvertTo-BosunArg (Get-BosunLeafName $archive)) + ' -C ' + (ConvertTo-BosunArg $tmp) + ' --null -T ' + (ConvertTo-BosunArg $listFile)) (Get-BosunParentPath $archive)
        if ($run.code -ne 0) { throw 'cannot extract the archive' }
      }
      foreach ($dirName in $safeDirs) {
        $dirTarget = Resolve-BosunMemberPath $tmp $dirName $jail
        [void][IO.Directory]::CreateDirectory((Get-BosunLongPath $dirTarget))
      }
    }

    if (Test-BosunTreeHasLink $tmp) { throw 'the archive contains a link' }
    # The tar listing size is best effort; measure what actually landed so a listing this script cannot parse still
    # cannot exceed the cap or slip past the compression-bomb guard.
    $actualTotal = Get-BosunFolderSize $tmp
    if ($actualTotal -gt $limits.total) { throw ('the archive expands to more than ' + [string]$limits.total + ' bytes') }
    if ($kind -eq 'tar.gz' -and $archiveSize -gt 0 -and $actualTotal -gt $limits.ratioFloor -and $actualTotal -gt ($archiveSize * $limits.ratio)) {
      throw 'the archive looks like a compression bomb (its members are far larger than the archive)'
    }

    $top = New-Object System.Collections.Generic.List[string]
    $tmpName = Get-BosunLeafName $tmp
    $di = New-Object -TypeName System.IO.DirectoryInfo -ArgumentList (Get-BosunLongPath $tmp)
    foreach ($e in $di.EnumerateFileSystemInfos()) {
      if ([string]::Equals($e.Name, $tmpName, [StringComparison]::OrdinalIgnoreCase)) { throw 'the archive contains the extraction folder name' }
      [void]$top.Add($e.Name)
    }
    foreach ($name in $top) {
      Assert-BosunMergeSafe (Join-BosunPath $tmp $name) (Join-BosunPath $folder $name) -ForceReadOnly:$force
    }
    $touched = New-Object System.Collections.Generic.List[string]
    foreach ($name in $top) {
      $from = Join-BosunPath $tmp $name
      $dest = Join-BosunPath $folder $name
      if (Test-BosunIsDir $from) { Merge-BosunExtractedTree $from $dest $touched -ForceReadOnly:$force }
      else {
        if (Test-BosunExists $dest) { Move-BosunTempIntoPlace $from $dest -ForceReadOnly:$force }
        else { Move-BosunPath $from $dest }
        [void]$touched.Add($dest)
      }
    }

    $message = 'Extracted to ' + (Get-BosunLeafName $folder)
    if ($skipped.Count -gt 0) {
      $word = ' entries'
      if ($skipped.Count -eq 1) { $word = ' entry' }
      $message = $message + '; ' + [string]$skipped.Count + $word + ' skipped'
    }
    $body = [ordered]@{
      ok = $true
      path = $folder
      touched = $touched.ToArray()
      message = $message
    }
    if ($skipped.Count -gt 0) { $body['skipped'] = $skipped.ToArray() }
    Write-BosunJson (ConvertTo-BosunJson $body)
    Write-BosunProtocol ('DONE ' + $message)
  } finally {
    if (-not [string]::IsNullOrEmpty($listFile)) { try { [IO.File]::Delete((Get-BosunLongPath $listFile)) } catch { } }
    if (Test-BosunExists $tmp) { try { Remove-BosunItem $tmp -Recursive -ForceReadOnly } catch { } }
  }
} catch {
  Exit-BosunFailure $_
}
