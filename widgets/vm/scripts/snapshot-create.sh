#!/bin/sh
# Virtual Machines (Linux): take a snapshot of one libvirt VM. Internal snapshots are used when every disk is qcow2 and
# libvirt accepts one for this domain. A UEFI (pflash) domain, a VM that already has an external snapshot, or a raw
# disk always gets an external snapshot with an overlay next to the disk; internal and external snapshots are never
# mixed. The memory flag is honoured only for a running or paused VM. A running VM that needs an external snapshot is
# refused when memory is off, because libvirt stores that as `disk-snapshot` and cannot revert it.
# `keep_last` deletes the oldest snapshots Bosun created for this VM (marked with a `bosun: ` description), never one
# Bosun did not create, and keeps a parent's children. Prints `DONE ...` or `ERROR: ...` and exits non-zero.
# The fragments (common.sh, libvirt_manage.sh, snapshot.sh) are included above this comment by the package.
fail() { printf 'ERROR: %s\n' "$*"; exit 1; }
id=${BOSUN_PARAM_id:-}
backend=${BOSUN_PARAM_backend:-}
name=${BOSUN_PARAM_name:-}
description=${BOSUN_PARAM_description:-}
memory=${BOSUN_PARAM_memory:-}
keep=${BOSUN_PARAM_keep_last:-}
access=${BOSUN_PARAM_access:-}
[ "$access" = sudo ] || access=''

case "$id" in [0-9a-fA-F]*-[0-9a-fA-F]*-[0-9a-fA-F]*-[0-9a-fA-F]*-[0-9a-fA-F]*) ;; *) fail 'invalid VM id' ;; esac
[ "$backend" = libvirt ] || fail 'this VM is not managed by libvirt'
case "$memory" in ''|true|false) ;; *) fail 'memory must be true or false' ;; esac
case "$keep" in ''|[1-9]|[1-4][0-9]|50) ;; *) fail 'keep_last must be 1-50, or empty to keep every snapshot' ;; esac
description=$(printf '%s' "$description" | tr -d '\000-\037' | cut -c1-300)
[ -n "$name" ] || name="bosun-$(date -u +%Y%m%d-%H%M%S 2>/dev/null || date +%Y%m%d-%H%M%S)"
case "$name" in [A-Za-z0-9]*) ;; *) fail 'the snapshot name must start with a letter or digit' ;; esac
case "$name" in *[!A-Za-z0-9._[:space:]-]*) fail 'the snapshot name may use letters, digits, dots, dashes, underscores and spaces' ;; esac
[ "${#name}" -le 100 ] || fail 'the snapshot name is too long'

lv_ready || exit 1
state=$(lv_state "$id")
[ -n "$state" ] || fail 'this VM was not found; refresh the list'
running=false
case "$(norm_state "$state")" in running|paused) running=true ;; esac
if [ -z "$memory" ]; then
  if [ "$running" = true ]; then memory=true; else memory=false; fi
fi
note=''
if [ "$memory" = true ] && [ "$running" != true ]; then
  memory=false
  note=' The VM is not running, so the snapshot has no memory state.'
fi
marker=$(snap_marker_description "$description")
mode=''
reason=''
internal_ok=false
snap_internal_ok "$id" && internal_ok=true
if [ "$internal_ok" != true ] && snap_has_internal "$id"; then
  fail 'This VM already has internal snapshots; libvirt cannot mix internal and external snapshots. Delete the internal snapshots first.'
fi
if [ "$running" = true ] && [ "$memory" != true ] && [ "$internal_ok" != true ]; then
  fail 'This VM needs external snapshots; a disk-only snapshot of a running VM cannot be reverted. Include memory, or shut the VM down first.'
fi
if [ "$internal_ok" = true ]; then
  if snap_create_internal "$id" "$name" "$marker" "$memory"; then
    mode=internal
  else
    case "$SNAP_ERROR" in
      *pflash*|*PFLASH*|*unsupported*|*Unsupported*|*'not supported'*|*'Not supported'*)
        reason=' The UEFI firmware does not allow an internal snapshot here, so an external snapshot was used.' ;;
      *)
        fail "libvirt refused the snapshot: ${SNAP_ERROR:-no reason given}" ;;
    esac
  fi
else
  if snap_is_uefi "$id"; then
    reason=' The VM uses UEFI/pflash firmware, so an external snapshot was used.'
  elif snap_has_external "$id"; then
    reason=' The VM already has an external snapshot, so an external snapshot was used.'
  elif [ -n "$(snap_disks "$id")" ]; then
    reason=' The disk is not qcow2, so an external snapshot was used.'
  else
    reason=' The VM has no qcow2 disk that can hold an internal snapshot, so an external snapshot was used.'
  fi
fi
if [ -z "$mode" ]; then
  snap_create_external "$id" "$name" "$marker" "$memory" || fail "libvirt refused the external snapshot: ${SNAP_ERROR:-no reason given}"
  mode=external
  # Unraid's VM Manager and its `users` group have to read the new overlays (see snap_fix_overlay_owner).
  snap_fix_overlay_owner "$(snap_snapshot_disk_files "$id" "$name")
$(snap_memory_file "$id" "$name")"
  # Name the whole disk chain in the saved definition, or the VM cannot be started again (see snap_pin_chain).
  if ! _pin=$(snap_pin_chain "$id"); then
    note="$note The snapshot was taken, but the disk chain could not be saved in the VM definition (${_pin:-no reason given}); the VM may not start again until it is."
  fi
fi

prune_note=$(snap_prune "$id" "$keep")
mem_text='disk only'
[ "$memory" = true ] && mem_text='with memory'
printf 'DONE Snapshot %s created (%s, %s).%s%s%s\n' "$name" "$mode" "$mem_text" "$reason" "$note" "$prune_note"
