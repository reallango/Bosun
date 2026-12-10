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

printf '{"path":%s,"items":[' "$(json_str "$dir")"
first=1
count=0
truncated=false
if [ "$dir" = / ]; then set -- /* /.[!.]* /..?*; else set -- "$dir"/* "$dir"/.[!.]* "$dir"/..?*; fi
for p in "$@"; do
  [ -e "$p" ] || [ -L "$p" ] || continue
  count=$((count + 1))
  if [ "$count" -gt 5000 ]; then truncated=true; break; fi
  [ "$first" = 1 ] || printf ','
  first=0
  LIST_DIR=$dir emit_item "$p"
done
printf ']'
[ "$truncated" = true ] && printf ',"truncated":true'
free_total=$(df -Pk "$dir" 2>/dev/null | awk 'END { print $4, $2 }')
read -r free total <<EOF
$free_total
EOF
if [ -n "$free" ] && [ -n "$total" ]; then printf ',"free":%s,"total":%s' "$(( free * 1024 ))" "$(( total * 1024 ))"; fi
printf '}\n'
