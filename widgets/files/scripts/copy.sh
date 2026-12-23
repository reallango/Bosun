#!/bin/sh
# File Manager: copy items into a folder. Parameters: paths (one absolute path per line), to, jail, overwrite. Sources
# are handled with lstat semantics and copied with `cp -a`, so a symlink is copied as a link, not its target. A folder
# cannot be copied into itself and the destination parent must be inside the jail.
# >>> common helpers
# <<< common helpers (JSON, UTF-8 names, jail, stat)
# <<< common helpers
setup_jail
REPLACE_MODE=copy
replace_trap
to=${BOSUN_PARAM_to:-}
overwrite=${BOSUN_PARAM_overwrite:-false}
conflict=${BOSUN_PARAM_conflict:-}
check_dest "$to" || die "$ERR"
folder=$CHECKED
if [ ! -d "$folder" ] || [ -L "$folder" ]; then die "the destination is not a folder"; fi
n=0
seen=0
copy_one() {
  line=$1
  seen=$((seen + 1))
  check_item "$line" || die "$ERR"
  src=$CHECKED
  check_dest "$folder/${src##*/}" || die "$ERR"
  dest=$CHECKED
  [ "$src" = "$dest" ] && die "an item cannot be copied onto itself"
  refuse_mixed_views "$src" "$dest" || die "$ERR"
  case "$dest" in "$src"/*) die "a folder cannot be copied into itself" ;; esac
  if [ -e "$dest" ] || [ -L "$dest" ]; then
    if [ "$conflict" = skip ]; then return 0; fi
    if [ "$conflict" = keepboth ]; then
      newname=$(unique_path "$folder" "${src##*/}") || die "cannot choose a free name"
      dest="$folder/$newname"
    else
      [ "$overwrite" = true ] || die "exists"
    fi
    if [ -e "$dest" ] || [ -L "$dest" ]; then
      refuse_self_replace "$src" "$dest" copied || die "$ERR"
      replace_begin "$dest" || die "$ERR"
    fi
  fi
  REPLACE_DEST=$dest
  REPLACE_ACTIVE=1
  if ! priv cp -a -- "$src" "$dest"; then
    replace_abandon copy
    if [ -n "$REPLACE_NOTE" ]; then die "cannot copy $src; $REPLACE_NOTE"; fi
    die "cannot copy $src"
  fi
  replace_commit
  touched_add "$dest"
  n=$((n + 1))
}
if single_source_path; then
  copy_one "${BOSUN_PARAM_path:-}"
else
  while IFS= read -r line; do
    [ -n "$line" ] || continue
    copy_one "$line"
  done <<EOF
${BOSUN_PARAM_paths:-}
EOF
fi
[ "$seen" -gt 0 ] || die "choose at least one item"
if [ "$n" = 0 ]; then
  msg="Nothing to copy: every name already exists in the destination"
  printf '{"ok":true,"count":0,"touched":[],"message":%s}\n' "$(json_str "$msg")"
  printf 'DONE %s\n' "$msg"
  exit 0
fi
if [ "$n" = 1 ]; then msg="Copied 1 item"; else msg="Copied $n items"; fi
printf '{"ok":true,"count":%s,"touched":[%s],"message":%s}\n' "$n" "$touched" "$(json_str "$msg")"
printf 'DONE %s\n' "$msg"
