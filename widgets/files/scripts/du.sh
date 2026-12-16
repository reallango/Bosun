#!/bin/sh
# File Manager: the size of every item in one folder, largest first. Parameters: path, jail, limit. Runs as a job so
# the person sees progress and can cancel; a symbolic link is measured as a link, never followed.
# >>> common helpers
# <<< common helpers (JSON, UTF-8 names, jail, stat)
# <<< common helpers
setup_jail
path=${BOSUN_PARAM_path:-/}
limit=${BOSUN_PARAM_limit:-200}
case "$limit" in ''|*[!0-9]*) die "limit must be a number" ;; esac
if [ "$limit" -lt 1 ] || [ "$limit" -gt 5000 ]; then die "limit must be 1-5000"; fi
check_item "$path" || die "$ERR"
dir=$CHECKED
[ -d "$dir" ] || die "not a folder"
tmp=$(mktemp) || die "cannot write a temporary file"
trap 'rm -f "$tmp"' 0; trap 'exit 143' 1 2 15
printf '[step] Measuring %s\n' "$dir" >&2
find "$dir" -mindepth 1 -maxdepth 1 -exec du -sk -- {} + > "$tmp" 2>/dev/null
tmp2=$(mktemp) || die "cannot write a temporary file"
trap 'rm -f "$tmp" "$tmp2"' 0; trap 'exit 143' 1 2 15
sort -rn "$tmp" | head -n "$limit" > "$tmp2"
printf '{"ok":true,"path":%s,"items":[' "$(json_str "$dir")"
first=1
tab=$(printf '\t')
while IFS="$tab" read -r size name; do
  [ -n "$name" ] || continue
  [ "$first" = 1 ] || printf ','
  first=0
  printf '{"name":%s,"path":%s,"size":%s}' "$(json_str "${name##*/}")" "$(json_str "$name")" "$(( ${size:-0} * 1024 ))"
done < "$tmp2"
printf '],"message":%s}\n' "$(json_str "Folder sizes ready")"
printf 'DONE Folder sizes ready\n'
rm -f "$tmp" "$tmp2"
trap - 0 1 2 15
