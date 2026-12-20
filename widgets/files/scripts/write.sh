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
reap_stale_temps "$folder" '.bosun-write.??????'
tmp=$(priv mktemp "$folder/.bosun-write.XXXXXX") || die "cannot write in that folder"
trap 'priv rm -f "$tmp"' 0; trap 'exit 143' 1 2 15
# shellcheck disable=SC2016 # the quoted program is run by the remote shell; $1 is its argument
printf '%s' "${BOSUN_PARAM_content:-}" | priv_sh 'cat > "$1"' "$tmp" || die "cannot write the file"
[ -n "$mode" ] && priv chmod -- "$mode" "$tmp" 2>/dev/null
if [ -n "$owner" ]; then priv chown -- "$owner:$group" "$tmp" 2>/dev/null || true; fi
priv mv -f -- "$tmp" "$target" || die "cannot save the file"
trap - 0 1 2 15
touched_add "$target"
stat_size "$target"; size=$STAT_VALUE
stat_mtime "$target"; mtime=$STAT_VALUE
stat_hash "$target"; sha=$STAT_VALUE
msg="Saved ${target##*/}"
[ -z "$stat_warning" ] || msg="$msg; $stat_warning"
printf '{"ok":true,"path":%s,"size":%s,"modified":%s,"sha256":%s,"touched":[%s],"warning":%s,"message":%s}\n' \
  "$(json_str "$target")" "$size" "$mtime" "$(json_str "$sha")" "$touched" "$(json_str "$stat_warning")" "$(json_str "$msg")"
