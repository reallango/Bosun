#!/bin/sh
# Virtual Machines (Linux): download an ISO into the first ISO folder. The download is checked against the SHA-256
# and/or the exact size before it is moved into place, and runs as a detached worker so a long download survives the
# SSH session. Steps print PROGRESS and DONE, or ERROR: on failure.
# The fragments (common.sh, libvirt_manage.sh, download.sh) are included above this comment by the package.
fail() { printf 'ERROR: %s\n' "$*"; exit 1; }
url=${BOSUN_PARAM_url:-}
sha=${BOSUN_PARAM_sha256:-}
size=${BOSUN_PARAM_size_bytes:-}
filename=${BOSUN_PARAM_filename:-}
case "$url" in https://*) ;; *) fail 'the URL must start with https://' ;; esac
case "$url" in *[\"\']*|*' '*) fail 'the URL contains a quote or a space' ;; esac
case "$filename" in ''|*[!A-Za-z0-9._-]*) fail 'the file name may use letters, digits, dots, underscores and dashes' ;; esac
case "$filename" in *.iso|*.ISO) ;; *) fail 'the file name must end in .iso' ;; esac
if [ -n "$sha" ]; then
  case "$sha" in *[!0-9a-fA-F]*) fail 'the SHA-256 must be 64 hex characters' ;; esac
  [ ${#sha} -eq 64 ] || fail 'the SHA-256 must be 64 hex characters'
fi
if [ -n "$size" ]; then case "$size" in *[!0-9]*) fail 'the size must be a whole number of bytes' ;; esac; fi
[ -n "$sha" ] || [ -n "$size" ] || fail 'give a SHA-256 or the exact size to check the download'
dir=$(lv_first_iso_dir)
dest="$dir/$filename"
[ -e "$dest" ] && fail "a file already exists at $dest"
lv_sudo
total=$size
if [ -z "$total" ] && have curl; then
  total=$(curl -sIL --max-time 20 "$url" 2>/dev/null | sed -n 's/^[Cc]ontent-[Ll]ength:[[:space:]]*\([0-9][0-9]*\).*/\1/p' | tail -n 1)
fi
case "$total" in ''|*[!0-9]*) total=0 ;; esac
# Unraid's ISO share belongs to the users group: Unraid's own VM Manager and the people using the share have to read
# the file, and the download runs as root through sudo.
own=''
lv_unraid && own='users:0644'
start_download "$url" "$sha" "$size" "$dest" sha256 "$own" || exit 1
follow_download "$total"
if [ "$DL_DONE" = 0 ]; then
  printf 'DONE The ISO was saved to %s and passed its check.\n' "$dest"
elif [ "$DL_DONE" = 2 ]; then
  _why=$(sed -n '1p' "$DL_ERR" 2>/dev/null | cut -c1-300)
  printf 'ERROR: %s\n' "${_why:-the download failed}"
  exit 1
else
  printf 'DONE The download is still running in the background; it will appear in the ISO list when its check passes.\n'
fi
