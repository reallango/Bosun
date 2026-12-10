#!/bin/sh
# File Manager: change the permission bits of one item. Parameters: path, mode (three or four octal digits), jail.
# >>> common helpers
# <<< common helpers
setup_jail
path=${BOSUN_PARAM_path:-}
mode=${BOSUN_PARAM_mode:-}
case "$mode" in ''|*[!0-7]*) die "mode must be octal digits" ;; esac
if [ "${#mode}" -lt 3 ] || [ "${#mode}" -gt 4 ]; then die "mode must be three or four digits"; fi
check_existing "$path" || die "$ERR"
src=$CHECKED
chmod "$mode" "$src" || die "cannot change the permissions"
printf '{"ok":true,"path":%s,"mode":%s}\n' "$(json_str "$src")" "$(json_str "$(file_mode "$src")")"
