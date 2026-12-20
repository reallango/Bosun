# Stream Probe (Windows): reads the whole body from $in (the handle-backed stdin stream from the bootstrap),
# checks its length against $env:BOSUN_STREAM_SIZE, computes SHA-256 incrementally and discards the data.
# It writes nothing to disk. PowerShell 5.1 syntax only.
$expect = [long]$env:BOSUN_STREAM_SIZE
$sha = [System.Security.Cryptography.SHA256]::Create()
$buf = New-Object byte[] 1048576
$outBuf = New-Object byte[] 1048576
[long]$n = 0
while ($true) {
  $r = $in.Read($buf, 0, $buf.Length)
  if ($r -le 0) { break }
  [void]$sha.TransformBlock($buf, 0, $r, $outBuf, 0)
  $n += $r
}
[void]$sha.TransformFinalBlock((New-Object byte[] 0), 0, 0)
$hex = -join ($sha.Hash | ForEach-Object { $_.ToString('x2') })

if ($n -ne $expect) {
  $msg = '{"error":"short upload: got ' + $n + ' of ' + $expect + ' bytes"}'
  $e = [Text.Encoding]::UTF8.GetBytes($msg + [char]10)
  $out.Write($e, 0, $e.Length)
  $out.Flush()
  exit 3
}
$line = '{"ok":true,"bytes":' + $n + ',"sha256":"' + $hex + '"}'
$e = [Text.Encoding]::UTF8.GetBytes($line + [char]10)
$out.Write($e, 0, $e.Length)
$out.Flush()
