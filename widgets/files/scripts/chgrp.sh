#!/bin/sh
# File Manager: change the group of one item. Parameters: path, group, jail, recursive. Needs files.admin; a symlink is
# refused so the group is never changed through a link outside the jail.
# >>> common helpers
# <<< common helpers (JSON, UTF-8 names, jail, stat)
# <<< common helpers
setup_jail
path=${BOSUN_PARAM_path:-}
group=${BOSUN_PARAM_group:-}
recursive=${BOSUN_PARAM_recursive:-false}
case "$group" in ''|*[!A-Za-z0-9_.-]*) die "invalid group" ;; esac
check_item "$path" || die "$ERR"
src=$CHECKED
[ "$ITEM_LINK" = true ] && die "changing the group through a symbolic link is refused"
refuse_destructive "$src" || die "$ERR"
if [ "$recursive" = true ]; then
  priv chgrp -R -- "$group" "$src" || die "cannot change the group"
else
  priv chgrp -- "$group" "$src" || die "cannot change the group"
fi
group_now=$(file_group "$src")
printf '{"ok":true,"path":%s,"group":%s,"message":%s}\n' "$(json_str "$src")" "$(json_str "$group_now")" "$(json_str "Changed group to $group_now")"
printf 'DONE Changed group to %s\n' "$group_now"
