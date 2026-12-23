#!/bin/sh
# File Manager: move items into a folder. Parameters: paths (one absolute path per line), to, jail, overwrite. Every
# source is handled with lstat semantics, so a symlink moves as a link; a folder cannot be moved into itself and
# destructive guards refuse /, the jail root, an ancestor of the jail, a mount point and the account's home.
# >>> common helpers
# <<< common helpers (JSON, UTF-8 names, jail, stat)
# <<< common helpers
setup_jail
REPLACE_MODE=move
replace_trap
to=${BOSUN_PARAM_to:-}
overwrite=${BOSUN_PARAM_overwrite:-false}
conflict=${BOSUN_PARAM_conflict:-}
check_dest "$to" || die "$ERR"
folder=$CHECKED
if [ ! -d "$folder" ] || [ -L "$folder" ]; then die "the destination is not a folder"; fi
n=0
seen=0
move_one() {
  line=$1
  seen=$((seen + 1))
  check_item "$line" || die "$ERR"
  src=$CHECKED
  refuse_destructive "$src" || die "$ERR"
  check_dest "$folder/${src##*/}" || die "$ERR"
  dest=$CHECKED
  [ "$src" = "$dest" ] && return 0
  refuse_mixed_views "$src" "$dest" || die "$ERR"
  case "$dest" in "$src"/*) die "a folder cannot be moved into itself" ;; esac
  if [ -e "$dest" ] || [ -L "$dest" ]; then
    if [ "$conflict" = skip ]; then return 0; fi
    if [ "$conflict" = keepboth ]; then
      newname=$(unique_path "$folder" "${src##*/}") || die "cannot choose a free name"
      dest="$folder/$newname"
    else
      [ "$overwrite" = true ] || die "exists"
    fi
    if [ -e "$dest" ] || [ -L "$dest" ]; then
      refuse_self_replace "$src" "$dest" moved || die "$ERR"
      replace_begin "$dest" || die "$ERR"
    fi
  fi
  REPLACE_DEST=$dest
  REPLACE_ACTIVE=1
  if ! priv mv -- "$src" "$dest"; then
    replace_abandon move
    if [ -n "$REPLACE_NOTE" ]; then die "cannot move $src; $REPLACE_NOTE"; fi
    die "cannot move $src"
  fi
  replace_commit
  touched_add "$dest"
  n=$((n + 1))
}
if single_source_path; then
  move_one "${BOSUN_PARAM_path:-}"
else
  while IFS= read -r line; do
    [ -n "$line" ] || continue
    move_one "$line"
  done <<EOF
${BOSUN_PARAM_paths:-}
EOF
fi
[ "$seen" -gt 0 ] || die "choose at least one item"
if [ "$n" = 0 ]; then
  msg="Nothing to move: every name already exists in the destination"
  printf '{"ok":true,"count":0,"touched":[],"message":%s}\n' "$(json_str "$msg")"
  printf 'DONE %s\n' "$msg"
  exit 0
fi
if [ "$n" = 1 ]; then msg="Moved 1 item"; else msg="Moved $n items"; fi
printf '{"ok":true,"count":%s,"touched":[%s],"message":%s}\n' "$n" "$touched" "$(json_str "$msg")"
printf 'DONE %s\n' "$msg"
