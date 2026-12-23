#!/bin/sh
# File Manager: rename one item in place. Parameters: path, to (the new name), jail, overwrite. The source is handled
# with lstat semantics, so a symlink is renamed as a link; the destination is checked through its real parent and may
# not exist, unless overwrite is true, which replaces one regular file and keeps its mode, as an overwrite upload does.
# >>> common helpers
# <<< common helpers (JSON, UTF-8 names, jail, stat)
# <<< common helpers
setup_jail
path=${BOSUN_PARAM_path:-}
to=${BOSUN_PARAM_to:-}
overwrite=${BOSUN_PARAM_overwrite:-false}
valid_name "$to" || die "invalid new name"
check_item "$path" || die "$ERR"
src=$CHECKED
refuse_destructive "$src" || die "$ERR"
check_dest "$(dirname -- "$src")/$to" || die "$ERR"
dest=$CHECKED
[ "$src" = "$dest" ] && { touched_add "$dest"; printf '{"ok":true,"path":%s,"touched":[%s],"message":%s}\n' "$(json_str "$dest")" "$touched" "$(json_str "Renamed to ${dest##*/}")"; exit 0; }
if [ -e "$dest" ] || [ -L "$dest" ]; then
  [ "$overwrite" = true ] || die "a file or folder with that name exists"
  [ -f "$dest" ] && [ ! -L "$dest" ] || die "only a regular file can be replaced"
  oldmode=$(file_mode "$dest")
  [ -z "$oldmode" ] || priv chmod -- "$oldmode" "$src" 2>/dev/null
  priv mv -f -- "$src" "$dest" || die "cannot replace the item"
else
  priv mv -- "$src" "$dest" || die "cannot rename the item"
fi
touched_add "$dest"
printf '{"ok":true,"path":%s,"touched":[%s],"message":%s}\n' "$(json_str "$dest")" "$touched" "$(json_str "Renamed to ${dest##*/}")"
