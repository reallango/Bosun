#!/bin/sh
# File Manager: stream a tar.gz (or zip when zip is installed) of the selected items. No temporary archive is written;
# the archive is the stdout of this script. Parameters: paths (one absolute path per line), jail, format. Each selected
# item is checked with lstat semantics, so a symlink is archived as a link. A single folder or several items work.
# >>> common helpers
# <<< common helpers (JSON, UTF-8 names, jail, stat)
# <<< common helpers
setup_jail
format=${BOSUN_PARAM_format:-tar.gz}
case "$format" in tar.gz|zip) ;; *) die "unknown archive format" ;; esac
first=
same=true
list=$(mktemp) || die "cannot write a temporary file"
trap 'rm -f "$list"' 0 1 2 15
while IFS= read -r line; do
  [ -n "$line" ] || continue
  check_item "$line" || die "$ERR"
  p=$CHECKED
  [ -z "$first" ] && first=$(dirname -- "$p")
  [ "$(dirname -- "$p")" = "$first" ] || same=false
  printf '%s\n' "${p##*/}" >> "$list"
done <<EOF
${BOSUN_PARAM_paths:-}
EOF
[ -n "$first" ] || die "select at least one item"
if [ "$format" = zip ] && command -v zip >/dev/null 2>&1; then
  printf '{"name":"files.zip","type":"application/zip"}\n'
  if [ "$same" = true ]; then
    (cd "$first" && zip -q -r -y -@ < "$list")
  else
    die "select items from one folder to download a zip"
  fi
else
  printf '{"name":"files.tar.gz","type":"application/gzip"}\n'
  if [ "$same" = true ]; then
    (cd "$first" && tar -czf - -T "$list")
  else
    die "select items from one folder to download an archive"
  fi
fi
rm -f "$list"
trap - 0 1 2 15
