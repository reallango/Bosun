# Stream Probe (Windows): writes exactly N deterministic bytes (byte i = i mod 251) after one header line.
# N arrives as $env:BOSUN_PARAM_size. $out is the handle-backed stdout stream from the bootstrap.
# PowerShell 5.1 syntax only.
$size = [long]$env:BOSUN_PARAM_size
$header = '{"name":"probe.bin","type":"application/octet-stream","size":' + $size + '}' + [char]10
$hb = [Text.Encoding]::UTF8.GetBytes($header)
Set-BosunBodyStarted
$out.Write($hb, 0, $hb.Length)

# One chunk is a whole number of 251-byte periods, so the pattern continues across chunk boundaries.
$block = New-Object byte[] 251
for ($i = 0; $i -lt 251; $i++) { $block[$i] = [byte]($i % 251) }
$chunkLen = 251 * 4000
$buf = New-Object byte[] $chunkLen
for ($o = 0; $o -lt $chunkLen; $o += 251) { [Array]::Copy($block, 0, $buf, $o, 251) }

$left = $size
while ($left -ge $chunkLen) {
  $out.Write($buf, 0, $chunkLen)
  $left -= $chunkLen
}
if ($left -gt 0) { $out.Write($buf, 0, [int]$left) }
$out.Flush()
