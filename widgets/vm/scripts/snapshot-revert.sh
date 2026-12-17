#!/bin/sh
# Virtual Machines (Linux): revert one libvirt VM to a snapshot. External snapshots need libvirt 9.9 or later; the host
# is checked before anything changes. A libvirt `disk-snapshot` state (a disk-only snapshot of a running VM) cannot be
# reverted and is refused with that reason. `start_after` is running, paused, off or as-taken (the default). The VM's
# current state is discarded, which is what the confirmation says. Prints `DONE ...` or `ERROR: ...` and exits non-zero.
# The fragments (common.sh, libvirt_manage.sh, snapshot.sh) are included above this comment by the package.
fail() { printf 'ERROR: %s\n' "$*"; exit 1; }
id=${BOSUN_PARAM_id:-}
backend=${BOSUN_PARAM_backend:-}
snapshot=${BOSUN_PARAM_snapshot:-}
start_after=${BOSUN_PARAM_start_after:-as-taken}
access=${BOSUN_PARAM_access:-}
[ "$access" = sudo ] || access=''

case "$id" in [0-9a-fA-F]*-[0-9a-fA-F]*-[0-9a-fA-F]*-[0-9a-fA-F]*-[0-9a-fA-F]*) ;; *) fail 'invalid VM id' ;; esac
[ "$backend" = libvirt ] || fail 'this VM is not managed by libvirt'
[ -n "$snapshot" ] || fail 'choose a snapshot'
case "$snapshot" in [A-Za-z0-9]*) ;; *) fail 'invalid snapshot name' ;; esac
case "$snapshot" in *[!A-Za-z0-9._[:space:]-]*) fail 'invalid snapshot name' ;; esac
case "$start_after" in running|paused|off|as-taken) ;; *) fail 'start_after must be running, paused, off or as-taken' ;; esac

lv_ready || exit 1
vm_name=$(lv_name "$id")
[ -n "$vm_name" ] || fail 'this VM was not found; refresh the list'
_tree=$(mktemp 2>/dev/null) || _tree=/tmp/bosun-snaprevert.$$
snap_tree "$id" > "$_tree"
if ! awk -F'|' -v n="$snapshot" '$1 == n { found = 1 } END { exit !found }' "$_tree"; then
  rm -f "$_tree"
  fail "the snapshot $snapshot was not found; refresh the list"
fi
rm -f "$_tree"
if ! snap_revertible "$id" "$snapshot"; then
  fail 'This is a disk-only snapshot of a running VM; libvirt cannot revert it. Take a snapshot with memory, or shut the VM down first.'
fi
if [ "$(snap_location "$id" "$snapshot")" = external ]; then
  _verr=$(snap_require_external 9.9 revert) || fail "${_verr#ERROR: }"
fi

# The snapshot's saved XML can name a cloud-init CD-ROM image that is gone, or a disk chain missing its base image.
if [ "$(snap_location "$id" "$snapshot")" = external ]; then
  _merr=$(snap_prepare_revert "$id" "$snapshot") || fail "could not prepare the snapshot for the revert: ${_merr:-no reason given}"
fi

set -- snapshot-revert "$id" "$snapshot" --force
case "$start_after" in
  running) set -- "$@" --running ;;
  paused) set -- "$@" --paused ;;
esac
_err=$(mktemp 2>/dev/null) || _err=/tmp/bosun-snaprevert.$$
if ! snap_run_t $virsh_cmd "$@" >/dev/null 2>"$_err"; then
  _why=$(snap_error_reason "$_err")
  if grep -qi 'nvram' "$_err" 2>/dev/null; then
    set -- "$@" --reset-nvram
    if ! snap_run_t $virsh_cmd "$@" >/dev/null 2>"$_err"; then
      _why=$(snap_error_reason "$_err")
      rm -f "$_err"
      fail "libvirt could not revert the VM: ${_why:-no reason given}"
    fi
  else
    rm -f "$_err"
    fail "libvirt could not revert the VM: ${_why:-no reason given}"
  fi
fi
rm -f "$_err"

# A revert creates a new overlay and, like a snapshot, saves only one level of the backing chain (see snap_pin_chain).
_pinnote=''
if [ "$(snap_location "$id" "$snapshot")" = external ]; then
  # The overlay libvirt made for the current state has to be readable by Unraid's VM Manager and its `users` group.
  snap_fix_overlay_owner "$(snap_domain_disk_files "$id")"
  if ! _pin=$(snap_pin_chain "$id"); then
    _pinnote=" The disk chain could not be saved in the VM definition (${_pin:-no reason given}); the VM may not start until it is."
  fi
fi

suffix=''

if [ "$start_after" = off ]; then
  _state=$(lv_state "$id")
  case "$(norm_state "$_state")" in
    running|paused)
      if ! snap_run_t $virsh_cmd destroy "$id" >/dev/null 2>&1; then
        fail 'the VM was reverted but libvirt could not power it off'
      fi
      suffix=' The VM was powered off.'
      ;;
  esac
elif [ "$start_after" = running ]; then
  suffix=' The VM is running.'
elif [ "$start_after" = paused ]; then
  suffix=' The VM is paused.'
else
  suffix=' The VM is in the state it had when the snapshot was taken.'
fi
printf 'DONE Reverted %s to %s.%s%s\n' "$vm_name" "$snapshot" "$suffix" "$_pinnote"
