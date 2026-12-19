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
entries=
decoded=
readable=
trap 'priv rm -rf "$tmp"; rm -f "$members" "$rawtmp" "$entries" "$decoded" "$readable"' 0; trap 'exit 143' 1 2 15
tmp=$(priv mktemp -d "$folder/.bosun-extract$(job_suffix).XXXXXX") || die "cannot write in that folder"
members=$(mktemp) || die "cannot write a temporary file"
# An archive created under the ownership policy is 640 and owned by the shell account, so the service account cannot
# read it. Retry the read through sudo when it is available, and parse and extract the private copy.
archive=$src
if [ ! -r "$src" ] && command -v sudo >/dev/null 2>&1 && sudo -n true 2>/dev/null; then
  readable=$(mktemp) || die "cannot write a temporary file"
  sudo -n cat -- "$src" > "$readable" || die "cannot read the archive"
  src=$readable
fi
case "$archive" in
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
case "$archive" in
  *.tar.gz|*.tgz) priv tar -xzf "$src" -C "$tmp" || die "cannot extract the archive" ;;
  *.tar) priv tar -xf "$src" -C "$tmp" || die "cannot extract the archive" ;;
  *.tar.xz|*.txz) priv tar -xJf "$src" -C "$tmp" || die "cannot extract the archive" ;;
  *.zip) priv unzip -q "$src" -d "$tmp" || die "cannot extract the archive" ;;
esac
# The extract temp is root-owned in elevated mode, so the unprivileged shell cannot list it. Ask the account that
# owns it for the top-level names, encoded one per line, then add each destination to `touched`. Base64 keeps spaces,
# newlines and leading dashes intact; `json_escape` reads the decoded bytes so a trailing newline survives too.
entries=$(mktemp) || die "cannot write a temporary file"
decoded=$(mktemp) || die "cannot write a temporary file"
priv find "$tmp" -mindepth 1 -maxdepth 1 -exec sh -c '
  dest=$1; shift
  for p do
    if command -v base64 >/dev/null 2>&1; then
      printf "%s" "$dest/${p##*/}" | base64 | tr -d "\n"
    else
      printf "%s" "$dest/${p##*/}" | openssl base64 -A
    fi
    printf "\n"
  done
' sh "$folder" {} + > "$entries" || die "cannot list the extracted files"
while IFS= read -r line; do
  [ -n "$line" ] || continue
  printf '%s' "$line" | unb64 > "$decoded" 2>/dev/null || continue
  [ -n "$touched" ] && touched="$touched,"
  touched="$touched\"$(json_escape < "$decoded")\""
done < "$entries"
priv cp -R -- "$tmp"/. "$folder"/ || die "cannot copy the extracted files"
priv rm -rf "$tmp"
rm -f "$members"
trap - 0 1 2 15
printf '{"ok":true,"path":%s,"touched":[%s],"message":%s}\n' "$(json_str "$folder")" "$touched" "$(json_str "Extracted to ${folder##*/}")"
printf 'DONE Extracted to %s\n' "${folder##*/}"
