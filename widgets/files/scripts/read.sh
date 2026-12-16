#!/bin/sh
# File Manager: the text of one file for the preview and editor. Parameters: path, jail, maxKb. A symlink is followed
# (reading its contents is the explicit intent) and the resolved target must stay in the jail. The result carries the
# whole file's SHA-256, so a save can refuse a change made since it was opened. Binary, NUL or invalid UTF-8 content is
# reported as binary with no content.
# >>> common helpers
# <<< common helpers (JSON, UTF-8 names, jail, stat)
# <<< common helpers
setup_jail
path=${BOSUN_PARAM_path:-}
maxKb=${BOSUN_PARAM_maxKb:-256}
case "$maxKb" in ''|*[!0-9]*) die "maxKb must be a number" ;; esac
if [ "$maxKb" -lt 1 ] || [ "$maxKb" -gt 4096 ]; then die "maxKb must be 1-4096"; fi
check_follow "$path" || die "$ERR"
f=$CHECKED
[ -f "$f" ] || die "not a file"
size=$(file_size "$f")
mtime=$(file_mtime "$f")
mode=$(file_mode "$f")
sha=$(hash_file "$f") || die "cannot hash the file"
limit=$((maxKb * 1024))
tmp=$(mktemp) || die "cannot write a temporary file"
clean=
trap 'rm -f "$tmp" "$clean"' 0; trap 'exit 143' 1 2 15
dd if="$f" bs=1024 count="$maxKb" of="$tmp" 2>/dev/null || die "cannot read the file"
truncated=false
[ "${size:-0}" -gt "$limit" ] && truncated=true
binary=false
if od -An -v -tx1 "$tmp" | grep -q ' 00'; then binary=true; fi
if [ "$binary" = false ]; then
  clean=$(mktemp) || die "cannot write a temporary file"
  utf8_sanitize < "$tmp" > "$clean"
  cmp -s "$tmp" "$clean" || binary=true
fi
printf '{"path":%s,"name":%s,"size":%s,"modified":%s,"mode":%s,"sha256":%s,"truncated":%s,"binary":%s,"content":' \
  "$(json_str "$f")" "$(json_str "${f##*/}")" "${size:-0}" "${mtime:-0}" "$(json_str "${mode:-}")" "$(json_str "$sha")" "$truncated" "$binary"
if [ "$binary" = true ]; then printf '""'; else printf '"'; json_escape < "$tmp"; printf '"'; fi
printf '}\n'
rm -f "$tmp" "$clean"
trap - 0 1 2 15
