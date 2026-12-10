#!/bin/sh
# File Manager: receive one upload on stdin. Parameters: dir, name, jail, overwrite. The bytes go to a temporary file
# in the destination folder and are renamed only after the whole body arrived, so a broken upload never replaces the
# file it was uploading. Overwriting keeps the old mode.
# >>> common helpers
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
overwrite=${BOSUN_PARAM_overwrite:-false}
oldmode=
if [ -e "$dest" ] || [ -L "$dest" ]; then
  [ "$overwrite" = true ] || die "exists"
  [ -f "$dest" ] || die "a folder with that name exists"
  oldmode=$(file_mode "$dest")
fi
tmp=$(mktemp "$folder/.bosun-upload.XXXXXX") || die "cannot write in that folder"
trap 'rm -f "$tmp"' 0 1 2 15
cat > "$tmp" || die "the upload was interrupted"
[ -n "$oldmode" ] && chmod "$oldmode" "$tmp"
mv -f "$tmp" "$dest" || die "cannot save the upload"
trap - 0 1 2 15
printf '{"ok":true,"path":%s,"size":%s}\n' "$(json_str "$dest")" "$(file_size "$dest")"
