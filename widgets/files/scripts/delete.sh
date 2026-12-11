#!/bin/sh
# File Manager: delete items. Parameters: paths (one absolute path per line), jail, recursive. The final component is
# kept as selected (a symlink is removed as a link, never followed) and destructive guards refuse /, the jail root,
# an ancestor of the jail, a mount point and the account's home. A folder is removed only with recursive.
# >>> common helpers
# <<< common helpers (JSON, UTF-8 names, jail, stat)
# <<< common helpers
setup_jail
recursive=${BOSUN_PARAM_recursive:-true}
n=0
delete_one() {
  line=$1
  check_item "$line" || die "$ERR"
  src=$CHECKED
  refuse_destructive "$src" || die "$ERR"
  if [ -L "$src" ]; then
    priv rm -f -- "$src" || die "cannot delete $src"
  elif [ -d "$src" ]; then
    if [ "$recursive" = true ]; then priv rm -rf -- "$src" || die "cannot delete $src"
    else priv rmdir -- "$src" || die "the folder is not empty"
    fi
  else
    priv rm -f -- "$src" || die "cannot delete $src"
  fi
  n=$((n + 1))
}
if single_source_path; then
  delete_one "${BOSUN_PARAM_path:-}"
else
  while IFS= read -r line; do
    [ -n "$line" ] || continue
    delete_one "$line"
  done <<EOF
${BOSUN_PARAM_paths:-}
EOF
fi
[ "$n" -gt 0 ] || die "choose at least one item"
if [ "$n" = 1 ]; then msg="Deleted 1 item"; else msg="Deleted $n items"; fi
printf '{"ok":true,"count":%s,"message":%s}\n' "$n" "$(json_str "$msg")"
