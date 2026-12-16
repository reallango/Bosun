#!/bin/sh
# File Manager: the entries of an archive. Parameters: path, jail. Sizes are only available for zip; tar entries are
# listed by name and kind, which is enough to confirm what an extract will write.
# >>> common helpers
# <<< common helpers (JSON, UTF-8 names, jail, stat)
# <<< common helpers
setup_jail
path=${BOSUN_PARAM_path:-}
check_follow "$path" || die "$ERR"
src=$CHECKED
[ -f "$src" ] || die "not a file"
for stale in '.bosun-archive.??????' '.bosun-extract.??????'; do reap_stale_temps "$(dirname -- "$src")" "$stale"; done
tmp=$(mktemp) || die "cannot write a temporary file"
trap 'rm -f "$tmp"' 0; trap 'exit 143' 1 2 15
case "$src" in
  *.zip)
    command -v unzip >/dev/null 2>&1 || die "unzip is not installed on the host"
    unzip -Z1 "$src" 2>/dev/null | head -n 2000 > "$tmp"
    ;;
  *.tar.gz|*.tgz)
    tar -tzf "$src" 2>/dev/null | head -n 2000 > "$tmp"
    ;;
  *.tar.xz|*.txz)
    tar -tJf "$src" 2>/dev/null | head -n 2000 > "$tmp"
    ;;
  *)
    tar -tf "$src" 2>/dev/null | head -n 2000 > "$tmp"
    ;;
esac
printf '{"path":%s,"items":[' "$(json_str "$src")"
first=1
while IFS= read -r line; do
  [ -n "$line" ] || continue
  [ "$first" = 1 ] || printf ','
  first=0
  case "$line" in */) kind="dir" ;; *) kind="file" ;; esac
  printf '{"name":%s,"kind":"%s","size":0}' "$(json_str "$line")" "$kind"
done < "$tmp"
printf ']}\n'
rm -f "$tmp"
trap - 0 1 2 15
