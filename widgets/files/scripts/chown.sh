#!/bin/sh
# File Manager: change the owner (and optionally group) of one item. Parameters: path, owner, group, jail, recursive.
# Needs files.admin; a symlink is refused so ownership is never changed through a link outside the jail.
# >>> common helpers
# <<< common helpers (JSON, UTF-8 names, jail, stat)
# <<< common helpers
setup_jail
path=${BOSUN_PARAM_path:-}
owner=${BOSUN_PARAM_owner:-}
group=${BOSUN_PARAM_group:-}
recursive=${BOSUN_PARAM_recursive:-false}
case "$owner" in ''|*[!A-Za-z0-9_.-]*) die "invalid owner" ;; esac
case "$group" in *[!A-Za-z0-9_.-]*) die "invalid group" ;; esac
check_item "$path" || die "$ERR"
src=$CHECKED
[ "$ITEM_LINK" = true ] && die "changing ownership through a symbolic link is refused"
refuse_destructive "$src" || die "$ERR"
spec=$owner
[ -n "$group" ] && spec="$owner:$group"
if [ "$recursive" = true ]; then
  priv chown -R -- "$spec" "$src" || die "cannot change the owner"
else
  priv chown -- "$spec" "$src" || die "cannot change the owner"
fi
stat_owner "$src"; owner_now=$STAT_VALUE
stat_group "$src"; group_now=$STAT_VALUE
if [ -n "$owner_now" ] && [ -n "$group_now" ]; then msg="Changed owner to $owner_now:$group_now"; else msg="Changed owner"; fi
[ -z "$stat_warning" ] || msg="$msg; $stat_warning"
printf '{"ok":true,"path":%s,"owner":%s,"group":%s,"warning":%s,"message":%s}\n' "$(json_str "$src")" "$(json_str "$owner_now")" "$(json_str "$group_now")" "$(json_str "$stat_warning")" "$(json_str "$msg")"
printf 'DONE %s\n' "$msg"
