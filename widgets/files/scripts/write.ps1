# File Manager (Windows): save an edited text file. Parameters: path, content, jail, expected_sha256, encoding,
# newlines, force_readonly. expected_sha256 is the hash `read` returned: it is required when the file exists and must be
# empty only when creating a new file. A changed file, a link and a folder are refused. The text goes to a temporary file
# in the same folder and is promoted with File.Replace (or File.Move for a new file), so a failure never leaves a
# half-written target. encoding is the file's own encoding (utf8, utf8-bom, utf16le, utf16be); newlines is keep (write
# exactly what was sent), crlf or lf. The content travels as a text parameter, which the Windows script transport inlines
# into one environment variable, so it has a hard size limit below; a larger file must be edited on the host.
$ErrorActionPreference = 'Stop'
try {
  $jail = Get-BosunJailPath
  $raw = Get-BosunParam 'path' ''
  $content = Get-BosunParam 'content' ''
  $expected = Get-BosunParam 'expected_sha256' ''
  $encoding = Get-BosunParam 'encoding' ''
  $newlines = Get-BosunParam 'newlines' 'keep'
  $force = (Get-BosunParam 'force_readonly' 'false') -eq 'true'

  if ($expected -notmatch '^[0-9a-fA-F]*$') { throw 'expected_sha256 must be a SHA-256 hex digest' }
  if ($expected.Length -gt 0 -and $expected.Length -ne 64) { throw 'expected_sha256 must be 64 hex digits' }
  # The transport sets one environment variable per parameter, and Windows caps a variable at 32,767 characters, so a
  # save is limited to what fits after JSON escaping. Say so before anything is written, and name the setting to lower.
  if ($content.Length -gt 16000) {
    throw ('the text is too large to save through the Windows script transport (' + [string]$content.Length + ' characters; 16000 at most). Set the largest editable file to 16 KB or less so the editor opens it read-only, or edit the file on the host.')
  }
  if (-not ($newlines -eq 'keep' -or $newlines -eq 'crlf' -or $newlines -eq 'lf' -or $newlines -eq 'mixed')) { throw 'newlines must be keep, crlf, lf or mixed' }

  $target = Resolve-BosunWritePath $raw $jail
  if (Test-BosunExists $target) {
    if ((Test-BosunReadOnly $target) -and (-not $force)) {
      throw ('"' + (Get-BosunLeafName $target) + '" is read-only; choose force_readonly to replace it')
    }
    if ($expected.Length -eq 0) { throw 'expected_sha256 is required when overwriting a file' }
    $actual = Get-BosunSha256 $target
    if (-not [string]::Equals($actual, $expected.ToLowerInvariant(), [StringComparison]::Ordinal)) { throw 'the file changed since you opened it' }
    if ($encoding.Length -eq 0) { $encoding = Get-BosunFileEncoding $target }
  } else {
    if ($expected.Length -gt 0) { throw 'the file does not exist' }
    if ($encoding.Length -eq 0) { $encoding = 'utf8' }
  }
  if (-not ($encoding -eq 'utf8' -or $encoding -eq 'utf8-bom' -or $encoding -eq 'utf16le' -or $encoding -eq 'utf16be')) {
    throw 'encoding must be utf8, utf8-bom, utf16le or utf16be'
  }

  $text = ConvertTo-BosunNewlines $content $newlines
  $bytes = Get-BosunEncodedBytes $text $encoding
  $folder = Get-BosunParentPath $target
  Remove-BosunStaleTemps $folder 'write'
  Remove-BosunStaleTemps $folder ''
  $tmp = New-BosunTempFile $folder 'write'
  try {
    $stream = [IO.File]::Open((Get-BosunLongPath $tmp), [IO.FileMode]::Open, [IO.FileAccess]::Write, [IO.FileShare]::None)
    try {
      $stream.Write($bytes, 0, $bytes.Length)
      $stream.Flush()
    } finally {
      $stream.Dispose()
    }
    Move-BosunTempIntoPlace $tmp $target -ForceReadOnly:$force
  } catch {
    try { [IO.File]::Delete((Get-BosunLongPath $tmp)) } catch { }
    throw
  }

  $fi = New-Object System.IO.FileInfo -ArgumentList (Get-BosunLongPath $target)
  $body = [ordered]@{
    ok = $true
    path = $target
    size = [int64]$fi.Length
    modified = (Get-BosunEpoch $fi.LastWriteTimeUtc)
    sha256 = (Get-BosunSha256 $target)
    encoding = $encoding
    touched = @($target)
    message = ('Saved ' + (Get-BosunLeafName $target))
  }
  Write-BosunJson (ConvertTo-BosunJson $body)
} catch {
  Exit-BosunFailure $_
}
