#!/bin/sh
# File Manager: find names below a folder. Parameters: path, jail, query, limit, depth, kind, min_size, max_size,
# modified_since. The search is a case-insensitive substring match, bounded by depth (default 8), limit (default 200,
# max 5000) and the job timeout. It never follows a symbolic link out of the jail. Filters are applied to the item
# itself; a directory's size is not measured here (use the folder-size action).
# >>> common helpers
# <<< common helpers (JSON, UTF-8 names, jail, stat)
# <<< common helpers
setup_jail
path=${BOSUN_PARAM_path:-/}
query=${BOSUN_PARAM_query:-}
limit=${BOSUN_PARAM_limit:-200}
depth=${BOSUN_PARAM_depth:-8}
kind=${BOSUN_PARAM_kind:-any}
min_size=${BOSUN_PARAM_min_size:-0}
max_size=${BOSUN_PARAM_max_size:-0}
modified_since=${BOSUN_PARAM_modified_since:-0}
for n in "$limit" "$depth" "$min_size" "$max_size" "$modified_since"; do
  case "$n" in ''|*[!0-9]*) die "numeric parameters must be numbers" ;; esac
done
if [ "$limit" -lt 1 ] || [ "$limit" -gt 5000 ]; then die "limit must be 1-5000"; fi
if [ "$depth" -lt 1 ] || [ "$depth" -gt 32 ]; then die "depth must be 1-32"; fi
case "$kind" in any|file|dir|link) ;; *) die "kind must be any, file, dir or link" ;; esac
check_follow "$path" || die "$ERR"
dir=$CHECKED
[ -d "$dir" ] || die "not a folder"
legacy_search_items() {
  tmp=$(mktemp) || die "cannot write a temporary file"
  trap 'rm -f "$tmp"' 0 1 2 15
  if [ -n "$query" ]; then
    find "$dir" -maxdepth "$depth" -iname "*$query*" -print 2>/dev/null > "$tmp"
  else
    find "$dir" -maxdepth "$depth" -mindepth 1 -print 2>/dev/null > "$tmp"
  fi
  first=1
  n=0
  while IFS= read -r p; do
    [ -e "$p" ] || [ -L "$p" ] || continue
    if [ "$kind" = file ] && { [ ! -f "$p" ] || [ -L "$p" ]; }; then continue; fi
    if [ "$kind" = dir ] && { [ ! -d "$p" ] || [ -L "$p" ]; }; then continue; fi
    if [ "$kind" = link ] && [ ! -L "$p" ]; then continue; fi
    if [ -f "$p" ] && [ ! -L "$p" ]; then
      size=$(file_size "$p"); size=${size:-0}
      [ "$min_size" -gt 0 ] && [ "$size" -lt "$min_size" ] && continue
      [ "$max_size" -gt 0 ] && [ "$size" -gt "$max_size" ] && continue
    fi
    if [ "$modified_since" -gt 0 ]; then
      m=$(file_mtime "$p"); m=${m:-0}
      [ "$m" -lt "$modified_since" ] && continue
    fi
    [ "$first" = 1 ] || printf ','
    first=0
    LIST_DIR=$dir emit_item "$p"
    n=$((n + 1))
    [ "$n" -ge "$limit" ] && break
  done < "$tmp"
  rm -f "$tmp"
  trap - 0 1 2 15
}

stats=$(mktemp) || die "cannot write a temporary file"
items=$(mktemp) || die "cannot write a temporary file"
trap 'rm -f "$stats" "$items"' 0 1 2 15
parent_dev=$(file_dev "$dir")
printf '[step] Searching %s\n' "$dir" >&2
if [ -n "$query" ]; then
  find "$dir" -maxdepth "$depth" -iname "*$query*" -exec stat -c "$LIST_FMT" -- {} + > "$stats" 2>/dev/null
else
  find "$dir" -maxdepth "$depth" -mindepth 1 -exec stat -c "$LIST_FMT" -- {} + > "$stats" 2>/dev/null
fi
printf '{"path":%s,"query":%s,"items":[' "$(json_str "$dir")" "$(json_str "$query")"
if emit_stat_items "$dir" "$parent_dev" "$kind" "$min_size" "$max_size" "$modified_since" "$limit" search < "$stats" > "$items"; then
  cat "$items"
else
  legacy_search_items
fi
printf ']}\n'
rm -f "$stats" "$items"
trap - 0 1 2 15
