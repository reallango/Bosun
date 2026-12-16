#!/bin/sh
# File Manager: one folder on the Unraid flash drive, as JSON, read-only through the service account. Parameters:
# path, jail. Only /boot and below are accepted; sensitive names and inodes are marked blocked in the listing.
# >>> common helpers
# <<< common helpers (JSON, UTF-8 names, jail, stat)
# <<< common helpers
boot_setup
path=${BOSUN_PARAM_path:-$BOOT_ROOT}
boot_check_path "$path" || die "$ERR"
dir=$BOOT_PATH
boot_is_dir "$dir" || die "not a folder"
boot_can_list "$dir" || die "permission denied"

stats=$(mktemp) || die "cannot write a temporary file"
items=$(mktemp) || die "cannot write a temporary file"
trap 'rm -f "$stats" "$items" "$BOOT_BLOCKED_INODES"' 0 1 2 15
parent_dev=$(boot_stat '%d' "$dir")
budget=$(output_budget)
boot_list_dir "$dir" > "$stats"
total_items=$(count_records "$stats")
truncated=false
if emit_boot_stat_items "$dir" "$parent_dev" 6000 "$budget" < "$stats" > "$items"; then
  :
else
  rc=$?
  if [ "$rc" = 42 ]; then truncated=true; else die "cannot read the folder"; fi
fi
printf '{"path":%s,"items":[' "$(json_str "$dir")"
cat "$items"
printf ']'
[ "$truncated" = true ] && printf ',"truncated":true'
[ -n "$total_items" ] && printf ',"total":%s' "$total_items"
printf ',"boot":true,"read_only":true}\n'
rm -f "$stats" "$items"
trap - 0 1 2 15
