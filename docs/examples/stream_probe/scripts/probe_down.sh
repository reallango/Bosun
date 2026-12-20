#!/bin/sh
# Stream Probe (Linux): writes exactly N deterministic bytes (byte i = i mod 251) after one header line.
# N arrives as the parameter "size" ($BOSUN_PARAM_size). There is no file system access.
size=${BOSUN_PARAM_size:-1048576}
printf '{"name":"probe.bin","type":"application/octet-stream","size":%s}\n' "$size"
if command -v perl >/dev/null 2>&1; then
  # A chunk is a whole number of 251-byte periods, so the pattern continues across writes.
  perl -e 'my $n = shift; my $block = join("", map { chr($_ % 251) } 0..250); my $chunk = $block x 4000; binmode STDOUT; my $left = $n; while ($left >= length($chunk)) { print $chunk; $left -= length($chunk); } print substr($chunk, 0, $left) if $left > 0;' "$size"
else
  awk -v n="$size" 'BEGIN { for (i = 0; i < n; i++) printf "%c", i % 251 }'
fi
