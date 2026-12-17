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
# What the media drives and the writable disks point at now: libvirt may rebase a cdrom onto a new overlay and name the
# overlay it makes for a disk with a bare timestamp (see snap_media_restore and snap_rename_revert_overlays).
_media=$(mktemp 2>/dev/null) || _media=/tmp/bosun-snaprevert-media.$$
_disks_before=$(mktemp 2>/dev/null) || _disks_before=/tmp/bosun-snaprevert-disks.$$
_blocks=$(mktemp -d 2>/dev/null) || _blocks=/tmp/bosun-snaprevert-blocks.$$
snap_media_sources "$id" > "$_media" 2>/dev/null || : > "$_media"
snap_media_blocks "$id" "$_blocks" 2>/dev/null || true
snap_disks "$id" | awk -F'|' '$2 != "" { print $2 }' > "$_disks_before" 2>/dev/null || : > "$_disks_before"
_err=$(mktemp 2>/dev/null) || _err=/tmp/bosun-snaprevert.$$
if ! snap_run_t $virsh_cmd "$@" >/dev/null 2>"$_err"; then
  _why=$(snap_error_reason "$_err")
  if grep -qi 'nvram' "$_err" 2>/dev/null; then
    set -- "$@" --reset-nvram
    if ! snap_run_t $virsh_cmd "$@" >/dev/null 2>"$_err"; then
      _why=$(snap_error_reason "$_err")
      rm -rf "$_err" "$_media" "$_disks_before" "$_blocks"
      fail "libvirt could not revert the VM: ${_why:-no reason given}"
    fi
  else
    rm -rf "$_err" "$_media" "$_disks_before" "$_blocks"
    fail "libvirt could not revert the VM: ${_why:-no reason given}"
  fi
fi
rm -f "$_err"

# A cdrom, floppy or read-only drive goes back to its own file, and the overlay the revert made for it is removed.
_mnote=''
if ! _merr=$(snap_media_restore "$id" "$_media" "$snapshot" "$_blocks"); then
  _mnote=" The media drives could not be put back on their own files (${_merr:-no reason given})."
elif [ -n "$_merr" ]; then
  _mnote=" ${_merr}."
fi
rm -rf "$_media" "$_blocks"

# Power the VM off first when that was asked: only a shut-off VM's overlay can be renamed safely.
if [ "$start_after" = off ]; then
  case "$(norm_state "$(lv_state "$id")")" in
    running|paused)
      if ! snap_run_t $virsh_cmd destroy "$id" >/dev/null 2>&1; then
        rm -f "$_disks_before"
        fail 'the VM was reverted but libvirt could not power it off'
      fi
      ;;
  esac
fi

# libvirt names the overlay it makes `<disk>.<timestamp>`; give it Bosun's name back. A shut-off VM is renamed; a
# running one gets a hard link under the new name and the definition is pointed at it, so both stay valid until it
# restarts (libvirt cannot change the source of a writable disk live). A managed-save VM is left alone.
_state=$(norm_state "$(lv_state "$id")")
_live=''
case "$_state" in
  running|paused) _live=live ;;
esac
if [ "$_state" != saved ]; then
  if ! _rerr=$(snap_rename_revert_overlays "$id" "$snapshot" "$_disks_before" "$_live"); then
    _mnote="${_mnote} The overlay the revert made could not be renamed (${_rerr:-no reason given})."
  fi
fi
rm -f "$_disks_before"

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
  suffix=' The VM was powered off.'
elif [ "$start_after" = running ]; then
  suffix=' The VM is running.'
elif [ "$start_after" = paused ]; then
  suffix=' The VM is paused.'
else
  suffix=' The VM is in the state it had when the snapshot was taken.'
fi
printf 'DONE Reverted %s to %s.%s%s%s\n' "$vm_name" "$snapshot" "$suffix" "$_mnote" "$_pinnote"
