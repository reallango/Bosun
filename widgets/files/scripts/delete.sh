#!/bin/sh
# File Manager: delete items. Parameters: paths (one absolute path per line), jail, recursive. A folder is removed
# only with recursive, otherwise it must be empty.
# >>> common helpers
# <<< common helpers
setup_jail
recursive=${BOSUN_PARAM_recursive:-true}
n=0
while IFS= read -r line; do
  [ -n "$line" ] || continue
  check_existing "$line" || die "$ERR"
  src=$CHECKED
  if [ -d "$src" ] && [ ! -L "$src" ]; then
    if [ "$recursive" = true ]; then rm -rf "$src" || die "cannot delete $src"
    else rmdir "$src" || die "the folder is not empty"
    fi
  else
    rm -f "$src" || die "cannot delete $src"
  fi
  n=$((n + 1))
done <<EOF
${BOSUN_PARAM_paths:-}
EOF
printf '{"ok":true,"count":%s}\n' "$n"
