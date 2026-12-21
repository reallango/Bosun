#!/bin/sh
# File Manager: set one file's modified time. Parameters: path, modified (seconds since the epoch), jail.
# A link or a folder is refused: the time of a link can reach a target outside the jail, and a folder's time belongs to
# the tree, not to a transfer. `touch -d @N` is used where the host takes it; a host whose touch cannot parse it gets a
# UTC stamp through `touch -t`. The new time is read back either way, so a host that silently ignored the request fails
# here instead of reporting a time it never set. A read-only file is reported as such by touch, never forced.
# >>> common helpers
# <<< common helpers (JSON, UTF-8 names, jail, stat)
# <<< common helpers
setup_jail
path=${BOSUN_PARAM_path:-}
modified=${BOSUN_PARAM_modified:-}
case "$modified" in ''|*[!0-9]*) die "modified must be a number of seconds since the epoch" ;; esac
check_item "$path" || die "$ERR"
src=$CHECKED
[ "$ITEM_LINK" = true ] && die "the path is a symbolic link; links are never modified"
if [ -d "$src" ]; then die "the path is a folder, not a file"; fi
[ -f "$src" ] || die "the path is not a regular file"
is_elevated && require_sudo

# -h keeps touch off a link, where the host has it; the read-back below proves the time really changed.
touch_epoch() {
  # shellcheck disable=SC2086 # the option list is empty or "-h", never a file name
  if ! priv touch $1 -d "@$modified" -- "$src" 2>/dev/null; then return 1; fi
  [ "$(file_mtime "$src")" = "$modified" ]
}

utc_stamp() {
  # [[CC]YY]MMDDhhmm[.SS] in UTC, the form every touch understands. GNU date and BSD date disagree on the option.
  if _s=$(date -u -d "@$modified" +%Y%m%d%H%M.%S 2>/dev/null); then printf '%s' "$_s"; return 0; fi
  if _s=$(date -u -r "$modified" +%Y%m%d%H%M.%S 2>/dev/null); then printf '%s' "$_s"; return 0; fi
  return 1
}

if ! touch_epoch -h && ! touch_epoch ''; then
  stamp=$(utc_stamp) || die "cannot set the modified time: this host's touch does not take an epoch"
  # touch -t reads the stamp in the host's own time zone, so the zone is pinned to UTC for this one call
  priv env TZ=UTC touch -t "$stamp" -- "$src" || die "cannot set the modified time"
  [ "$(file_mtime "$src")" = "$modified" ] || die "cannot set the modified time"
fi
printf '{"ok":true,"path":%s,"modified":%s}\n' "$(json_str "$src")" "$modified"
