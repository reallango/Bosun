#!/bin/sh
# File Manager: find names below a folder. Parameters: path, jail, query, limit. The search is a case-insensitive
# substring match up to eight folders deep; it is bounded by limit and never follows a symbolic link out of the jail.
# >>> common helpers
# <<< common helpers
setup_jail
path=${BOSUN_PARAM_path:-/}
query=${BOSUN_PARAM_query:-}
limit=${BOSUN_PARAM_limit:-200}
case "$limit" in ''|*[!0-9]*) die "limit must be a number" ;; esac
if [ "$limit" -lt 1 ] || [ "$limit" -gt 2000 ]; then die "limit must be 1-2000"; fi
[ -n "$query" ] || die "type something to search for"
check_existing "$path" || die "$ERR"
dir=$CHECKED
[ -d "$dir" ] || die "not a folder"
tmp=$(mktemp) || die "cannot write a temporary file"
trap 'rm -f "$tmp"' 0 1 2 15
printf '{"path":%s,"query":%s,"items":[' "$(json_str "$dir")" "$(json_str "$query")"
# -iname treats * and ? in the query as wildcards; that is a search convenience, not a path operation.
find "$dir" -maxdepth 8 -iname "*$query*" -print 2>/dev/null | head -n "$limit" > "$tmp"
first=1
while IFS= read -r p; do
  [ -e "$p" ] || [ -L "$p" ] || continue
  [ "$first" = 1 ] || printf ','
  first=0
  LIST_DIR=$dir emit_item "$p"
done < "$tmp"
rm -f "$tmp"
trap - 0 1 2 15
printf ']}\n'
