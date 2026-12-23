#!/bin/sh
# Virtual Machines (Linux): revert one libvirt VM to a snapshot. External snapshots need libvirt 9.9 or later; the host
# is checked before anything changes. A libvirt `disk-snapshot` state (a disk-only snapshot of a running VM) cannot be
# reverted and is refused with that reason. `start_after` is running, paused, off or as-taken (the default). The VM's
# current state is discarded, which is what the confirmation says. Prints `DONE ...` or `ERROR: ...` and exits non-zero.
#
# libvirt 12.2 leaves files behind on an external revert: the disk gets `<disk>.<epoch>` and a `snapshot='no'` cdrom
# gets `<iso>.<epoch>` next to its ISO, and a revert to an older snapshot deletes the overlay of the state it left. The
# cleanup is deliberately conservative (see lib/vmfiles.sh): the referenced set is collected first, the invariant is
# checked, orphans are moved into `<folder>/.bosun-trash/<timestamp>/`, the invariant and `domblklist --inactive` are
# checked again, and only then are the files deleted. When anything does not add up, nothing is deleted.
#
# `media=eject` is an experimental trial, off by default: a cdrom is ejected before the revert and put back afterwards
# (a plain eject times out while the guest holds the tray lock, so --force is used). It needs confirm_eject=yes when a
# disc is attached; without it the script changes nothing and returns the warning.
# The fragments (common.sh, libvirt_manage.sh, snapshot.sh, vmfiles.sh) are included above this comment by the package.
fail() { printf 'ERROR: %s\n' "$*"; exit 1; }
id=${BOSUN_PARAM_id:-}
backend=${BOSUN_PARAM_backend:-}
snapshot=${BOSUN_PARAM_snapshot:-}
start_after=${BOSUN_PARAM_start_after:-as-taken}
media=${BOSUN_PARAM_media:-keep}
confirm_eject=${BOSUN_PARAM_confirm_eject:-no}
access=${BOSUN_PARAM_access:-}
[ "$access" = sudo ] || access=''

case "$id" in [0-9a-fA-F]*-[0-9a-fA-F]*-[0-9a-fA-F]*-[0-9a-fA-F]*-[0-9a-fA-F]*) ;; *) fail 'invalid VM id' ;; esac
[ "$backend" = libvirt ] || fail 'this VM is not managed by libvirt'
[ -n "$snapshot" ] || fail 'choose a snapshot'
case "$snapshot" in [A-Za-z0-9]*) ;; *) fail 'invalid snapshot name' ;; esac
case "$snapshot" in *[!A-Za-z0-9._[:space:]-]*) fail 'invalid snapshot name' ;; esac
case "$start_after" in running|paused|off|as-taken) ;; *) fail 'start_after must be running, paused, off or as-taken' ;; esac
case "$media" in ''|keep) media=keep ;; eject) ;; *) fail 'media must be keep or eject' ;; esac
if [ "$media" = eject ]; then
  case "$confirm_eject" in ''|no) confirm_eject=no ;; yes) ;; *) fail 'confirm_eject must be yes or no' ;; esac
fi

lv_ready || exit 1
vm_name=$(lv_name "$id")
[ -n "$vm_name" ] || fail 'this VM was not found; refresh the list'
folder=$(lv_vm_dir "$vm_name")
# The eject gate runs before anything changes: the guest loses the disc while it is out, so a bare media=eject is
# refused with the warning until the caller confirms it. With nothing attached there is nothing to eject.
_eject_note=''
if [ "$media" = eject ]; then
  if ! vmf_has_media "$id"; then
    _eject_note='No CD-ROM was attached, so nothing was ejected.'
  elif [ "$confirm_eject" != yes ]; then
    fail "$(vmf_eject_warning revert)"
  fi
fi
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
_external=false
if [ "$(snap_location "$id" "$snapshot")" = external ]; then
  _external=true
  _verr=$(snap_require_external 9.9 revert) || fail "${_verr#ERROR: }"
fi

# The live definition immediately before the revert. libvirt may rewrite the snapshot it leaves (the current one) to
# name this overlay pair only after the revert returns, so the post-revert collection can miss it; keep these files for
# this run and let a later collection prove them unreferenced.
_pre_live=''
_pre_live_xml=$(mktemp 2>/dev/null) || _pre_live_xml=''
_pre_live=$(mktemp 2>/dev/null) || _pre_live=''
if [ -n "$_pre_live" ] && [ -n "$_pre_live_xml" ]; then
  if run $virsh_cmd dumpxml "$id" 2>/dev/null | sed 's/></>\
</g' > "$_pre_live_xml" && [ -s "$_pre_live_xml" ]; then
    vmf_xml_files "$_pre_live_xml" > "$_pre_live"
  fi
fi
rm -f "$_pre_live_xml"

# The current snapshot is the one the revert leaves. libvirt may discard the live overlay pair while that snapshot's
# XML still names it, so keep a preservation hard link (never a rename; the snapshot keeps its path) and put the pair
# back before the cleanup when the post-revert metadata still names it.
_pre_snap=''
_pre_stash=''
_pre_dirs=''
_pre_snap_cur=$(snap_current_name "$id" 2>/dev/null)
if [ -n "$_pre_snap_cur" ] && [ -n "$_pre_live" ]; then
  _pre_snap=$(mktemp 2>/dev/null) || _pre_snap=''
  _pre_snap_xml=$(mktemp 2>/dev/null) || _pre_snap_xml=''
  if [ -n "$_pre_snap" ] && [ -n "$_pre_snap_xml" ]; then
    if run $virsh_cmd snapshot-dumpxml "$id" "$_pre_snap_cur" 2>/dev/null | sed 's/></>\
</g' > "$_pre_snap_xml" && [ -s "$_pre_snap_xml" ]; then
      vmf_xml_files "$_pre_snap_xml" > "$_pre_snap"
    fi
  fi
  rm -f "$_pre_snap_xml"
fi
_pre_stash=$(mktemp 2>/dev/null) || _pre_stash=''
# The folders made below, one path per line: a path may hold spaces or glob characters, so it is never re-split.
_pre_dirs=$(mktemp 2>/dev/null) || _pre_dirs=''
if [ -n "$_pre_dirs" ] && [ -n "$_pre_stash" ] && [ -s "$_pre_live" ] && [ -s "$_pre_snap" ]; then
  cut -d'|' -f1 "$_pre_snap" | sed '/^$/d' | sort -u > "$_pre_stash.snap"
  cut -d'|' -f1 "$_pre_live" | sed '/^$/d' | sort -u > "$_pre_stash.paths"
  while IFS= read -r _pl; do
    [ -n "$_pl" ] || continue
    grep -Fxq -- "$_pl" "$_pre_stash.snap" 2>/dev/null || continue
    _info=$(vmf_qemu_info "$_pl" 2>/dev/null) || continue
    [ "${_info%%|*}" = qcow2 ] || continue
    [ -n "${_info#*|}" ] || continue
    _pd=$(dirname "$_pl")/.bosun-prelive-$$
    $S mkdir -p "$_pd" 2>/dev/null || continue
    _ps="$_pd/$(basename "$_pl")"
    if $S ln -- "$_pl" "$_ps" 2>/dev/null; then
      printf '%s|%s\n' "$_pl" "$_ps" >> "$_pre_stash"
      printf '%s\n' "$_pd" >> "$_pre_dirs"
    fi
  done < "$_pre_stash.paths"
  rm -f "$_pre_stash.snap" "$_pre_stash.paths"
fi
# Only a folder named .bosun-prelive-<pid> is this run's own; anything else in the list is left alone.
_pre_cleanup() {
  if [ -n "$_pre_dirs" ]; then
    while IFS= read -r _pd; do
      [ -n "$_pd" ] || continue
      case "${_pd##*/}" in .bosun-prelive-*) ;; *) continue ;; esac
      $S rm -rf "$_pd" 2>/dev/null
    done < "$_pre_dirs"
    rm -f "$_pre_dirs" 2>/dev/null
  fi
}
_revert_cleanup() { _pre_cleanup; if [ "$media" = eject ]; then vmf_media_insert "$id" "$folder" >/dev/null 2>&1; fi; }
trap '_revert_cleanup' EXIT INT TERM

# The trial eject must never run unless it was asked for; on any exit the recorded media is put back.
_media_note=$_eject_note
if [ "$media" = eject ] && [ -z "$_eject_note" ]; then
  trap '_pre_cleanup; vmf_media_insert "$id" "$folder" >/dev/null 2>&1' EXIT INT TERM
  VMF_MEDIA_NOTE=''
  vmf_media_eject "$id" "$folder" >/dev/null
  _media_note=$VMF_MEDIA_NOTE
fi

# The snapshot's saved XML can name a cloud-init CD-ROM image that is gone, or a disk chain missing its base image.
if [ "$_external" = true ]; then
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

# libvirt rewrites the snapshot's own XML on the revert. A media entry whose overlay is gone is repaired here, before
# the invariant looks at the files, so the next revert is not blocked by a half-written <disk> element.
_repair_note=''
if [ "$_external" = true ]; then
  if _rerr=$(vmf_snapshot_repair "$id" "$snapshot"); then
    _repair_note=$_rerr
  else
    _repair_note="The snapshot XML could not be repaired (${_rerr:-no reason given}); it was left as it is."
  fi
fi

_media_note=$(vmf_sentences "$_media_note")
if [ "$media" = eject ]; then
  VMF_MEDIA_NOTE=''
  vmf_media_insert "$id" "$folder" >/dev/null
  _media_note=$(vmf_sentences "$_media_note $VMF_MEDIA_NOTE")
fi

# `start_after=off` powers the VM off before the cleanup: libvirt then drops the cdrom overlay from the definition, so
# that overlay is a stray file and is removed with the others instead of being left behind for the next run.
_state_note=''
if [ "$start_after" = off ]; then
  case "$(norm_state "$(lv_state "$id")")" in
    running|paused)
      if ! snap_run_t $virsh_cmd destroy "$id" >/dev/null 2>&1; then
        fail 'the VM was reverted but libvirt could not power it off'
      fi
      _state_note='The VM was powered off.'
      ;;
    *) _state_note='The VM is off.' ;;
  esac
fi

# Plan first: the referenced set, then the invariant. A file the VM needs that is already gone means nothing may be
# deleted, because no one can tell which overlay is still wanted.
_refs=$(mktemp 2>/dev/null) || fail 'cannot create a temporary file'
_errs=$(mktemp 2>/dev/null) || { rm -f "$_refs"; fail 'cannot create a temporary file'; }
if ! vmf_referenced "$id" "$_refs" "$_errs"; then
  rm -f "$_refs" "$_errs"
  fail "Reverted $vm_name to $snapshot, but its files could not be listed, so no overlay file was removed."
fi
# Put back a pair libvirt discarded when the post-revert metadata still names it. The reference set was collected
# first, so this uses the snapshot XML after the revert; a file nothing names is left to the cleanup.
if [ -n "$_pre_stash" ] && [ -s "$_pre_stash" ]; then
  while IFS='|' read -r _pl _ps; do
    [ -n "$_pl" ] || continue
    if $S test -e "$_pl" 2>/dev/null; then
      $S rm -f "$_ps" 2>/dev/null
      continue
    fi
    if cut -d'|' -f1 "$_refs" 2>/dev/null | grep -Fxq -- "$_pl"; then
      $S ln -- "$_ps" "$_pl" 2>/dev/null || true
    fi
    $S rm -f "$_ps" 2>/dev/null
  done < "$_pre_stash"
fi
if ! _inv=$(vmf_invariant "$_refs" "$_errs"); then
  rm -f "$_refs" "$_errs"
  fail "Reverted $vm_name to $snapshot, but $_inv, so no overlay file was removed. The VM may not start; check its disks before starting it."
fi
rm -f "$_errs"
# Keep the files the live definition had just before the revert. They are not required to exist (libvirt may have
# discarded the live state), but they are never moved by this run.
if [ -n "$_pre_live" ] && [ -s "$_pre_live" ]; then
  cut -d'|' -f1 "$_pre_live" | while IFS= read -r _pl; do
    [ -n "$_pl" ] || continue
    printf '%s|prelive\n' "$_pl" >> "$_refs"
  done
fi
# A file a snapshot's <disks> list still names is `soft`: the invariant lets it be missing (libvirt may have discarded
# it), but the cleanup must never move it, and a soft file that existed before the move must still exist afterwards.
_soft=$(mktemp 2>/dev/null) || _soft=''
_soft_exist=''
if [ -n "$_soft" ]; then
  awk -F'|' '$2 == "soft" { print $1 }' "$_refs" > "$_soft"
  _soft_exist=$(mktemp 2>/dev/null) || _soft_exist=''
  if [ -n "$_soft_exist" ]; then
    while IFS= read -r _sp; do
      [ -n "$_sp" ] || continue
      $S test -e "$_sp" 2>/dev/null && printf '%s\n' "$_sp"
    done < "$_soft" > "$_soft_exist"
  fi
fi

# Every file a snapshot XML names (all classes): the cleanup keeps an existing overlay a snapshot still names and says
# how many it kept. This is the post-revert state, so a file libvirt discarded is already gone and is not counted.
_snaprefs=''
_snaprefs_paths=''
_snapnames=$(mktemp 2>/dev/null) || _snapnames=''
_snapxml=$(mktemp 2>/dev/null) || _snapxml=''
if [ -n "$_snapnames" ] && [ -n "$_snapxml" ]; then
  vmf_snapshot_names "$id" > "$_snapnames"
  _snaprefs=$(mktemp 2>/dev/null) || _snaprefs=''
  if [ -n "$_snaprefs" ]; then
    while IFS= read -r _sn; do
      [ -n "$_sn" ] || continue
      run $virsh_cmd snapshot-dumpxml "$id" "$_sn" 2>/dev/null | sed 's/></>\
</g' > "$_snapxml"
      vmf_xml_files "$_snapxml" >> "$_snaprefs"
    done < "$_snapnames"
    _snaprefs_paths=$(mktemp 2>/dev/null) || _snaprefs_paths=''
    [ -z "$_snaprefs_paths" ] || cut -d'|' -f1 "$_snaprefs" | sed '/^$/d' | sort -u > "$_snaprefs_paths"
  fi
fi
rm -f "$_snapnames" "$_snapxml"

_others=$(mktemp 2>/dev/null) || { rm -f "$_refs" "$_soft" "$_soft_exist" "$_snaprefs" "$_snaprefs_paths"; fail 'cannot create a temporary file'; }
_plan=$(mktemp 2>/dev/null) || { rm -f "$_refs" "$_others" "$_soft" "$_soft_exist" "$_snaprefs" "$_snaprefs_paths"; fail 'cannot create a temporary file'; }
_orphan_note=''
_named_note=''
if ! have qemu-img; then
  _orphan_note='qemu-img is not installed, so no overlay file was removed.'
elif ! vmf_other_refs "$id" "$_others"; then
  _orphan_note='The other virtual machines could not be listed, so no overlay file was removed.'
else
  vmf_plan "$id" "$folder" "$_refs" "$_others" "$_plan"
  if [ -n "$_snaprefs_paths" ] && [ -s "$_snaprefs_paths" ]; then
    _orphans=$(mktemp 2>/dev/null) || _orphans=''
    if [ -n "$_orphans" ]; then
      awk -F'|' '$1 == "orphan" { print $2 }' "$_plan" > "$_orphans"
      _named=0
      while IFS= read -r _sp; do
        [ -n "$_sp" ] || continue
        $S test -e "$_sp" 2>/dev/null || continue
        grep -Fxq -- "$_sp" "$_orphans" 2>/dev/null && continue
        _info=$(vmf_qemu_info "$_sp" 2>/dev/null) || continue
        [ "${_info%%|*}" = qcow2 ] || continue
        [ -n "${_info#*|}" ] || continue
        _named=$((_named + 1))
      done < "$_snaprefs_paths"
      if [ "$_named" -eq 1 ]; then
        _named_note='Kept 1 overlay file that a snapshot still names.'
      elif [ "$_named" -gt 1 ]; then
        _named_note="Kept $_named overlay files that a snapshot still names."
      fi
      rm -f "$_orphans"
    fi
  fi
  _count=$(awk -F'|' '$1 == "orphan"' "$_plan" | wc -l | tr -d ' ')
  if [ "$_count" -eq 0 ]; then
    _orphan_note='No stray overlay files were left behind.'
  else
    _trash=$(vmf_trash_begin "$folder") || _trash=''
    if [ -z "$_trash" ]; then
      _orphan_note="The $_count stray overlay files could not be moved aside, so none was removed."
    elif ! _terr=$(vmf_trash_move "$_trash" "$_plan"); then
      _orphan_note="The stray overlay files could not be moved aside ($_terr), so none was removed."
    else
      _refs2=$(mktemp 2>/dev/null) || _refs2=''
      _errs2=$(mktemp 2>/dev/null) || _errs2=''
      _inv2=''
      _blk=''
      _ok=true
      if [ -z "$_refs2" ] || [ -z "$_errs2" ]; then
        _ok=false
        _inv2='a temporary file could not be made'
      else
        vmf_referenced "$id" "$_refs2" "$_errs2" || { _ok=false; _inv2='the files could not be listed again'; }
        [ "$_ok" = true ] && { _inv2=$(vmf_invariant "$_refs2" "$_errs2") || _ok=false; }
      fi
      if [ "$_ok" = true ]; then
        _blk=$(vmf_check_inactive "$id") || _ok=false
      fi
      if [ "$_ok" = true ] && [ -n "$_soft_exist" ] && [ -s "$_soft_exist" ]; then
        while IFS= read -r _sp; do
          [ -n "$_sp" ] || continue
          if ! $S test -e "$_sp" 2>/dev/null; then
            _ok=false
            _inv2="$_sp is named by a snapshot but is missing after the move"
            break
          fi
        done < "$_soft_exist"
      fi
      if [ "$_ok" != true ]; then
        _rest=$(vmf_trash_restore "$_trash")
        _orphan_note="The $_count stray overlay files were put back because the check after moving them failed (${_inv2:-the inactive definition names a missing file}${_blk:+; $_blk})."
        [ -z "$_rest" ] || _orphan_note="$_orphan_note These files could not be put back:$_rest."
      else
        vmf_trash_remove "$_trash"
        _list=$(awk -F'|' '$1 == "orphan" { print $2 }' "$_plan" | head -n 5 | tr '\n' ' ')
        if [ "$_count" -eq 1 ]; then
          _orphan_note="Removed 1 stray overlay file: $(vmf_sentences "$_list")."
        else
          _orphan_note="Removed $_count stray overlay files: $(vmf_sentences "$_list")."
        fi
      fi
      [ -z "$_refs2" ] || rm -f "$_refs2"
      [ -z "$_errs2" ] || rm -f "$_errs2"
    fi
  fi
fi
rm -f "$_refs" "$_others" "$_plan" "$_soft" "$_soft_exist" "$_snaprefs" "$_snaprefs_paths" "$_pre_live" "$_pre_snap" "$_pre_stash"

# A revert creates a new overlay and, like a snapshot, saves only one level of the backing chain (see snap_pin_chain).
_pin_note=''
if [ "$_external" = true ]; then
  if ! _pin=$(snap_pin_chain "$id"); then
    _pin_note="The disk chain could not be saved in the VM definition (${_pin:-no reason given}); the VM may not start until it is."
  fi
fi

case "$start_after" in
  running) _state_note='The VM is running.' ;;
  paused) _state_note='The VM is paused.' ;;
  as-taken) _state_note=${_state_note:-'The VM is in the state it had when the snapshot was taken.'} ;;
esac

# libvirt cannot switch a running domain's cdrom back to its own file: the guest keeps the overlay until power-off.
_cdrom_note=''
case "$(norm_state "$(lv_state "$id")")" in
  running|paused)
    vmf_live_media_overlay "$id" && _cdrom_note='The CD-ROM stays on an overlay until the VM is powered off.'
    ;;
esac

printf 'DONE Reverted %s to %s. %s\n' "$vm_name" "$snapshot" \
  "$(vmf_sentences "$_state_note $_orphan_note $_named_note $_prelive_note $_repair_note $_media_note $_cdrom_note $_pin_note")"
