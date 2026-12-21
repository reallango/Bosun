# File Manager (Windows): receive one upload on stdin. Parameters: dir, name, jail, overwrite, conflict, expected_bytes,
# force_readonly. This runs through the level-33 Windows stream bootstrap: the body is read from $in (a FileStream over
# the Win32 stdin handle, never [Console]::OpenStandardInput), so Set-BosunBodyStarted is called before the first byte is
# consumed. The bytes go to a temporary file in the destination folder with an incremental SHA-256 and are promoted only
# after the whole body arrived, so a broken upload never replaces the file it was uploading. An aborted client looks like
# a normal end of input, so the byte count is held to $env:BOSUN_STREAM_SIZE (the declared Content-Length) and a short
# body deletes the temporary file and exits 3. A name conflict exits 17, which core maps to HTTP 409.
$ErrorActionPreference = 'Stop'
$bodyStarted = $false
try {
  $jail = Get-BosunJailPath
  $dir = Get-BosunParam 'dir' ''
  $name = Get-BosunParam 'name' ''
  $overwrite = (Get-BosunParam 'overwrite' 'false') -eq 'true'
  $conflict = Get-BosunParam 'conflict' ''
  $force = (Get-BosunParam 'force_readonly' 'false') -eq 'true'
  if (-not (Test-BosunValidName $name)) { throw 'invalid file name' }
  $folder = Resolve-BosunFolderPath $dir $jail
  Remove-BosunStaleTemps $folder 'upload'
  Remove-BosunStaleTemps $folder ''
  $dest = Resolve-BosunDestPath (Join-BosunPath $folder $name) $jail

  if (Test-BosunLink $dest) { throw 'the destination is a symbolic link' }
  if (Test-BosunExists $dest) {
    if ($conflict -eq 'skip') {
      Write-BosunStreamLine $out ('{"ok":true,"skipped":true,"path":' + (ConvertTo-BosunJsonString $dest) + ',"message":' + (ConvertTo-BosunJsonString ('Skipped ' + $name + ' (already exists)')) + '}')
      exit 0
    }
    if ($conflict -eq 'keepboth' -or $conflict -eq 'rename') {
      $name = Get-BosunUniqueName $folder $name
      $dest = Join-BosunPath $folder $name
    } else {
      if (-not $overwrite) {
        Write-BosunStreamLine $out '{"error":"exists"}'
        exit 17
      }
      if (Test-BosunIsDir $dest) { throw 'a folder with that name exists' }
      if ((Test-BosunReadOnly $dest) -and (-not $force)) {
        throw ('"' + $name + '" is read-only; choose force_readonly to replace it')
      }
    }
  }

  $tmp = New-BosunTempFile $folder 'upload'
  Set-BosunBodyStarted
  $bodyStarted = $true
  $total = [int64]0
  $digest = $null
  $hasher = [Security.Cryptography.SHA256]::Create()
  try {
    $stream = [IO.File]::Open((Get-BosunLongPath $tmp), [IO.FileMode]::Open, [IO.FileAccess]::Write, [IO.FileShare]::None)
    try {
      $buffer = New-Object byte[] 1048576
      while ($true) {
        $n = $in.Read($buffer, 0, $buffer.Length)
        if ($n -le 0) { break }
        $stream.Write($buffer, 0, $n)
        [void]$hasher.TransformBlock($buffer, 0, $n, $null, 0)
        $total += $n
      }
      $stream.Flush()
    } finally {
      $stream.Dispose()
    }
    [void]$hasher.TransformFinalBlock((New-Object byte[] 0), 0, 0)
    $digest = $hasher.Hash
  } finally {
    $hasher.Dispose()
  }
  $sha = [BitConverter]::ToString($digest).Replace('-', '').ToLowerInvariant()

  $declared = $env:BOSUN_STREAM_SIZE
  if ([string]::IsNullOrEmpty($declared)) { $declared = Get-BosunParam 'expected_bytes' '' }
  if (-not [string]::IsNullOrEmpty($declared) -and $declared -match '^[0-9]+$') {
    if ($total -ne [int64]$declared) {
      try { [IO.File]::Delete((Get-BosunLongPath $tmp)) } catch { }
      Write-BosunStreamLine $out ('{"error":"short upload: got ' + [string]$total + ' of ' + [string]$declared + ' bytes"}')
      exit 3
    }
  }

  try {
    Move-BosunTempIntoPlace $tmp $dest -ForceReadOnly:$force
  } catch {
    try { [IO.File]::Delete((Get-BosunLongPath $tmp)) } catch { }
    throw
  }
  $body = [ordered]@{
    ok = $true
    path = $dest
    size = $total
    sha256 = $sha
    touched = @($dest)
    message = ('Uploaded ' + $name)
  }
  Write-BosunStreamLine $out (ConvertTo-BosunJson $body)
} catch {
  $message = (Get-BosunWriteError (Get-BosunInnerError $_))
  if ([string]::IsNullOrWhiteSpace($message)) { $message = (Get-BosunInnerError $_).GetType().Name }
  if ($bodyStarted) { Write-BosunStreamLine $out ('{"error":' + (ConvertTo-BosunJsonString $message) + '}') }
  else { Write-BosunStreamError $out $message }
  exit 1
}
