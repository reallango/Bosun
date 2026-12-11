#!/bin/sh
# File Manager: one folder, as JSON. Parameters: path, jail. Names are sent with a UTF-8-safe display name and the
# exact bytes in name_b64; hidden, mount and broken-link flags let the browser explain what it shows. The listing is
# capped at 5000 entries.
# >>> common helpers
# <<< common helpers (JSON, UTF-8 names, jail, stat)
# <<< common helpers
setup_jail
path=${BOSUN_PARAM_path:-/}
check_existing "$path" || die "$ERR"
dir=$CHECKED
[ -d "$dir" ] || die "not a folder"

# The old per-item path is kept for a name that contains one of the stat record separators, or a host whose stat
# cannot answer the batch format. It is slower but rare, and it keeps every hostile name working.
legacy_list_items() {
  first=1
  count=0
  legacy_truncated=false
  if [ "$dir" = / ]; then set -- /* /.[!.]* /..?*; else set -- "$dir"/* "$dir"/.[!.]* "$dir"/..?*; fi
  for p in "$@"; do
    [ -e "$p" ] || [ -L "$p" ] || continue
    count=$((count + 1))
    if [ "$count" -gt 5000 ]; then legacy_truncated=true; break; fi
    [ "$first" = 1 ] || printf ','
    first=0
    LIST_DIR=$dir emit_item "$p"
  done
}

stats=$(mktemp) || die "cannot write a temporary file"
items=$(mktemp) || die "cannot write a temporary file"
trap 'rm -f "$stats" "$items"' 0 1 2 15
parent_dev=$(file_dev "$dir")
find "$dir" -mindepth 1 -maxdepth 1 -exec stat -c "$LIST_FMT" -- {} + > "$stats" 2>/dev/null
truncated=false
if emit_stat_items "$dir" "$parent_dev" any 0 0 0 5000 list < "$stats" > "$items"; then
  :
else
  rc=$?
  if [ "$rc" = 42 ]; then
    truncated=true
  else
    legacy_list_items > "$items"
    truncated=$legacy_truncated
  fi
fi
printf '{"path":%s,"items":[' "$(json_str "$dir")"
cat "$items"
printf ']'
[ "$truncated" = true ] && printf ',"truncated":true'
free_total=$(df -Pk "$dir" 2>/dev/null | awk 'END { print $4, $2 }')
read -r free total <<EOF
$free_total
EOF
if [ -n "$free" ] && [ -n "$total" ]; then printf ',"free":%s,"total":%s' "$(( free * 1024 ))" "$(( total * 1024 ))"; fi
printf '}\n'
rm -f "$stats" "$items"
trap - 0 1 2 15
