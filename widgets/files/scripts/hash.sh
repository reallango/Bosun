#!/bin/sh
# File Manager: the size, SHA-256 and modified time of one regular file, re-read from disk. Parameters: path, jail.
# A link, a folder or a special file is refused. The hash streams the file, so a large file is never loaded into
# memory; the script's timeout is 3600 s, like download.
# >>> common helpers
# <<< common helpers (JSON, UTF-8 names, jail, stat)
# <<< common helpers
setup_jail
path=${BOSUN_PARAM_path:-}
check_item "$path" || die "$ERR"
[ "$ITEM_LINK" = true ] && die "the path is a symbolic link; links are never hashed"
f=$CHECKED
if [ -d "$f" ]; then die "the path is a folder, not a file"; fi
[ -f "$f" ] || die "the path is not a regular file"
is_elevated && require_sudo
size=$(file_size "$f")
case "$size" in ''|*[!0-9]*) die "cannot read the file"; esac
modified=$(file_mtime "$f")
case "$modified" in ''|*[!0-9]*) die "cannot read the file"; esac
sha=$(hash_file "$f")
case "$sha" in ''|*[!0-9a-fA-F]*) die "cannot compute the SHA-256 (sha256sum, shasum or openssl is needed)"; esac
[ "${#sha}" = 64 ] || die "cannot compute the SHA-256 (sha256sum, shasum or openssl is needed)"
printf '{"ok":true,"size":%s,"sha256":"%s","modified":%s}\n' "$size" "$(printf '%s' "$sha" | tr 'A-F' 'a-f')" "$modified"
