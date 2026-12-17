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
reap_stale_temps "$folder" '.bosun-extract.??????'
tmp=
members=
rawtmp=
trap 'priv rm -rf "$tmp"; rm -f "$members" "$rawtmp"' 0; trap 'exit 143' 1 2 15
tmp=$(priv mktemp -d "$folder/.bosun-extract$(job_suffix).XXXXXX") || die "cannot write in that folder"
members=$(mktemp) || die "cannot write a temporary file"
case "$src" in
  *.tar.gz|*.tgz)
    rawtmp=$(mktemp) || die "cannot write a temporary file"
    priv gzip -dc "$src" > "$rawtmp" || die "cannot read the archive"
    tar_member_names "$rawtmp" > "$members" || die "cannot read the archive"
    if tar -tvzf "$src" 2>/dev/null | awk '$1 ~ /^l/ { found = 1 } END { exit found ? 0 : 1 }'; then
      die "the archive contains a symbolic link"
    fi
    ;;
  *.tar)
    tar_member_names "$src" > "$members" || die "cannot read the archive"
    if tar -tvf "$src" 2>/dev/null | awk '$1 ~ /^l/ { found = 1 } END { exit found ? 0 : 1 }'; then
      die "the archive contains a symbolic link"
    fi
    ;;
  *.tar.xz|*.txz)
    rawtmp=$(mktemp) || die "cannot write a temporary file"
    priv xz -dc "$src" > "$rawtmp" || die "cannot read the archive"
    tar_member_names "$rawtmp" > "$members" || die "cannot read the archive"
    if tar -tvJf "$src" 2>/dev/null | awk '$1 ~ /^l/ { found = 1 } END { exit found ? 0 : 1 }'; then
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
  *.tar.gz|*.tgz) priv tar -xzf "$src" -C "$tmp" || die "cannot extract the archive" ;;
  *.tar) priv tar -xf "$src" -C "$tmp" || die "cannot extract the archive" ;;
  *.tar.xz|*.txz) priv tar -xJf "$src" -C "$tmp" || die "cannot extract the archive" ;;
  *.zip) priv unzip -q "$src" -d "$tmp" || die "cannot extract the archive" ;;
esac
priv cp -R -- "$tmp"/. "$folder"/ || die "cannot copy the extracted files"
# Each top-level entry is a root of the new tree; the ownership step applies to the whole tree under it.
for entry in "$tmp"/* "$tmp"/.[!.]* "$tmp"/..?*; do
  if [ -e "$entry" ] || [ -L "$entry" ]; then touched_add "$folder/${entry##*/}"; fi
done
priv rm -rf "$tmp"
rm -f "$members"
trap - 0 1 2 15
printf '{"ok":true,"path":%s,"touched":[%s],"message":%s}\n' "$(json_str "$folder")" "$touched" "$(json_str "Extracted to ${folder##*/}")"
printf 'DONE Extracted to %s\n' "${folder##*/}"
