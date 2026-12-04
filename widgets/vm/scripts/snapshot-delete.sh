#!/bin/sh
# Virtual Machines (Linux): delete one libvirt snapshot. External snapshots need libvirt 9.0 or later (deletion merges
# the overlay back into its parent); the host is checked first. External deletion is refused for the current snapshot,
# for a parent with more than one child, and for any overlay still used by the active disk or a remaining snapshot;
# before and after the delete the remaining chains are checked with qemu-img. With `children` every descendant is
# removed too, deepest first, so no disk is left in a half-merged chain. Prints `DONE ...` or `ERROR: ...` and exits
# non-zero.
# The fragments (common.sh, libvirt_manage.sh, snapshot.sh) are included above this comment by the package.
fail() { printf 'ERROR: %s\n' "$*"; exit 1; }
id=${BOSUN_PARAM_id:-}
backend=${BOSUN_PARAM_backend:-}
snapshot=${BOSUN_PARAM_snapshot:-}
children=${BOSUN_PARAM_children:-false}
access=${BOSUN_PARAM_access:-}
[ "$access" = sudo ] || access=''

case "$id" in [0-9a-fA-F]*-[0-9a-fA-F]*-[0-9a-fA-F]*-[0-9a-fA-F]*-[0-9a-fA-F]*) ;; *) fail 'invalid VM id' ;; esac
[ "$backend" = libvirt ] || fail 'this VM is not managed by libvirt'
[ -n "$snapshot" ] || fail 'choose a snapshot'
case "$snapshot" in [A-Za-z0-9]*) ;; *) fail 'invalid snapshot name' ;; esac
case "$snapshot" in *[!A-Za-z0-9._[:space:]-]*) fail 'invalid snapshot name' ;; esac
case "$children" in true|false) ;; *) fail 'children must be true or false' ;; esac

lv_ready || exit 1
vm_name=$(lv_name "$id")
[ -n "$vm_name" ] || fail 'this VM was not found; refresh the list'
_tree=$(mktemp 2>/dev/null) || _tree=/tmp/bosun-snapdelete.$$
snap_tree "$id" > "$_tree"
if ! awk -F'|' -v n="$snapshot" '$1 == n { found = 1 } END { exit !found }' "$_tree"; then
  rm -f "$_tree"
  fail "the snapshot $snapshot was not found; refresh the list"
fi
if [ "$(snap_location "$id" "$snapshot")" = external ]; then
  _verr=$(snap_require_external 9.0 delete) || { rm -f "$_tree"; fail "${_verr#ERROR: }"; }
fi
_desc=$(snap_descendants "$_tree" "$snapshot")
if [ "$children" = true ]; then
  snap_delete_with_children "$id" "$snapshot" "$_tree" || { rm -f "$_tree"; exit 1; }
else
  if [ -n "$_desc" ] && ! snap_can_delete_one "$id" "$snapshot" "$_tree"; then
    rm -f "$_tree"
    fail 'libvirt cannot delete this snapshot alone because it has more than one child, or its chain mixes internal and external snapshots; choose to delete its children too'
  fi
  snap_delete_one "$id" "$snapshot" || { rm -f "$_tree"; exit 1; }
fi
rm -f "$_tree"
printf 'DONE Deleted the snapshot %s of %s.\n' "$snapshot" "$vm_name"
