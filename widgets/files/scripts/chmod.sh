#!/bin/sh
# File Manager: change permission bits. Parameters: path, mode (three or four octal digits), jail, recursive. A symlink
# is refused: changing the mode of a link can reach a target outside the jail.
# >>> common helpers
# <<< common helpers (JSON, UTF-8 names, jail, stat)
# <<< common helpers
setup_jail
path=${BOSUN_PARAM_path:-}
mode=${BOSUN_PARAM_mode:-}
recursive=${BOSUN_PARAM_recursive:-false}
case "$mode" in ''|*[!0-7]*) die "mode must be octal digits" ;; esac
if [ "${#mode}" -lt 3 ] || [ "${#mode}" -gt 4 ]; then die "mode must be three or four digits"; fi
check_item "$path" || die "$ERR"
src=$CHECKED
[ "$ITEM_LINK" = true ] && die "changing permissions through a symbolic link is refused"
refuse_destructive "$src" || die "$ERR"
if [ "$recursive" = true ]; then
  priv chmod -R -- "$mode" "$src" || die "cannot change the permissions"
else
  priv chmod -- "$mode" "$src" || die "cannot change the permissions"
fi
stat_mode "$src"; mode_now=$STAT_VALUE
if [ -n "$mode_now" ]; then msg="Changed mode to $mode_now"; else msg="Changed mode"; fi
[ -z "$stat_warning" ] || msg="$msg; $stat_warning"
printf '{"ok":true,"path":%s,"mode":%s,"warning":%s,"message":%s}\n' "$(json_str "$src")" "$(json_str "$mode_now")" "$(json_str "$stat_warning")" "$(json_str "$msg")"
printf 'DONE %s\n' "$msg"
