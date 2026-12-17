#!/bin/sh
# File Manager: create one empty file. Parameters: dir, name, jail.
# >>> common helpers
# <<< common helpers (JSON, UTF-8 names, jail, stat)
# <<< common helpers
setup_jail
dir=${BOSUN_PARAM_dir:-}
name=${BOSUN_PARAM_name:-}
valid_name "$name" || die "invalid file name"
check_existing "$dir" || die "$ERR"
folder=$CHECKED
[ -d "$folder" ] || die "the destination is not a folder"
check_dest "$folder/$name" || die "$ERR"
dest=$CHECKED
if [ -e "$dest" ] || [ -L "$dest" ]; then die "a file or folder with that name exists"; fi
# shellcheck disable=SC2016 # the quoted program is run by the remote shell; $1 is its argument
priv_sh 'set -C; : > "$1"' "$dest" 2>/dev/null || die "cannot create the file"
msg="Created file ${dest##*/}"
touched_add "$dest"
printf '{"ok":true,"path":%s,"touched":[%s],"message":%s}\n' "$(json_str "$dest")" "$touched" "$(json_str "$msg")"
