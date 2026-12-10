#!/bin/sh
# File Manager: the text of one file for the preview and editor. Parameters: path, jail, maxKb. Binary or invalid
# UTF-8 files are reported as binary with no content, so the browser never tries to edit bytes it cannot save back.
# >>> common helpers
# <<< common helpers
setup_jail
path=${BOSUN_PARAM_path:-}
maxKb=${BOSUN_PARAM_maxKb:-256}
case "$maxKb" in ''|*[!0-9]*) die "maxKb must be a number" ;; esac
if [ "$maxKb" -lt 1 ] || [ "$maxKb" -gt 4096 ]; then die "maxKb must be 1-4096"; fi
check_existing "$path" || die "$ERR"
f=$CHECKED
[ -f "$f" ] || die "not a file"
size=$(file_size "$f")
mtime=$(file_mtime "$f")
mode=$(file_mode "$f")
limit=$((maxKb * 1024))
data=$(dd if="$f" bs=1024 count="$maxKb" 2>/dev/null)
truncated=false
[ "${size:-0}" -gt "$limit" ] && truncated=true
binary=false
if printf '%s' "$data" | od -An -v -tx1 | grep -q ' 00'; then binary=true; fi
if [ "$binary" = false ]; then
  clean=$(printf '%s' "$data" | utf8_sanitize)
  [ "$clean" = "$data" ] || binary=true
fi
printf '{"path":%s,"name":%s,"size":%s,"modified":%s,"mode":%s,"truncated":%s,"binary":%s,"content":' \
  "$(json_str "$f")" "$(json_str "${f##*/}")" "${size:-0}" "${mtime:-0}" "$(json_str "${mode:-}")" "$truncated" "$binary"
if [ "$binary" = true ]; then printf '""'; else printf '%s' "$(printf '%s' "$data" | json_str)"; fi
printf '}\n'
