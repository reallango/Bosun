#!/bin/sh
# File Manager: rename one item in place. Parameters: path, to (the new name), jail. The source is handled with lstat
# semantics, so a symlink is renamed as a link; the destination is checked through its real parent and may not exist.
# >>> common helpers
# <<< common helpers (JSON, UTF-8 names, jail, stat)
# <<< common helpers
setup_jail
path=${BOSUN_PARAM_path:-}
to=${BOSUN_PARAM_to:-}
valid_name "$to" || die "invalid new name"
check_item "$path" || die "$ERR"
src=$CHECKED
refuse_destructive "$src" || die "$ERR"
check_dest "$(dirname -- "$src")/$to" || die "$ERR"
dest=$CHECKED
[ "$src" = "$dest" ] && { touched_add "$dest"; printf '{"ok":true,"path":%s,"touched":[%s],"message":%s}\n' "$(json_str "$dest")" "$touched" "$(json_str "Renamed to ${dest##*/}")"; exit 0; }
if [ -e "$dest" ] || [ -L "$dest" ]; then die "a file or folder with that name exists"; fi
priv mv -- "$src" "$dest" || die "cannot rename the item"
touched_add "$dest"
printf '{"ok":true,"path":%s,"touched":[%s],"message":%s}\n' "$(json_str "$dest")" "$touched" "$(json_str "Renamed to ${dest##*/}")"
