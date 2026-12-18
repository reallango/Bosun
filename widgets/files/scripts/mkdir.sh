#!/bin/sh
# File Manager: create one folder. Parameters: dir, name, jail.
# >>> common helpers
# <<< common helpers (JSON, UTF-8 names, jail, stat)
# <<< common helpers
setup_jail
dir=${BOSUN_PARAM_dir:-}
name=${BOSUN_PARAM_name:-}
valid_name "$name" || die "invalid folder name"
check_existing "$dir" || die "$ERR"
folder=$CHECKED
[ -d "$folder" ] || die "the destination is not a folder"
check_dest "$folder/$name" || die "$ERR"
dest=$CHECKED
if [ -e "$dest" ] || [ -L "$dest" ]; then die "a file or folder with that name exists"; fi
priv mkdir "$dest" || die "cannot create the folder"
msg="Created folder ${dest##*/}"
touched_add "$dest"
printf '{"ok":true,"path":%s,"touched":[%s],"message":%s}\n' "$(json_str "$dest")" "$touched" "$(json_str "$msg")"
