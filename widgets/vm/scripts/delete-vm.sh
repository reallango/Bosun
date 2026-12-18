#!/bin/sh
# Virtual Machines (Linux): delete one libvirt domain. The typed name must equal the domain's own name. A running or
# paused domain is refused unless "force off first" is ticked (then it is destroyed first). The definition, its NVRAM
# and any TPM state are removed. With `delete_disks`, the files that belong to this VM are removed: the disks and
# overlays inside its own folder, its snapshot memory files, and a cdrom overlay next to its ISO. The referenced set is
# collected BEFORE the definition is removed (definitions, every snapshot, the backing chains and the memory files) and
# a file is never removed when another libvirt domain references it. A shared ISO, a base image outside the VM folder,
# and a disk another VM uses are kept and named in the result.
# The fragments (common.sh, libvirt_manage.sh, vmfiles.sh) are included above this comment by the package.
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

_refs=''
_others=''
_plan=''
if [ "$delete_disks" = true ]; then
  # Everything is listed before undefine removes the metadata, so a snapshot's memory file and every overlay are known.
  _refs=$(mktemp 2>/dev/null) || fail 'cannot create a temporary file'
  _errs=$(mktemp 2>/dev/null) || { rm -f "$_refs"; fail 'cannot create a temporary file'; }
  if ! vmf_referenced "$id" "$_refs" "$_errs"; then
    rm -f "$_refs" "$_errs"
    fail 'the files of this VM could not be listed, so nothing was deleted'
  fi
  rm -f "$_errs"
  _others=$(mktemp 2>/dev/null) || { rm -f "$_refs"; fail 'cannot create a temporary file'; }
  if ! vmf_other_refs "$id" "$_others"; then
    rm -f "$_refs" "$_others"
    fail 'the other virtual machines could not be listed, so nothing was deleted'
  fi
  _plan=$(mktemp 2>/dev/null) || { rm -f "$_refs" "$_others"; fail 'cannot create a temporary file'; }
  vmf_plan "$id" "$folder" "$_refs" "$_others" "$_plan"
  _media=$(mktemp 2>/dev/null) || { rm -f "$_refs" "$_others" "$_plan"; fail 'cannot create a temporary file'; }
  vmf_media_sources "$id" "$_media" all
  _stems=$(mktemp 2>/dev/null) || { rm -f "$_refs" "$_others" "$_plan" "$_media"; fail 'cannot create a temporary file'; }
  vmf_stems "$_refs" > "$_stems"
  _snaps=$(mktemp 2>/dev/null) || { rm -f "$_refs" "$_others" "$_plan" "$_media" "$_stems"; fail 'cannot create a temporary file'; }
  vmf_snapshot_names "$id" > "$_snaps"
  : > "$_others.inodes"
  while IFS='|' read -r _op _oc; do
    [ -n "$_op" ] || continue
    _oi=$(vmf_inode "$_op")
    [ -n "$_oi" ] && printf '%s\n' "$_oi" >> "$_others.inodes"
  done < "$_others"
fi

out=$(lv_undefine "$id") || {
  [ -z "$_refs" ] || rm -f "$_refs" "$_others" "$_others.inodes" "$_plan" "$_media" "$_stems" "$_snaps"
  fail "libvirt refused to remove the definition: $out"
}

if [ "$delete_disks" != true ]; then
  printf 'DONE Deleted %s. Its disks were kept.\n' "$actual"
  exit 0
fi

# The delete plan: a referenced file of this VM inside its own folder, an orphan overlay, or Bosun's own leftovers.
_del=$(mktemp 2>/dev/null) || { rm -f "$_refs" "$_others" "$_plan"; fail 'cannot create a temporary file'; }
_kept=$(mktemp 2>/dev/null) || { rm -f "$_refs" "$_others" "$_plan" "$_del"; fail 'cannot create a temporary file'; }
: > "$_del"
: > "$_kept"
while IFS='|' read -r _p _cls; do
  [ -n "$_p" ] || continue
  case "$_cls" in fw) continue ;; esac
  if ! $S test -e "$_p" 2>/dev/null; then
    continue
  fi
  if ! $S test -f "$_p" 2>/dev/null; then
    printf '%s|is not a regular file\n' "$_p" >> "$_kept"
    continue
  fi
  _ino=$(vmf_inode "$_p")
  if [ -n "$_ino" ] && grep -Fxq -- "$_ino" "$_others.inodes" 2>/dev/null; then
    printf '%s|is used by another virtual machine\n' "$_p" >> "$_kept"
    continue
  fi
  case "$_p" in
    "$folder"/*) printf '%s\n' "$_p" >> "$_del" ;;
    *)
      # A cdrom overlay next to this VM's ISO belongs to it too, but only when it really is that overlay.
      _uid=$($S stat -c %u "$_p" 2>/dev/null)
      if [ "$_uid" = "$(vmf_root_uid)" ] &&
        vmf_media_overlay "$_p" "$_media" &&
        vmf_overlay_name "$(basename "$_p")" "$_stems" "$_snaps"; then
        printf '%s\n' "$_p" >> "$_del"
      else
        printf '%s|is outside the VM folder, so it may be shared\n' "$_p" >> "$_kept"
      fi
      ;;
  esac
done < "$_refs"
# The orphan overlays the plan found (in the VM folder and next to a media file).
awk -F'|' '$1 == "orphan" { print $2 }' "$_plan" >> "$_del"
# A keep line of the plan that is not already in the kept list.
awk -F'|' '$1 == "keep" { print $2 "|" $3 }' "$_plan" >> "$_kept"
# Bosun's own markers and trash folder.
[ ! -e "$folder/.bosun-media-eject" ] || printf '%s\n' "$folder/.bosun-media-eject" >> "$_del"
[ ! -d "$folder/.bosun-trash" ] || printf '%s\n' "$folder/.bosun-trash" >> "$_del"
sort -u -o "$_del" "$_del"
sort -u -o "$_kept" "$_kept"
removed=0
while IFS= read -r _p; do
  [ -n "$_p" ] || continue
  if [ -d "$_p" ] && [ ! -L "$_p" ]; then
    if $S rm -rf "$_p" 2>/dev/null; then removed=$((removed + 1)); else printf '%s|could not be removed\n' "$_p" >> "$_kept"; fi
  elif $S rm -f "$_p" 2>/dev/null; then
    removed=$((removed + 1))
  else
    printf '%s|could not be removed\n' "$_p" >> "$_kept"
  fi
done < "$_del"
rm -f "$_refs" "$_others" "$_others.inodes" "$_plan" "$_del" "$_media" "$_stems" "$_snaps"

# The folder goes only when nothing in it was kept; the pool entry follows it.
_pool_note=''
if $S rmdir "$folder" >/dev/null 2>&1; then
  lv_remove_pool_path "$folder"
else
  _pool_note=' The VM folder was kept because it still holds files.'
fi

_kept_count=$(wc -l < "$_kept" | tr -d ' ')
_kept_text=''
if [ "$_kept_count" -gt 0 ]; then
  _kept_text=$(awk -F'|' 'NR <= 5 { r = $2; if (r ~ /^(is|has|could) /) r = "it " r; printf "%sKept %s because %s.", (NR > 1 ? " " : ""), $1, r }' "$_kept")
  [ "$_kept_count" -le 5 ] || _kept_text="$_kept_text $((_kept_count - 5)) more files were kept for the same reasons."
fi
rm -f "$_kept"
if [ "$removed" -eq 1 ]; then
  _removed_text='Removed 1 file.'
else
  _removed_text="Removed $removed files."
fi
printf 'DONE %s\n' "$(vmf_sentences "Deleted $actual. $_removed_text $_kept_text $_pool_note")"
