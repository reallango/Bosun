#!/bin/sh
# File Manager: one folder, as JSON. Parameters: path, jail. Names are sent with a UTF-8-safe display name and the
# exact bytes in name_b64; hidden, mount and broken-link flags let the browser explain what it shows. The listing is
# capped at 6000 entries.
# >>> common helpers
# <<< common helpers (JSON, UTF-8 names, jail, stat)
# <<< common helpers
setup_jail
path=${BOSUN_PARAM_path:-/}
check_existing "$path" || die "$ERR"
dir=$CHECKED
[ -d "$dir" ] || die "not a folder"
# Without read and search permission find prints nothing and the folder would look empty; say so instead.
{ [ -r "$dir" ] && [ -x "$dir" ]; } || die "permission denied"
for stale in '.bosun-archive.??????' '.bosun-extract.??????' '.bosun-upload.??????' '.bosun-write.??????'; do reap_stale_temps "$dir" "$stale"; done
reap_dead_job_temps "$dir" archive
reap_dead_job_temps "$dir" extract
reap_dead_job_temps "$dir" upload

# The old per-item path is kept for a name that contains one of the stat record separators, or a host whose stat
# cannot answer the batch format. It is slower but rare, and it keeps every hostile name working. It uses the same
# byte budget, so its JSON also ends cleanly.
legacy_list_items() {
  first=1
  count=0
  used=0
  legacy_truncated=false
  rowtmp=$(mktemp) || die "cannot write a temporary file"
  if [ "$dir" = / ]; then set -- /* /.[!.]* /..?*; else set -- "$dir"/* "$dir"/.[!.]* "$dir"/..?*; fi
  for p in "$@"; do
    [ -e "$p" ] || [ -L "$p" ] || continue
    count=$((count + 1))
    if [ "$count" -gt 6000 ]; then legacy_truncated=true; break; fi
    LIST_DIR=$dir emit_item "$p" > "$rowtmp"
    size=$(wc -c < "$rowtmp" 2>/dev/null)
    size=${size:-0}
    if [ $((used + size + (first ? 0 : 1))) -gt "$budget" ]; then legacy_truncated=true; break; fi
    [ "$first" = 1 ] || printf ','
    used=$((used + size + (first ? 0 : 1)))
    first=0
    cat "$rowtmp"
  done
  rm -f "$rowtmp"
}

stats=$(mktemp) || die "cannot write a temporary file"
items=$(mktemp) || die "cannot write a temporary file"
trap 'rm -f "$stats" "$items"' 0; trap 'exit 143' 1 2 15
parent_dev=$(file_dev "$dir")
budget=$(output_budget)
find "$dir" -mindepth 1 -maxdepth 1 -exec stat -c "$LIST_FMT" -- {} + > "$stats" 2>/dev/null
total_items=$(count_records "$stats")
truncated=false
if emit_stat_items "$dir" "$parent_dev" any 0 0 0 6000 list "$budget" < "$stats" > "$items"; then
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
[ -n "$total_items" ] && printf ',"total":%s' "$total_items"
free_total=$(df -Pk "$dir" 2>/dev/null | awk 'END { print $4, $2 }')
read -r free fs_total <<EOF
$free_total
EOF
if [ -n "$free" ] && [ -n "$fs_total" ]; then printf ',"free":%s,"fs_total":%s' "$(( free * 1024 ))" "$(( fs_total * 1024 ))"; fi
printf '}\n'
rm -f "$stats" "$items"
trap - 0 1 2 15
