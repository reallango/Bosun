#!/bin/sh
# File Manager: receive one upload on stdin. Parameters: dir, name, jail, overwrite. The bytes go to a temporary file
# in the destination folder and are renamed only after the whole body arrived, so a broken upload never replaces the
# file it was uploading. A destination that is a symlink is refused, not replaced. Overwriting keeps the old mode.
# >>> common helpers
# <<< common helpers (JSON, UTF-8 names, jail, stat)
# <<< common helpers
setup_jail
dir=${BOSUN_PARAM_dir:-}
name=${BOSUN_PARAM_name:-}
valid_name "$name" || die "invalid file name"
check_dest "$dir" || die "$ERR"
folder=$CHECKED
if [ ! -d "$folder" ] || [ -L "$folder" ]; then die "the destination is not a folder"; fi
reap_stale_temps "$folder" '.bosun-upload.??????'
reap_dead_job_temps "$folder" upload
check_dest "$folder/$name" || die "$ERR"
dest=$CHECKED
overwrite=${BOSUN_PARAM_overwrite:-false}
conflict=${BOSUN_PARAM_conflict:-}
oldmode=
if [ -L "$dest" ]; then die "the destination is a symbolic link"
elif [ -e "$dest" ]; then
  if [ "$conflict" = skip ]; then printf '{"ok":true,"skipped":true,"path":%s,"message":%s}\n' "$(json_str "$dest")" "$(json_str "Skipped ${dest##*/} (already exists)")"; exit 0; fi
  if [ "$conflict" = keepboth ]; then
    newname=$(unique_path "$folder" "$name") || die "cannot choose a free name"
    dest="$folder/$newname"
  else
    [ "$overwrite" = true ] || die_code 17 "exists"
    [ -f "$dest" ] || die "a folder with that name exists"
    oldmode=$(file_mode "$dest")
  fi
fi
tmp=$(priv mktemp "$folder/.bosun-upload$(job_suffix).XXXXXX") || die "cannot write in that folder"
trap 'priv rm -f "$tmp"' 0; trap 'exit 143' 1 2 15
# shellcheck disable=SC2016 # the quoted program is run by the remote shell; $1 is its argument
priv_sh 'cat > "$1"' "$tmp" || die "the upload was interrupted"
# A body that ends early looks exactly like a finished one to cat. When the caller declared the size, hold the
# upload to it, so a cancelled or dropped transfer is refused instead of saved as a shorter file.
if [ -n "${BOSUN_PARAM_expected_bytes:-}" ]; then
  got=$(file_size "$tmp") || die "cannot measure the upload"
  [ "$got" = "$BOSUN_PARAM_expected_bytes" ] || die "the upload was incomplete ($got of $BOSUN_PARAM_expected_bytes bytes arrived)"
fi
if [ -n "$oldmode" ]; then
  priv chmod -- "$oldmode" "$tmp" 2>/dev/null
else
  priv chmod -- "$(default_file_mode)" "$tmp" || die "cannot set the file mode"
fi
priv mv -f -- "$tmp" "$dest" || die "cannot save the upload"
trap - 0 1 2 15
touched_add "$dest"
stat_size "$dest"; size=$STAT_VALUE
stat_hash "$dest"; sha=$STAT_VALUE
msg="Uploaded ${dest##*/}"
[ -z "$stat_warning" ] || msg="$msg; $stat_warning"
printf '{"ok":true,"path":%s,"size":%s,"sha256":%s,"touched":[%s],"warning":%s,"message":%s}\n' "$(json_str "$dest")" "$size" "$(json_str "$sha")" "$touched" "$(json_str "$stat_warning")" "$(json_str "$msg")"
