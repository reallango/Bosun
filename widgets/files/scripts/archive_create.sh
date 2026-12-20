#!/bin/sh
# File Manager: create a tar, tar.gz or zip archive from items in one folder. Parameters: paths (one absolute path per
# line), dir (where the archive goes), name (archive name without or with its extension), format, jail, overwrite. The
# archive is written to a temporary name and renamed on success.
# >>> common helpers
# <<< common helpers (JSON, UTF-8 names, jail, stat)
# <<< common helpers
setup_jail
dir=${BOSUN_PARAM_dir:-}
name=${BOSUN_PARAM_name:-}
format=${BOSUN_PARAM_format:-tar.gz}
overwrite=${BOSUN_PARAM_overwrite:-false}
case "$format" in tar) ext=.tar ;; tar.gz) ext=.tar.gz ;; zip) ext=.zip ;; *) die "format must be tar, tar.gz or zip" ;; esac
valid_name "$name" || die "invalid archive name"
case "$format:$name" in
  tar.gz:*.tgz|tar.gz:*.tar.gz) ;;
  tar:*.tar) ;;
  zip:*.zip) ;;
  *) name="$name$ext" ;;
esac
check_item "$dir" || die "$ERR"
folder=$CHECKED
[ -d "$folder" ] || die "the destination is not a folder"
reap_stale_temps "$folder" '.bosun-archive.??????'
check_dest "$folder/$name" || die "$ERR"
dest=$CHECKED
if [ -e "$dest" ] || [ -L "$dest" ]; then [ "$overwrite" = true ] || die "exists"; fi

parent=
tmp=
tmpdir=
trap 'priv rm -f "$tmp"; [ -z "$tmpdir" ] || priv rm -rf "$tmpdir"' 0; trap 'exit 143' 1 2 15
set --
n=0
if single_source_path; then
  check_item "${BOSUN_PARAM_path:-}" || die "$ERR"
  src=$CHECKED
  parent=$(dirname "$src")
  set -- "./${src##*/}"
  n=1
else
  while IFS= read -r line; do
    [ -n "$line" ] || continue
    check_item "$line" || die "$ERR"
    src=$CHECKED
    sp=$(dirname "$src")
    [ -n "$parent" ] || parent=$sp
    [ "$parent" = "$sp" ] || die "all items must be in one folder"
    set -- "$@" "./${src##*/}"
    n=$((n + 1))
  done <<EOF
${BOSUN_PARAM_paths:-}
EOF
fi
[ "$n" -gt 0 ] || die "choose at least one item"
[ -n "$parent" ] || die "choose at least one item"
if [ "$parent" = / ]; then case "$dest" in /*) ;; *) die "the archive must be in the same folder as the items" ;; esac
else case "$dest" in "$parent"/*) ;; *) die "the archive must be in the same folder as the items" ;; esac
fi

if [ "$format" = zip ]; then
  command -v zip >/dev/null 2>&1 || die "zip is not installed on the host"
  # Info-ZIP refuses to update the empty file mktemp makes ("Zip file structure invalid", exit 3), so zip creates the
  # archive itself, inside a private folder of its own; the name it writes is never predictable.
  tmpdir=$(priv mktemp -d "$folder/.bosun-archive$(job_suffix).XXXXXX") || die "cannot write in that folder"
  tmp="$tmpdir/archive.zip"
  ( cd "$parent" && priv zip -q -r "$tmp" "$@" ) || die "cannot create the archive"
else
  tmp=$(priv mktemp "$folder/.bosun-archive$(job_suffix).XXXXXX") || die "cannot write in that folder"
  if [ "$format" = tar.gz ]; then
    priv tar -C "$parent" -czf "$tmp" "$@" || die "cannot create the archive"
  else
    priv tar -C "$parent" -cf "$tmp" "$@" || die "cannot create the archive"
  fi
fi
priv mv -f "$tmp" "$dest" || die "cannot save the archive"
priv chmod -- "$(default_file_mode)" "$dest" || die "cannot set the archive mode"
[ -z "$tmpdir" ] || priv rm -rf "$tmpdir"
trap - 0 1 2 15
touched_add "$dest"
stat_size "$dest"; size=$STAT_VALUE
msg="Created archive ${dest##*/}"
[ -z "$stat_warning" ] || msg="$msg; $stat_warning"
printf '{"ok":true,"path":%s,"size":%s,"touched":[%s],"warning":%s,"message":%s}\n' "$(json_str "$dest")" "$size" "$touched" "$(json_str "$stat_warning")" "$(json_str "$msg")"
printf 'DONE %s\n' "$msg"
