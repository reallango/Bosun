#!/bin/sh
# File Manager: delete items. Parameters: paths (one absolute path per line), jail, recursive. The final component is
# kept as selected (a symlink is removed as a link, never followed) and destructive guards refuse /, the jail root,
# an ancestor of the jail, a mount point and the account's home. A folder is removed only with recursive.
# >>> common helpers
# <<< common helpers (JSON, UTF-8 names, jail, stat)
# <<< common helpers
setup_jail
recursive=${BOSUN_PARAM_recursive:-false}
n=0
missing=0
seen=0
last_error=
delete_one() {
  line=$1
  check_item "$line" || return 1
  src=$CHECKED
  refuse_destructive "$src" || die "$ERR"
  if [ -L "$src" ]; then
    priv rm -f -- "$src" || die "cannot delete $src"
  elif [ -d "$src" ]; then
    if [ "$recursive" = true ]; then priv rm -rf -- "$src" || die "cannot delete $src"
    else
      err=$(priv rmdir -- "$src" 2>&1)
      rc=$?
      if [ "$rc" -ne 0 ]; then
        case "$err" in
          *"not empty"*)
            name=${src##*/}
            die "Folder \"$name\" is not empty. Delete it with its contents to remove it." ;;
          *) die "cannot delete $src${err:+: $err}" ;;
        esac
      fi
    fi
  else
    priv rm -f -- "$src" || die "cannot delete $src"
  fi
  n=$((n + 1))
}
delete_path() {
  seen=$((seen + 1))
  if ! delete_one "$1"; then
    last_error=$ERR
    case "$ERR" in
      *" does not exist") missing=$((missing + 1)) ;;
      *) die "$ERR" ;;
    esac
  fi
}
if single_source_path; then
  delete_path "${BOSUN_PARAM_path:-}"
else
  while IFS= read -r line; do
    [ -n "$line" ] || continue
    delete_path "$line"
  done <<EOF
${BOSUN_PARAM_paths:-}
EOF
fi
[ "$seen" -gt 0 ] || die "choose at least one item"
[ "$n" -gt 0 ] || die "${last_error:-choose at least one item}"
if [ "$n" = 1 ]; then msg="Deleted 1 item"; else msg="Deleted $n items"; fi
if [ "$missing" -gt 0 ]; then msg="$msg, $missing not found"; fi
printf '{"ok":true,"count":%s,"missing":%s,"message":%s}\n' "$n" "$missing" "$(json_str "$msg")"
