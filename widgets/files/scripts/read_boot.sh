#!/bin/sh
# File Manager: the text of one file on the Unraid flash drive, read-only through the service account. Parameters:
# path, jail, maxKb. A symlink is resolved and then checked; sensitive files are refused before any content is read.
# >>> common helpers
# <<< common helpers (JSON, UTF-8 names, jail, stat)
# <<< common helpers
boot_setup
maxKb=${BOSUN_PARAM_maxKb:-256}
case "$maxKb" in ''|*[!0-9]*) die "maxKb must be a number" ;; esac
if [ "$maxKb" -lt 1 ] || [ "$maxKb" -gt 4096 ]; then die "maxKb must be 1-4096"; fi
path=${BOSUN_PARAM_path:-}
boot_check_path "$path" || die "$ERR"
f=$BOOT_PATH
boot_is_file "$f" || die "not a file"
size=$(boot_stat '%s' "$f")
mtime=$(boot_stat '%Y' "$f")
mode=$(boot_stat '%a' "$f")
sha=$(boot_hash_file "$f") || die "cannot hash the file"
[ -n "$sha" ] || die "cannot hash the file"
limit=$((maxKb * 1024))
tmp=$(mktemp) || die "cannot write a temporary file"
clean=
trap 'rm -f "$tmp" "$clean" "$BOOT_BLOCKED_INODES"' 0 1 2 15
priv dd if="$f" bs=1024 count="$maxKb" 2>/dev/null > "$tmp" || die "cannot read the file"
truncated=false
[ "${size:-0}" -gt "$limit" ] && truncated=true
binary=false
if od -An -v -tx1 "$tmp" | grep -q ' 00'; then binary=true; fi
if [ "$binary" = false ]; then
  clean=$(mktemp) || die "cannot write a temporary file"
  utf8_sanitize < "$tmp" > "$clean"
  cmp -s "$tmp" "$clean" || binary=true
fi
printf '{"path":%s,"name":%s,"size":%s,"modified":%s,"mode":%s,"sha256":%s,"truncated":%s,"binary":%s,"boot":true,"read_only":true,"content":' \
  "$(json_str "$f")" "$(json_str "${f##*/}")" "${size:-0}" "${mtime:-0}" "$(json_str "${mode:-}")" "$(json_str "$sha")" "$truncated" "$binary"
if [ "$binary" = true ]; then printf '""'; else printf '"'; json_escape < "$tmp"; printf '"'; fi
printf '}\n'
rm -f "$tmp" "$clean"
trap - 0 1 2 15
