#!/bin/sh
# File Manager: move items into a folder. Parameters: paths (one absolute path per line), to, jail, overwrite. Every
# source and the destination are checked with realpath; a folder cannot be moved into itself.
# >>> common helpers
# <<< common helpers
setup_jail
to=${BOSUN_PARAM_to:-}
overwrite=${BOSUN_PARAM_overwrite:-false}
check_existing "$to" || die "$ERR"
folder=$CHECKED
[ -d "$folder" ] || die "the destination is not a folder"
n=0
while IFS= read -r line; do
  [ -n "$line" ] || continue
  check_existing "$line" || die "$ERR"
  src=$CHECKED
  check_dest "$folder/${src##*/}" || die "$ERR"
  dest=$CHECKED
  [ "$src" = "$dest" ] && continue
  case "$dest" in "$src"/*) die "a folder cannot be moved into itself" ;; esac
  if [ -e "$dest" ] || [ -L "$dest" ]; then
    [ "$overwrite" = true ] || die "exists"
    rm -rf "$dest" || die "cannot replace the destination"
  fi
  mv "$src" "$dest" || die "cannot move $src"
  n=$((n + 1))
done <<EOF
${BOSUN_PARAM_paths:-}
EOF
printf '{"ok":true,"count":%s}\n' "$n"
