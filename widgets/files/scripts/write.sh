#!/bin/sh
# File Manager: save an edited text file. Parameters: path, content, jail, expected_sha256. expected_sha256 is the hash
# read returned: it is required when the file exists and empty only when creating a new file. A changed file, a symlink
# and a non-regular file are refused. The new text goes to a temporary file and is renamed into place, keeping the old
# mode and (when running as root) owner/group. The content is written byte-for-byte, including trailing newlines/CRLF.
# >>> common helpers
# <<< common helpers (JSON, UTF-8 names, jail, stat)
# <<< common helpers
setup_jail
path=${BOSUN_PARAM_path:-}
expected=${BOSUN_PARAM_expected_sha256:-}
case "$expected" in '') ;; *[!0-9a-fA-F]*) die "expected_sha256 must be a SHA-256 hex digest" ;; esac
if [ -n "$expected" ] && [ "${#expected}" -ne 64 ]; then die "expected_sha256 must be 64 hex digits"; fi
check_dest "$path" || die "$ERR"
target=$CHECKED
mode=
owner=
group=
if [ -L "$target" ]; then die "refusing to write through a symbolic link"
elif [ -e "$target" ]; then
  [ -f "$target" ] || die "not a file"
  [ -n "$expected" ] || die "expected_sha256 is required when overwriting a file"
  actual=$(hash_file "$target") || die "cannot hash the file"
  [ "$actual" = "$expected" ] || die "the file changed since you opened it"
  mode=$(file_mode "$target")
  owner=$(file_owner "$target")
  group=$(file_group "$target")
else
  [ -z "$expected" ] || die "the file does not exist"
fi
folder=$(dirname -- "$target")
tmp=$(mktemp "$folder/.bosun-write.XXXXXX") || die "cannot write in that folder"
trap 'rm -f "$tmp"' 0 1 2 15
printf '%s' "${BOSUN_PARAM_content:-}" > "$tmp" || die "cannot write the file"
[ -n "$mode" ] && chmod -- "$mode" "$tmp" 2>/dev/null
if [ -n "$owner" ] && [ "$(id -u)" = 0 ]; then chown -- "$owner:$group" "$tmp" 2>/dev/null || true; fi
mv -f -- "$tmp" "$target" || die "cannot save the file"
trap - 0 1 2 15
printf '{"ok":true,"path":%s,"size":%s,"modified":%s,"sha256":%s}\n' \
  "$(json_str "$target")" "$(file_size "$target")" "$(file_mtime "$target")" "$(json_str "$(hash_file "$target")")"
