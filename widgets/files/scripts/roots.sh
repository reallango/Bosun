#!/bin/sh
# File Manager: the places shown in the browser's sidebar. Parameters: roots (comma separated), jail. A place outside
# the jail is left out instead of failing the whole listing.
# >>> common helpers
# <<< common helpers (JSON, UTF-8 names, jail, stat)
# <<< common helpers
setup_jail
printf '{"roots":['
first=1
oldIFS=$IFS
IFS=,
set -f
for r in ${BOSUN_PARAM_roots:-/}; do
  [ -n "$r" ] || continue
  rp=$(real_path "$r")
  [ -n "$rp" ] || continue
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
