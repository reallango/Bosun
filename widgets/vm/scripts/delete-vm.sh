#!/bin/sh
# Virtual Machines (Linux): delete one libvirt domain. The typed name must equal the domain's own name. A running or
# paused domain is refused unless "force off first" is ticked (then it is destroyed first). The definition, its NVRAM
# and any TPM state are removed; disks are removed only when asked, only when they are regular files inside the VM's own
# folder (<default pool>/<name>), and every other disk is kept and named in the result.
# The fragments (common.sh, libvirt_manage.sh) are included above this comment by the package.
fail() { printf 'ERROR: %s\n' "$*"; exit 1; }
id=${BOSUN_PARAM_id:-}
typed_name=${BOSUN_PARAM_typed_name:-}
force=${BOSUN_PARAM_force:-false}
delete_disks=${BOSUN_PARAM_delete_disks:-false}
access=${BOSUN_PARAM_access:-}
[ "$access" = sudo ] || access=''
case "$id" in [0-9a-fA-F]*-[0-9a-fA-F]*-[0-9a-fA-F]*-[0-9a-fA-F]*-[0-9a-fA-F]*) ;; *) fail 'invalid VM id' ;; esac
lv_ready || exit 1
actual=$(lv_name "$id")
[ -n "$actual" ] || fail 'this VM was not found; it may already be deleted'
case "$actual" in [A-Za-z0-9]|[A-Za-z0-9][A-Za-z0-9._-]*) ;; *) fail 'the VM name has characters this tool does not manage; delete it with virsh' ;; esac
[ ${#actual} -le 63 ] || fail 'the VM name is longer than this tool manages; delete it with virsh'
[ "$typed_name" = "$actual" ] || fail "the typed name does not match this VM; type $actual exactly"
state=$(lv_state "$id")
case "$(norm_state "$state")" in
  running|paused|saved)
    if [ "$force" != true ]; then
      fail "the VM is $state; tick \"Force off first\" to delete it anyway"
    fi
    $virsh_cmd destroy "$id" >/dev/null 2>&1 || true
    ;;
esac
folder=$(lv_vm_dir "$actual")
# The current disks, plus overlays and backing files that sit in this VM's own folder (a snapshot leaves some there).
disks=$( { lv_vm_disks "$id"; lv_vm_disk_chain "$id" | grep -F -- "$folder/"; } | sort -u )
# Every source of every disk (cdrom included) and of the snapshots' saved definitions: a revert may have left a cdrom on
# an overlay outside the VM folder. Listed before undefine removes the metadata.
sources=''
if [ "$delete_disks" = true ]; then
  sources=$(mktemp 2>/dev/null) || sources=/tmp/bosun-vm-sources.$$
  { lv_vm_all_sources "$id"; lv_snapshot_all_sources "$id"; } 2>/dev/null | sort -u > "$sources"
fi
out=$(lv_undefine "$id") || fail "libvirt refused to remove the definition: $out"
removed=0
kept=''
if [ "$delete_disks" = true ]; then
  old_ifs=$IFS
  IFS='
'
  for p in $disks; do
    IFS=$old_ifs
    [ -n "$p" ] || continue
    case "$p" in
      "$folder"/*) ;;
      *) kept="$kept $p (outside the VM folder)"; continue ;;
    esac
    if ! $S test -f "$p" 2>/dev/null; then kept="$kept $p (not a regular file)"; continue; fi
    if ! $S test -r "$p" 2>/dev/null; then kept="$kept $p (not readable)"; continue; fi
    if $S rm -f "$p" 2>/dev/null; then removed=$((removed + 1)); else kept="$kept $p (could not be removed)"; fi
  done
  IFS=$old_ifs
  # A cdrom/floppy/read-only drive a revert rebased onto an overlay outside the VM folder: remove only a qcow2 file whose
  # backing file is another source of this VM (its ISO), never the base image itself.
  if [ -s "$sources" ]; then
    while IFS= read -r p; do
      [ -n "$p" ] || continue
      case "$p" in "$folder"/*) continue ;; /*) ;; *) continue ;; esac
      # A writable disk outside the folder was already reported by the loop above.
      printf '%s\n' "$disks" | grep -Fxq -- "$p" && continue
      $S test -f "$p" 2>/dev/null || continue
      if ! have qemu-img; then kept="$kept $p (qemu-img is not installed, so it was not removed)"; continue; fi
      _info=$($S qemu-img info -U "$p" 2>/dev/null)
      printf '%s\n' "$_info" | grep -q '^file format: qcow2' || { kept="$kept $p (not a qcow2 overlay)"; continue; }
      _back=$(printf '%s\n' "$_info" | sed -n 's/^backing file: //p' | sed 's/ (actual path: .*//' | sed -n '1p')
      _real=$(printf '%s\n' "$_info" | sed -n 's/^backing file: .*(actual path: \(.*\))$/\1/p' | sed -n '1p')
      _other=''
      for _c in "$_back" "$_real"; do
        [ -n "$_c" ] || continue
        [ "$_c" = "$p" ] && continue
        if grep -Fxq -- "$_c" "$sources"; then _other=$_c; break; fi
      done
      [ -n "$_other" ] || { kept="$kept $p (not an overlay of another disk of this VM)"; continue; }
      if $S rm -f "$p" 2>/dev/null; then removed=$((removed + 1)); else kept="$kept $p (could not be removed)"; fi
    done < "$sources"
  fi
  [ -z "$sources" ] || rm -f "$sources"
  # Snapshot memory files and overlays (named <disk>.<snapshot>.*) live in the VM's own folder and go with its disks.
  for p in "$folder"/*.mem "$folder/$actual".*; do [ -f "$p" ] && $S rm -f "$p" 2>/dev/null; done
  $S rmdir "$folder" >/dev/null 2>&1 || true
  lv_remove_pool_path "$folder"
fi
if [ "$delete_disks" != true ]; then
  printf 'DONE Deleted %s. Its disks were kept.\n' "$actual"
elif [ -n "$kept" ]; then
  printf 'DONE Deleted %s and removed %s disk(s). These disks were kept:%s\n' "$actual" "$removed" "$kept"
else
  printf 'DONE Deleted %s and removed %s disk(s).\n' "$actual" "$removed"
fi
