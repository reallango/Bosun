#!/bin/sh
# File Manager: extract an archive into a folder. Parameters: path (the archive), to (the folder), jail. It checks
# every member name (no absolute paths, no "..") and refuses symlink members, then extracts into a temporary folder
# first and copies the result in, so a broken archive does not leave half a tree behind.
# >>> common helpers
# <<< common helpers (JSON, UTF-8 names, jail, stat)
# <<< common helpers
setup_jail
path=${BOSUN_PARAM_path:-}
to=${BOSUN_PARAM_to:-}
check_follow "$path" || die "$ERR"
src=$CHECKED
[ -f "$src" ] || die "not a file"
check_follow "$to" || die "$ERR"
folder=$CHECKED
[ -d "$folder" ] || die "the destination is not a folder"
tmp=
members=
trap 'rm -rf "$tmp"; rm -f "$members"' 0 1 2 15
tmp=$(mktemp -d "$folder/.bosun-extract.XXXXXX") || die "cannot write in that folder"
members=$(mktemp) || die "cannot write a temporary file"
case "$src" in
  *.tar.gz|*.tgz|*.tar|*.tar.xz|*.txz)
    tar -tf "$src" > "$members" || die "cannot read the archive"
    if tar -tvf "$src" 2>/dev/null | awk '$1 ~ /^l/ { found = 1 } END { exit found ? 0 : 1 }'; then
      die "the archive contains a symbolic link"
    fi
    ;;
  *.zip)
    command -v unzip >/dev/null 2>&1 || die "unzip is not installed on the host"
    unzip -Z1 "$src" > "$members" 2>/dev/null || die "cannot read the archive"
    ;;
  *) die "unknown archive type" ;;
esac
while IFS= read -r member; do
  [ -n "$member" ] || continue
  case "$member" in
    /*|..|../*|*/..|*/../*) die "the archive contains an unsafe path: $member" ;;
  esac
done < "$members"
case "$src" in
  *.tar.gz|*.tgz) tar -xzf "$src" -C "$tmp" || die "cannot extract the archive" ;;
  *.tar) tar -xf "$src" -C "$tmp" || die "cannot extract the archive" ;;
  *.tar.xz|*.txz) tar -xJf "$src" -C "$tmp" || die "cannot extract the archive" ;;
  *.zip) unzip -q "$src" -d "$tmp" || die "cannot extract the archive" ;;
esac
cp -R -- "$tmp"/. "$folder"/ || die "cannot copy the extracted files"
rm -rf "$tmp"
rm -f "$members"
trap - 0 1 2 15
printf '{"ok":true,"path":%s}\n' "$(json_str "$folder")"
