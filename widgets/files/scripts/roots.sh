#!/bin/sh
# File Manager: the places shown in the browser's sidebar. Parameters: roots (comma separated), jail. A place outside
# the jail is left out instead of failing the whole listing. On Unraid the built-in default is replaced by the array,
# its disks and pools, so the sidebar shows the storage the host actually has.
# >>> common helpers
# <<< common helpers (JSON, UTF-8 names, jail, stat)
# <<< common helpers
setup_jail
# The unchanged manifest default. A user-customised value is used exactly as it is.
files_default_roots=/,/home,/srv,/var/log,/tmp

unraid_default_roots() {
  mnt=${BOSUN_UNRAID_MNT:-/mnt}
  first=1
  add_root() {
    [ -d "$1" ] || return 0
    [ "$first" = 1 ] || printf ','
    first=0
    printf '%s' "$1"
  }
  add_root "$mnt/user"
  disks=$(for d in "$mnt"/disk[0-9]*; do
    [ -d "$d" ] || continue
    num=${d##*/disk}
    case "$num" in ''|*[!0-9]*) continue ;; esac
    printf '%s\t%s\n' "$num" "$d"
  done | sort -n | cut -f 2-)
  oldIFS=$IFS
  IFS='
'
  for d in $disks; do [ -n "$d" ] && add_root "$d"; done
  IFS=$oldIFS
  for d in "$mnt"/*; do
    [ -d "$d" ] || continue
    [ -L "$d" ] && continue
    name=${d##*/}
    case "$name" in user|user0|disks|remotes|addons|rootshare) continue ;; esac
    case "$name" in
      disk[0-9]*) num=${name#disk}; case "$num" in ''|*[!0-9]*) ;; *) continue ;; esac ;;
    esac
    is_mount_point "$d" || continue
    add_root "$d"
  done
  add_root /home
  add_root /var/log
  add_root /tmp
}

roots=${BOSUN_PARAM_roots:-/}
if [ "$roots" = "$files_default_roots" ] && unraid_host; then
  roots=$(unraid_default_roots)
fi
printf '{"roots":['
first=1
oldIFS=$IFS
IFS=,
set -f
for r in $roots; do
  [ -n "$r" ] || continue
  rp=$(real_path "$r")
  [ -n "$rp" ] || continue
  if unraid_host; then
    br=${BOSUN_BOOT_DIR:-/boot}
    case "$rp" in "$br"|"$br"/*) continue ;; esac
  fi
  jail_ok "$rp" || continue
  [ -d "$rp" ] || continue
  label=${rp##*/}
  [ -n "$label" ] || label=/
  [ "$first" = 1 ] || printf ','
  first=0
  printf '{"name":%s,"path":%s}' "$(json_str "$label")" "$(json_str "$rp")"
done
IFS=$oldIFS
set +f
printf ']}\n'
