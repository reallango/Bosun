#!/bin/sh
# File Manager: rename one item in place. Parameters: path, to (the new name), jail. The destination is checked with
# realpath and may not exist.
# >>> common helpers
# <<< common helpers
setup_jail
path=${BOSUN_PARAM_path:-}
to=${BOSUN_PARAM_to:-}
valid_name "$to" || die "invalid new name"
check_existing "$path" || die "$ERR"
src=$CHECKED
check_dest "$(dirname "$src")/$to" || die "$ERR"
dest=$CHECKED
[ "$src" = "$dest" ] && { printf '{"ok":true,"path":%s}\n' "$(json_str "$dest")"; exit 0; }
if [ -e "$dest" ] || [ -L "$dest" ]; then die "a file or folder with that name exists"; fi
mv "$src" "$dest" || die "cannot rename the item"
printf '{"ok":true,"path":%s}\n' "$(json_str "$dest")"
