#!/bin/sh
# File Manager: save an edited text file. Parameters: path, content, jail, mtime. A non-zero mtime must still match the
# file, so a save after someone else changed it is refused. The new text goes to a temporary file and is renamed into
# place, keeping the old mode.
# >>> common helpers
# <<< common helpers
setup_jail
path=${BOSUN_PARAM_path:-}
check_existing "$path" || die "$ERR"
f=$CHECKED
[ -f "$f" ] || die "not a file"
expected=${BOSUN_PARAM_mtime:-0}
case "$expected" in ''|*[!0-9]*) die "mtime must be a number" ;; esac
if [ "$expected" != 0 ] && [ "$(file_mtime "$f")" != "$expected" ]; then
  die "the file changed since you opened it"
fi
folder=$(dirname "$f")
tmp=$(mktemp "$folder/.bosun-write.XXXXXX") || die "cannot write in that folder"
trap 'rm -f "$tmp"' 0 1 2 15
printf '%s' "${BOSUN_PARAM_content:-}" > "$tmp" || die "cannot write the file"
chmod "$(file_mode "$f")" "$tmp" 2>/dev/null || true
mv -f "$tmp" "$f" || die "cannot save the file"
trap - 0 1 2 15
printf '{"ok":true,"path":%s,"size":%s,"modified":%s}\n' "$(json_str "$f")" "$(file_size "$f")" "$(file_mtime "$f")"
