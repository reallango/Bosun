# File Manager (Windows): the text of one file for the preview and editor. Parameters: path, jail, maxKb. A link is
# followed (reading its contents is the explicit intent) and its resolved target must stay in the jail. The result
# carries the whole file's SHA-256 so a later save can refuse a change made since it was opened, plus the encoding and
# newline style so the editor can round-trip it. The newline style is reported twice, as "newlines" and as "newline",
# until the editor reads only one name. Binary, NUL or invalid UTF-8 content is reported as binary with no content.
# Nothing is written.
$ErrorActionPreference = 'Stop'

function Get-BosunNewlineStyle([string]$text) {
  $hasCrlf = $text.Contains("`r`n")
  $hasLf = [regex]::IsMatch($text, "(?<!`r)`n")
  if ($hasCrlf -and $hasLf) { return 'mixed' }
  if ($hasCrlf) { return 'crlf' }
  return 'lf'
}

try {
  $jail = Get-BosunJailPath
  $raw = Get-BosunParam 'path' ''
  $maxKb = Get-BosunParam 'maxKb' '256'
  if ($maxKb -notmatch '^[0-9]+$') { throw 'maxKb must be a number' }
  $maxKb = [int]$maxKb
  if ($maxKb -lt 1 -or $maxKb -gt 4096) { throw 'maxKb must be 1-4096' }

  $file = Resolve-BosunReadPath $raw $jail
  $fi = $null
  try { $fi = New-Object -TypeName System.IO.FileInfo -ArgumentList (Get-BosunLongPath $file) } catch { throw 'not a file' }
  if (-not $fi.Exists) { throw 'not a file' }
  if (($fi.Attributes -band [IO.FileAttributes]::Directory) -ne 0) { throw 'not a file' }
  $size = [int64]$fi.Length
  $modified = Get-BosunEpoch $fi.LastWriteTimeUtc
  $limit = [int64]$maxKb * 1024
  $truncated = $size -gt $limit
  $take = $limit
  if ($size -lt $take) { $take = $size }

  $buf = New-Object byte[] ([int]$take)
  $read = 0
  $sha = ''
  $stream = $null
  try { $stream = [IO.File]::Open((Get-BosunLongPath $file), [IO.FileMode]::Open, [IO.FileAccess]::Read, [IO.FileShare]::ReadWrite) }
  catch { throw 'cannot read the file' }
  try {
    while ($read -lt $take) {
      $n = $stream.Read($buf, $read, [int]($take - $read))
      if ($n -le 0) { break }
      $read += $n
    }
    try {
      $stream.Position = 0
      $hasher = [Security.Cryptography.SHA256]::Create()
      try { $digest = $hasher.ComputeHash($stream) } finally { $hasher.Dispose() }
      $sha = [BitConverter]::ToString($digest).Replace('-', '').ToLowerInvariant()
    } catch { throw 'cannot hash the file' }
  } finally {
    $stream.Dispose()
  }

  $encoding = 'other'
  $binary = $false
  $text = ''
  $strict = New-Object -TypeName System.Text.UTF8Encoding -ArgumentList @($false, $true)
  if ($read -ge 3 -and $buf[0] -eq 0xEF -and $buf[1] -eq 0xBB -and $buf[2] -eq 0xBF) {
    $encoding = 'utf8-bom'
    try { $text = $strict.GetString($buf, 3, $read - 3) } catch { $binary = $true; $encoding = 'other' }
  } elseif ($read -ge 2 -and $buf[0] -eq 0xFF -and $buf[1] -eq 0xFE) {
    $encoding = 'utf16le'
    $n = $read - 2
    if (($n % 2) -ne 0) { $n = $n - 1 }
    $text = [Text.Encoding]::Unicode.GetString($buf, 2, $n)
  } elseif ($read -ge 2 -and $buf[0] -eq 0xFE -and $buf[1] -eq 0xFF) {
    $encoding = 'utf16be'
    $n = $read - 2
    if (($n % 2) -ne 0) { $n = $n - 1 }
    $text = [Text.Encoding]::BigEndianUnicode.GetString($buf, 2, $n)
  } elseif ($read -eq 0) {
    $encoding = 'utf8'
  } elseif ([Array]::IndexOf($buf, [byte]0, 0, $read) -ge 0) {
    $binary = $true
    $encoding = 'other'
  } else {
    try {
      $text = $strict.GetString($buf, 0, $read)
      $encoding = 'utf8'
    } catch {
      $binary = $true
      $encoding = 'other'
    }
  }
  if ($binary) { $text = '' }
  $newlines = 'lf'
  if (-not $binary) { $newlines = Get-BosunNewlineStyle $text }

  $out = '{"path":' + (ConvertTo-BosunJsonString $file) +
    ',"name":' + (ConvertTo-BosunJsonString $fi.Name) +
    ',"size":' + ([string]$size) +
    ',"modified":' + ([string]$modified) +
    ',"mode":""' +
    ',"sha256":' + (ConvertTo-BosunJsonString $sha) +
    ',"truncated":' + (ConvertTo-BosunJson $truncated) +
    ',"binary":' + (ConvertTo-BosunJson $binary) +
    ',"encoding":' + (ConvertTo-BosunJsonString $encoding) +
    ',"newlines":' + (ConvertTo-BosunJsonString $newlines) +
    ',"newline":' + (ConvertTo-BosunJsonString $newlines) +
    ',"content":' + (ConvertTo-BosunJsonString $text) + '}'
  Write-BosunJson $out
} catch {
  Exit-BosunFailure $_
}
