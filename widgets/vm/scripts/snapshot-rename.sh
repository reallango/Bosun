#!/bin/sh
# Virtual Machines (Linux): rename a libvirt snapshot and/or change its description. virsh has no non-interactive
# snapshot-rename, so the snapshot XML is edited (the top-level name and description only) and redefined with
# `snapshot-create --redefine`, which is what `snapshot-edit --rename` does. A snapshot Bosun created keeps its
# `bosun: ` marker, so retention still recognises it; a snapshot Bosun did not create never gets the marker.
# Prints `DONE ...` or `ERROR: ...` and exits non-zero.
# The fragments (common.sh, libvirt_manage.sh, snapshot.sh) are included above this comment by the package.
fail() { printf 'ERROR: %s\n' "$*"; exit 1; }
id=${BOSUN_PARAM_id:-}
backend=${BOSUN_PARAM_backend:-}
snapshot=${BOSUN_PARAM_snapshot:-}
new_name=${BOSUN_PARAM_new_name:-}
description=${BOSUN_PARAM_description:-}
access=${BOSUN_PARAM_access:-}
[ "$access" = sudo ] || access=''

case "$id" in [0-9a-fA-F]*-[0-9a-fA-F]*-[0-9a-fA-F]*-[0-9a-fA-F]*-[0-9a-fA-F]*) ;; *) fail 'invalid VM id' ;; esac
[ "$backend" = libvirt ] || fail 'this VM is not managed by libvirt'
[ -n "$snapshot" ] || fail 'choose a snapshot'
case "$snapshot" in [A-Za-z0-9]*) ;; *) fail 'invalid snapshot name' ;; esac
case "$snapshot" in *[!A-Za-z0-9._[:space:]-]*) fail 'invalid snapshot name' ;; esac
[ -n "$new_name" ] || new_name=$snapshot
case "$new_name" in [A-Za-z0-9]*) ;; *) fail 'the new name must start with a letter or digit' ;; esac
case "$new_name" in *[!A-Za-z0-9._[:space:]-]*) fail 'the new name may use letters, digits, dots, dashes, underscores and spaces' ;; esac
[ "${#new_name}" -le 100 ] || fail 'the new name is too long'
description=$(printf '%s' "$description" | tr -d '\000-\037' | cut -c1-300)

lv_ready || exit 1
vm_name=$(lv_name "$id")
[ -n "$vm_name" ] || fail 'this VM was not found; refresh the list'
_tree=$(mktemp 2>/dev/null) || _tree=/tmp/bosun-snaprename.$$
snap_tree "$id" > "$_tree"
if ! awk -F'|' -v n="$snapshot" '$1 == n { found = 1 } END { exit !found }' "$_tree"; then
  rm -f "$_tree"
  fail "the snapshot $snapshot was not found; refresh the list"
fi
rm -f "$_tree"

if snap_is_bosun "$id" "$snapshot"; then
  new_desc=$(snap_marker_description "$description")
else
  new_desc=$description
fi
_new_name_xml=$(snap_xml_escape "$new_name")
_new_desc_xml=$(snap_xml_escape "$new_desc")
_xml=$(mktemp 2>/dev/null) || fail 'cannot create a temporary file'
snap_dumpxml "$id" "$snapshot" | awk -v n="$_new_name_xml" -v d="$_new_desc_xml" '
  {
    if (!done_name && /<name>/) { sub(/<name>[^<]*<\/name>/, "<name>" n "</name>"); done_name = 1 }
    if (!hasdesc && /<description>/) { sub(/<description>.*<\/description>/, "<description>" d "</description>"); hasdesc = 1 }
    if (!hasdesc && /<\/domainsnapshot>/) { sub(/<\/domainsnapshot>/, "<description>" d "</description></domainsnapshot>"); hasdesc = 1 }
    print
  }
' > "$_xml"
if [ ! -s "$_xml" ]; then
  rm -f "$_xml"
  fail 'libvirt did not return the snapshot XML'
fi
set -- snapshot-create "$id" "$_xml" --redefine
snap_is_current "$id" "$snapshot" && set -- "$@" --current
_err=$(mktemp 2>/dev/null) || _err=/tmp/bosun-snaprename.$$
if ! snap_run_t $virsh_cmd "$@" >/dev/null 2>"$_err"; then
  _why=$(snap_error_reason "$_err")
  rm -f "$_err" "$_xml"
  fail "libvirt refused the change: ${_why:-no reason given}"
fi
rm -f "$_err" "$_xml"
printf 'DONE Renamed the snapshot %s of %s to %s.\n' "$snapshot" "$vm_name" "$new_name"
