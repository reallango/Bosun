# File Manager (Windows): stream one file to the browser. The first line is a JSON header (name, type, size); the rest is
# the exact bytes. Parameters: path, jail. This runs through the level-33 Windows stream bootstrap, so it writes to
# $out (a FileStream over the Win32 stdout handle), never to [Console]::OpenStandardOutput, and calls
# Set-BosunBodyStarted before the first body byte. On a failure before that it prints one {"error":"..."} line, so the
# route can answer with JSON before any file headers.
$ErrorActionPreference = 'Stop'
$bodyStarted = $false
try {
  $jail = Get-BosunJailPath
  $raw = Get-BosunParam 'path' ''
  $file = Resolve-BosunReadPath $raw $jail
  $fi = $null
  try { $fi = New-Object -TypeName System.IO.FileInfo -ArgumentList (Get-BosunLongPath $file) } catch { throw 'not a file' }
  if (-not $fi.Exists) { throw 'not a file' }
  if (($fi.Attributes -band [IO.FileAttributes]::Directory) -ne 0) { throw 'not a file' }
  $size = [int64]$fi.Length
  $type = Get-BosunMimeType $fi.Name
  $header = '{"name":' + (ConvertTo-BosunJsonString $fi.Name) + ',"type":' + (ConvertTo-BosunJsonString $type) + ',"size":' + ([string]$size) + '}' + [char]10
  $source = $null
  try { $source = [IO.File]::Open((Get-BosunLongPath $file), [IO.FileMode]::Open, [IO.FileAccess]::Read, [IO.FileShare]::ReadWrite) }
  catch { throw 'cannot read the file' }
  try {
    Set-BosunBodyStarted
    $bodyStarted = $true
    $head = [Text.Encoding]::UTF8.GetBytes($header)
    $out.Write($head, 0, $head.Length)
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
}
