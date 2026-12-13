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
set --
if single_source_path; then
  check_item "${BOSUN_PARAM_path:-}" || die "$ERR"
  p=$CHECKED
  first=$(dirname -- "$p")
  set -- "./${p##*/}"
else
  while IFS= read -r line; do
    [ -n "$line" ] || continue
    check_item "$line" || die "$ERR"
    p=$CHECKED
    [ -z "$first" ] && first=$(dirname -- "$p")
    [ "$(dirname -- "$p")" = "$first" ] || same=false
    set -- "$@" "./${p##*/}"
  done <<EOF
${BOSUN_PARAM_paths:-}
EOF
fi
[ -n "$first" ] || die "select at least one item"
if [ "$format" = zip ] && command -v zip >/dev/null 2>&1; then
  printf '{"name":"files.zip","type":"application/zip"}\n'
  if [ "$same" = true ]; then
    (cd "$first" && zip -q -r -y - "$@")
  else
    die "select items from one folder to download a zip"
  fi
else
  printf '{"name":"files.tar.gz","type":"application/gzip"}\n'
  if [ "$same" = true ]; then
    (cd "$first" && tar -czf - "$@")
  else
    die "select items from one folder to download an archive"
  fi
fi
trap - 0 1 2 15
