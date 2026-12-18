# Virtual Machines (Linux): the files of one libvirt VM, and the only cleanup Bosun does on them.
#
# libvirt 12.2 (Unraid 7.4.1, UEFI/pflash) writes an external snapshot's disk overlay as `<disk>.<epoch>` (no extension)
# on a revert, and a cdrom that is `snapshot='no'` still gets an overlay `<iso>.<epoch>` in the ISO folder. Nothing may
# be deleted by name or by "looks stale": a file is deletable only when it is provably unreferenced.
#
# `vmf_referenced` collects everything a VM references: the live and inactive definitions, every snapshot XML (its
# `<disks>` list and its embedded `<domain>`/`<inactiveDomain>`), every snapshot `<memory file>`, the files a running
# qemu has open (`domblklist`), and the whole backing chain of each of those (`qemu-img info --backing-chain -U
# --output=json`), compared by device:inode. `vmf_plan` applies the orphan rule to the files in the VM's own folder and
# in its media folders. A file is an orphan only when all of these hold: it is not referenced, no other libvirt domain
# references it, it is root-owned, qemu-img says it is a qcow2 file with a backing file, its name is one of libvirt's
# overlay names for a file of this VM, it sits in the VM folder or next to a media file whose overlay it is, and every
# one of its hard links was seen. Everything else is kept, with the reason.
#
# The trash is the commit point: `vmf_trash_move` moves the orphans into `<folder>/.bosun-trash/<timestamp>/`, the
# caller re-checks the invariant, and only then `vmf_trash_remove` deletes them. `vmf_trash_restore` puts every file
# back. No overlay is ever renamed and no hard link is ever made or broken by this file.
#
# `VMF_ROOT_UID` is the owner a libvirt overlay has (root); the tests set it to their own uid so the rule is exercised
# without root.

vmf_root_uid() { printf '%s' "${VMF_ROOT_UID:-0}"; }

# Paths in XML are escaped; `&amp;` is the one that occurs in a file name.
vmf_xml_unescape() {
  printf '%s' "$1" | sed -e 's/&amp;/\&/g' -e 's/&lt;/</g' -e 's/&gt;/>/g' -e 's/&quot;/"/g' -e "s/&apos;/'/g"
}

# Every file one XML document names: `<source file>` (the disk itself and its `<backingStore>` chain), a snapshot's
# `<memory file>`, and the `<nvram>`/`<loader>` firmware paths. A file named in a snapshot's `<disks>` list is `soft`:
# libvirt may discard that overlay when the VM is reverted away, so it must not be deleted but it need not exist.
# Everything else is `def` (needed for the VM to start). $1 is a file of XML split into one tag per line.
vmf_xml_files() {
  sed -e 's/></>\n</g' "$1" | awk '
    function attr(line,   v, q, i) {
      v = line
      sub(/.*[ \t]file=/, "", v)
      q = substr(v, 1, 1)
      if (q != "\047" && q != "\"") return ""
      sub(/^./, "", v)
      i = index(v, q)
      if (i == 0) return ""
      return substr(v, 1, i - 1)
    }
    /^[ \t]*<disks[ >]/ { ind = 1; next }
    /^[ \t]*<\/disks>/ { ind = 0; next }
    {
      cls = (ind ? "soft" : "def")
      if ($0 ~ /<source[ \t][^>]*file=/) { v = attr($0); if (v != "") print v "|" cls; next }
      if ($0 ~ /<memory[ \t][^>]*file=/) { v = attr($0); if (v != "") print v "|mem"; next }
      if ($0 ~ /<nvram[ \t>]/) { v = $0; sub(/.*<nvram[^>]*>/, "", v); sub(/<\/nvram>.*/, "", v); if (v != "") print v "|fw"; next }
      if ($0 ~ /<loader[ \t>]/) { v = $0; sub(/.*<loader[^>]*>/, "", v); sub(/<\/loader>.*/, "", v); if (v != "") print v "|fw"; next }
    }
  ' | while IFS= read -r _vmf_line; do
    _vmf_path=${_vmf_line%|*}
    _vmf_cls=${_vmf_line##*|}
    printf '%s|%s\n' "$(vmf_xml_unescape "$_vmf_path")" "$_vmf_cls"
  done
}

# The keys of a qemu-img JSON object at its top level (the nested `children` of a protocol node are skipped).
vmf_qemu_json() {
  awk '
    function val(line,   v) {
      v = line
      sub(/^[^:]*:[ \t]*"/, "", v)
      sub(/".*$/, "", v)
      return v
    }
    {
      # Keys of the image object itself sit one brace deep; the `children` protocol node is two or more deep. Braces
      # may share a line with a key (`"info": {`), so the depth is updated after the key is read.
      if (d == 1 && $0 ~ /^[ \t]*"[A-Za-z-]+"[ \t]*:/) {
        if ($0 ~ /^[ \t]*"filename"[ \t]*:/) print "filename\t" val($0)
        else if ($0 ~ /^[ \t]*"full-backing-filename"[ \t]*:/) print "backing\t" val($0)
        else if ($0 ~ /^[ \t]*"backing-filename"[ \t]*:/) print "backing-rel\t" val($0)
        else if ($0 ~ /^[ \t]*"format"[ \t]*:/) print "format\t" val($0)
      }
      line = $0
      d += gsub(/\{/, "{", line) - gsub(/\}/, "}", line)
    }
  '
}

# Every file of the backing chain of one image, top first. 1 when qemu-img is missing or cannot read the chain.
vmf_qemu_chain() {
  have qemu-img || return 1
  _vmf_raw=$(mktemp 2>/dev/null) || return 1
  if ! $S qemu-img info --backing-chain -U --output=json "$1" > "$_vmf_raw" 2>/dev/null; then
    rm -f "$_vmf_raw"
    return 1
  fi
  vmf_qemu_json < "$_vmf_raw" | awk -F'\t' '$1 == "filename" || $1 == "backing" { print $2 }' | sed '/^$/d'
  rm -f "$_vmf_raw"
  return 0
}

# format|backing file of one image (the backing file absolute when qemu-img gives only a relative name).
vmf_qemu_info() {
  have qemu-img || return 1
  _vmf_raw=$(mktemp 2>/dev/null) || return 1
  if ! $S qemu-img info -U --output=json "$1" > "$_vmf_raw" 2>/dev/null; then
    rm -f "$_vmf_raw"
    return 1
  fi
  _vmf_fmt=$(vmf_qemu_json < "$_vmf_raw" | awk -F'\t' '$1 == "format" { print $2; exit }')
  _vmf_back=$(vmf_qemu_json < "$_vmf_raw" | awk -F'\t' '$1 == "backing" { print $2; exit }')
  [ -n "$_vmf_back" ] || _vmf_back=$(vmf_qemu_json < "$_vmf_raw" | awk -F'\t' '$1 == "backing-rel" { print $2; exit }')
  case "$_vmf_back" in
    ''|/*) ;;
    *) _vmf_back="$(dirname "$1")/$_vmf_back" ;;
  esac
  printf '%s|%s' "$_vmf_fmt" "$_vmf_back"
  rm -f "$_vmf_raw"
  return 0
}

vmf_inode() { $S stat -c '%d:%i' "$1" 2>/dev/null; }

# One line per path, with the strongest class it was seen as (def > open > mem > soft).
vmf_collapse() {
  awk -F'|' '
    {
      rank = ($2 == "fw" ? 5 : $2 == "def" ? 4 : $2 == "open" ? 3 : $2 == "mem" ? 2 : 1)
      if (!($1 in best) || rank > best[$1]) { best[$1] = rank; cls[$1] = $2 }
      seen[$1] = 1
    }
    END { for (p in seen) print p "|" cls[p] }
  ' "$1" | sort > "$2"
}

# Add the whole backing chain of every referenced file that exists. A chain qemu-img cannot read is written to $3;
# the caller treats that as a failure for the definition's own disks and as a note for a snapshot's own overlay.
vmf_chain_closure() {
  _vmf_in=$1; _vmf_out=$2; _vmf_err=$3
  if ! have qemu-img; then
    vmf_collapse "$_vmf_in" "$_vmf_out"
    : > "$_vmf_err"
    return 0
  fi
  vmf_collapse "$_vmf_in" "$_vmf_out"
  cut -d'|' -f1 "$_vmf_out" | sed '/^$/d' | sort -u > "$_vmf_out.paths"
  while IFS= read -r _vmf_p; do
    [ -n "$_vmf_p" ] || continue
    $S test -e "$_vmf_p" 2>/dev/null || continue
    _vmf_cls=$(awk -F'|' -v p="$_vmf_p" '$1 == p { print $2; exit }' "$_vmf_out")
    if ! vmf_qemu_chain "$_vmf_p" > "$_vmf_out.chain" 2>/dev/null; then
      printf '%s|%s\n' "$_vmf_p" "${_vmf_cls:-def}" >> "$_vmf_err"
      continue
    fi
    while IFS= read -r _vmf_c; do
      [ -n "$_vmf_c" ] || continue
      printf '%s|%s\n' "$_vmf_c" "${_vmf_cls:-def}" >> "$_vmf_out"
    done < "$_vmf_out.chain"
  done < "$_vmf_out.paths"
  rm -f "$_vmf_out.paths" "$_vmf_out.chain"
  vmf_collapse "$_vmf_out" "$_vmf_out.c"
  mv "$_vmf_out.c" "$_vmf_out"
}

# The referenced set of one VM: path|class in $2, chain errors in $3. Returns non-zero when the VM's own XML cannot be
# read, because then no deletion is safe.
vmf_referenced() {
  _vmf_id=$1; _vmf_out=$2; _vmf_err=${3:-/dev/null}
  _vmf_t=$(mktemp -d 2>/dev/null) || return 1
  : > "$_vmf_t/refs"
  if run $virsh_cmd dumpxml "$_vmf_id" > "$_vmf_t/live.xml" 2>/dev/null && [ -s "$_vmf_t/live.xml" ]; then
    vmf_xml_files "$_vmf_t/live.xml" >> "$_vmf_t/refs"
  fi
  if run $virsh_cmd dumpxml --inactive "$_vmf_id" > "$_vmf_t/def.xml" 2>/dev/null && [ -s "$_vmf_t/def.xml" ]; then
    vmf_xml_files "$_vmf_t/def.xml" >> "$_vmf_t/refs"
  else
    rm -rf "$_vmf_t"
    return 1
  fi
  if ! run $virsh_cmd snapshot-list --name "$_vmf_id" > "$_vmf_t/names" 2>/dev/null; then
    rm -rf "$_vmf_t"
    return 1
  fi
  while IFS= read -r _vmf_n; do
    [ -n "$_vmf_n" ] || continue
    if ! run $virsh_cmd snapshot-dumpxml "$_vmf_id" "$_vmf_n" > "$_vmf_t/s.xml" 2>/dev/null; then
      rm -rf "$_vmf_t"
      return 1
    fi
    vmf_xml_files "$_vmf_t/s.xml" >> "$_vmf_t/refs"
  done < "$_vmf_t/names"
  # What qemu has open right now, live: a disk a revert just switched to.
  run $virsh_cmd domblklist "$_vmf_id" 2>/dev/null | awk '$4 ~ /^\// { print $4 "|open" }' >> "$_vmf_t/refs"
  vmf_chain_closure "$_vmf_t/refs" "$_vmf_out" "$_vmf_err" || { rm -rf "$_vmf_t"; return 1; }
  rm -rf "$_vmf_t"
  return 0
}

# Everything any other libvirt domain on this host references, path|class in $2. Returns non-zero when the domain list
# cannot be read: an orphan may then belong to another VM, so nothing may be deleted.
vmf_other_refs() {
  _vmf_id=$1; _vmf_out=$2
  # virsh domname accepts a domain id or UUID, never a name; `list --name` prints names, so compare them directly.
  _vmf_me=$(run $virsh_cmd domname "$_vmf_id" 2>/dev/null | sed -n '1p' | tr -d '\r')
  [ -n "$_vmf_me" ] || _vmf_me=$(lv_name "$_vmf_id" 2>/dev/null)
  [ -n "$_vmf_me" ] || return 1
  if ! run $virsh_cmd list --all --name > "$_vmf_out.names" 2>/dev/null; then
    rm -f "$_vmf_out.names"
    return 1
  fi
  : > "$_vmf_out.raw"
  while IFS= read -r _vmf_n; do
    [ -n "$_vmf_n" ] || continue
    [ "$_vmf_n" = "$_vmf_me" ] && continue
    if run $virsh_cmd dumpxml "$_vmf_n" > "$_vmf_out.d" 2>/dev/null && [ -s "$_vmf_out.d" ]; then
      vmf_xml_files "$_vmf_out.d" >> "$_vmf_out.raw"
    fi
    if run $virsh_cmd dumpxml --inactive "$_vmf_n" > "$_vmf_out.d" 2>/dev/null && [ -s "$_vmf_out.d" ]; then
      vmf_xml_files "$_vmf_out.d" >> "$_vmf_out.raw"
    fi
    run $virsh_cmd snapshot-list --name "$_vmf_n" 2>/dev/null | while IFS= read -r _vmf_s; do
      [ -n "$_vmf_s" ] || continue
      if run $virsh_cmd snapshot-dumpxml "$_vmf_n" "$_vmf_s" > "$_vmf_out.s" 2>/dev/null; then
        vmf_xml_files "$_vmf_out.s" >> "$_vmf_out.raw"
      fi
    done
  done < "$_vmf_out.names"
  rm -f "$_vmf_out.names" "$_vmf_out.d" "$_vmf_out.s"
  : > "$_vmf_out.err"
  vmf_chain_closure "$_vmf_out.raw" "$_vmf_out" "$_vmf_out.err" 2>/dev/null || cp "$_vmf_out.raw" "$_vmf_out"
  rm -f "$_vmf_out.raw" "$_vmf_out.err"
  return 0
}

# 0 when every file the VM needs exists. $2 (optional) is the chain-error file. Prints the missing names otherwise.
vmf_invariant() {
  _vmf_missing=''
  _vmf_chains=''
  while IFS='|' read -r _vmf_p _vmf_c; do
    [ -n "$_vmf_p" ] || continue
    case "$_vmf_c" in
      fw|def|open|mem) $S test -e "$_vmf_p" 2>/dev/null || _vmf_missing="$_vmf_missing $_vmf_p" ;;
    esac
  done < "$1"
  if [ -n "${2:-}" ] && [ -s "$2" ]; then
    while IFS='|' read -r _vmf_p _vmf_c; do
      case "$_vmf_c" in
        fw|def|open|mem) _vmf_chains="$_vmf_chains $_vmf_p" ;;
      esac
    done < "$2"
  fi
  [ -n "$_vmf_missing$_vmf_chains" ] || return 0
  _vmf_msg=''
  if [ -n "$_vmf_missing" ]; then
    _vmf_msg="these files are missing:$_vmf_missing"
  fi
  if [ -n "$_vmf_chains" ]; then
    [ -n "$_vmf_msg" ] && _vmf_msg="$_vmf_msg; "
    _vmf_msg="${_vmf_msg}the disk chain of these files cannot be read:$_vmf_chains"
  fi
  printf '%s' "$_vmf_msg"
  return 1
}

# The cdrom/floppy/read-only drives of one XML document as target|file.
vmf_media_parse() {
  _vmf_xml=$1; _vmf_out=$2
  [ -s "$_vmf_xml" ] || return 0
  sed 's/></>\
</g' "$_vmf_xml" | awk '
    /<disk[ >]/ {
      d = 1; dev = ""; tgt = ""; f = ""; ro = 0; bs = 0
      if ($0 ~ /device=/) { s = $0; sub(/.*device=./, "", s); sub(/[\047"> ].*/, "", s); dev = s }
      if ($0 ~ /\/>[ \t]*$/) d = 0
      next
    }
    d && /<readonly/ { ro = 1 }
    d && /<backingStore[ >]/ && !/\/>[[:space:]]*$/ { bs++ }
    d && /<\/backingStore>/ { bs--; next }
    d && !bs && /<source / && /file=/ { if (f == "") { s = $0; sub(/.*file=./, "", s); sub(/[\047"].*/, "", s); f = s } }
    d && /<target / && /dev=/ { if (tgt == "") { s = $0; sub(/.*dev=./, "", s); sub(/[\047"].*/, "", s); tgt = s } }
    /<\/disk>/ {
      if ((dev == "cdrom" || dev == "floppy" || ro) && tgt != "" && f != "") print tgt "|" f
      d = 0
    }
  ' >> "$_vmf_out"
}

# The live and inactive definitions' drives as target|file, without resolving the base.
vmf_media_raw_sources() {
  _vmf_id=$1; _vmf_out=$2
  : > "$_vmf_out"
  for _vmf_which in live inactive; do
    if [ "$_vmf_which" = live ]; then
      run $virsh_cmd dumpxml "$_vmf_id" > "$_vmf_out.xml" 2>/dev/null
    else
      run $virsh_cmd dumpxml --inactive "$_vmf_id" > "$_vmf_out.xml" 2>/dev/null
    fi
    vmf_media_parse "$_vmf_out.xml" "$_vmf_out"
  done
  rm -f "$_vmf_out.xml"
  sort -u -o "$_vmf_out" "$_vmf_out"
}

# The bottom of an image's backing chain (the base ISO for a revert's cdrom overlay), or its direct backing when the
# chain cannot be read.
vmf_chain_bottom() {
  _vmf_cb=''
  if _vmf_c=$(vmf_qemu_chain "$1" 2>/dev/null) && [ -n "$_vmf_c" ]; then
    _vmf_cb=$(printf '%s\n' "$_vmf_c" | sed '/^$/d' | tail -n 1)
  fi
  if [ -z "$_vmf_cb" ]; then
    _vmf_ci=$(vmf_qemu_info "$1" 2>/dev/null) && _vmf_cb=${_vmf_ci#*|}
  fi
  [ -z "$_vmf_cb" ] || printf '%s' "$_vmf_cb"
}

# target|base of every cdrom/floppy/read-only drive with a file. The live and inactive definitions; with `all`, every
# snapshot's embedded domain too. A drive's current source may already be an overlay after a revert, so each file is
# resolved to the base media (the bottom of its backing chain).
vmf_media_sources() {
  _vmf_id=$1; _vmf_out=$2; _vmf_all=${3:-}
  vmf_media_raw_sources "$_vmf_id" "$_vmf_out"
  if [ "$_vmf_all" = all ]; then
    run $virsh_cmd snapshot-list --name "$_vmf_id" 2>/dev/null | sed '/^[[:space:]]*$/d' | tr -d '\r' | while IFS= read -r _vmf_sn; do
      [ -n "$_vmf_sn" ] || continue
      run $virsh_cmd snapshot-dumpxml "$_vmf_id" "$_vmf_sn" > "$_vmf_out.snap" 2>/dev/null
      vmf_media_parse "$_vmf_out.snap" "$_vmf_out"
    done
    rm -f "$_vmf_out.snap"
    sort -u -o "$_vmf_out" "$_vmf_out"
  fi
  if have qemu-img && [ -s "$_vmf_out" ]; then
    _vmf_bases=$(mktemp 2>/dev/null) || return 0
    while IFS='|' read -r _vmf_mt _vmf_mf; do
      [ -n "$_vmf_mf" ] || continue
      _vmf_mb=$(vmf_chain_bottom "$_vmf_mf")
      [ -n "$_vmf_mb" ] || _vmf_mb=$_vmf_mf
      printf '%s|%s\n' "$_vmf_mt" "$_vmf_mb"
    done < "$_vmf_out" > "$_vmf_bases"
    mv "$_vmf_bases" "$_vmf_out"
  fi
}

# The raw source of one drive (the live definition first, then the inactive).
vmf_media_current() {
  _vmf_id=$1; _vmf_tg=$2
  _vmf_raw=$(mktemp 2>/dev/null) || return 1
  vmf_media_raw_sources "$_vmf_id" "$_vmf_raw"
  awk -F'|' -v t="$_vmf_tg" '$1 == t { print $2; exit }' "$_vmf_raw"
  rm -f "$_vmf_raw"
}

# 0 when at least one cdrom/floppy of this VM has a file (the same detection as vmf_media_eject).
vmf_has_media() {
  _vmf_t=$(mktemp 2>/dev/null) || return 1
  vmf_media_sources "$1" "$_vmf_t" 2>/dev/null || : > "$_vmf_t"
  if [ -s "$_vmf_t" ]; then rm -f "$_vmf_t"; return 0; fi
  rm -f "$_vmf_t"
  return 1
}

# The warning an eject needs. $1 is the operation word (`revert` or `snapshot`).
vmf_eject_warning() {
  printf 'media=eject will EJECT THE CD-ROM before the %s and THE GUEST WILL LOSE THE DISC; the disc is put back afterwards only on a best-effort basis. Nothing was changed. Run again with confirm_eject=yes to confirm.' "$1"
}

# The targets of those drives (for repairing a snapshot's `<disks>` list).
vmf_media_targets() {
  _vmf_t=$(mktemp 2>/dev/null) || return 1
  vmf_media_sources "$1" "$_vmf_t"
  cut -d'|' -f1 "$_vmf_t" | sort -u
  rm -f "$_vmf_t"
}

# Snapshot names of this VM, raw and as Bosun/libvirt spell them in an overlay name.
vmf_snapshot_names() {
  run $virsh_cmd snapshot-list --name "$1" 2>/dev/null | sed '/^[[:space:]]*$/d' | tr -d '\r' | while IFS= read -r _vmf_n; do
    printf '%s\n' "$_vmf_n"
    printf '%s\n' "$_vmf_n" | tr -c 'A-Za-z0-9._-' '_' | sed 's/_$//'
  done | sort -u
}

# The name stems a libvirt overlay of this VM can be built from: each referenced file's basename with and without its
# extension, so both `vdisk1.s1.qcow2` and `vdisk1.qcow2.s1.qcow2` are recognised.
vmf_stems() {
  cut -d'|' -f1 "$1" | while IFS= read -r _vmf_p; do
    [ -n "$_vmf_p" ] || continue
    case "$_vmf_p" in *'|'*|'!chain'*) continue ;; esac
    _vmf_b=$(basename "$_vmf_p")
    case "$_vmf_b" in *.mem) continue ;; esac
    printf '%s\n' "$_vmf_b"
    case "$_vmf_b" in
      *.qcow2) printf '%s\n' "${_vmf_b%.qcow2}" ;;
      *.iso) printf '%s\n' "${_vmf_b%.iso}" ;;
      *.img) printf '%s\n' "${_vmf_b%.img}" ;;
      *.raw) printf '%s\n' "${_vmf_b%.raw}" ;;
    esac
  done | sed '/^$/d' | sort -u
}

# 0 when $1 is one of the overlay names libvirt/Bosun give a file of this VM: `<stem>.<digits>`, `<stem>.<snapshot>.qcow2`
# or `<stem>.<snapshot>.<n>.qcow2` (the snapshot part may be several names, as in `vdisk1.s1.s2.qcow2`). $2 is the stems
# file, $3 the snapshot names file.
vmf_overlay_name() {
  _vmf_base=$1
  case "$_vmf_base" in *.qcow2) _vmf_base=${_vmf_base%.qcow2} ;; esac
  while IFS= read -r _vmf_stem; do
    [ -n "$_vmf_stem" ] || continue
    case "$_vmf_base" in "$_vmf_stem".*) ;; *) continue ;; esac
    _vmf_suffix=${_vmf_base#"$_vmf_stem".}
    [ -n "$_vmf_suffix" ] || continue
    if grep -Fxq -- "$_vmf_suffix" "$3" 2>/dev/null; then return 0; fi
    _vmf_ok=1
    _vmf_old=$IFS
    IFS=.
    for _vmf_seg in $_vmf_suffix; do
      IFS=$_vmf_old
      case "$_vmf_seg" in
        ''|*[!A-Za-z0-9_-]*) _vmf_ok=0; break ;;
      esac
      case "$_vmf_seg" in
        *[!0-9]*) grep -Fxq -- "$_vmf_seg" "$3" 2>/dev/null || { _vmf_ok=0; break; } ;;
      esac
      IFS=.
    done
    IFS=$_vmf_old
    [ "$_vmf_ok" = 1 ] && return 0
  done < "$2"
  return 1
}

# 0 when $1 is a qcow2 overlay in the same folder as one of this VM's media files whose backing chain ends in that
# base media (a revert's cdrom overlay). The media entry may itself be an overlay after a revert.
vmf_media_overlay() {
  _vmf_p=$1; _vmf_media=$2
  _vmf_info=$(vmf_qemu_info "$_vmf_p" 2>/dev/null) || return 1
  case "$_vmf_info" in qcow2\|?*) ;; *) return 1 ;; esac
  _vmf_back=${_vmf_info#*|}
  _vmf_cb=$(vmf_chain_bottom "$_vmf_p")
  [ -n "$_vmf_cb" ] || _vmf_cb=$_vmf_back
  [ -n "$_vmf_back" ] || return 1
  _vmf_bi=$(vmf_inode "$_vmf_back")
  _vmf_cbi=$(vmf_inode "$_vmf_cb")
  while IFS='|' read -r _vmf_t _vmf_m; do
    [ -n "$_vmf_m" ] || continue
    [ "$(dirname "$_vmf_p")" = "$(dirname "$_vmf_m")" ] || continue
    _vmf_mi=$(vmf_inode "$_vmf_m")
    [ "$_vmf_back" = "$_vmf_m" ] && return 0
    [ "$_vmf_cb" = "$_vmf_m" ] && return 0
    [ -n "$_vmf_bi" ] && [ "$_vmf_bi" = "$_vmf_mi" ] && return 0
    [ -n "$_vmf_cbi" ] && [ "$_vmf_cbi" = "$_vmf_mi" ] && return 0
    _vmf_mb=$(vmf_chain_bottom "$_vmf_m")
    if [ -n "$_vmf_mb" ]; then
      [ "$_vmf_cb" = "$_vmf_mb" ] && return 0
      [ "$_vmf_back" = "$_vmf_mb" ] && return 0
      _vmf_mbi=$(vmf_inode "$_vmf_mb")
      [ -n "$_vmf_mbi" ] && [ "$_vmf_mbi" = "$_vmf_cbi" ] && return 0
    fi
    _vmf_minfo=$(vmf_qemu_info "$_vmf_m" 2>/dev/null) || continue
    _vmf_mback=${_vmf_minfo#*|}
    [ -n "$_vmf_mback" ] || continue
    [ "$_vmf_cb" = "$_vmf_mback" ] && return 0
    [ "$_vmf_back" = "$_vmf_mback" ] && return 0
    _vmf_mbi2=$(vmf_inode "$_vmf_mback")
    [ -n "$_vmf_mbi2" ] && [ "$_vmf_mbi2" = "$_vmf_cbi" ] && return 0
  done < "$_vmf_media"
  return 1
}

# The plan of what may be removed: `orphan|path|` for a file that passes every rule, `keep|path|reason` for one that
# looks like an overlay but is kept. Files that are referenced, or that are plainly not overlays, are not listed.
# $1 id, $2 folder, $3 refs, $4 other domains' refs, $5 plan out.
vmf_plan() {
  _vmf_id=$1; _vmf_folder=$2; _vmf_refs=$3; _vmf_others=$4; _vmf_plan=$5
  : > "$_vmf_plan"
  : > "$_vmf_plan.refs"
  while IFS='|' read -r _vmf_p _vmf_c; do
    [ -n "$_vmf_p" ] || continue
    printf '%s\n' "$_vmf_p" >> "$_vmf_plan.refs"
    _vmf_i=$(vmf_inode "$_vmf_p")
    [ -n "$_vmf_i" ] && printf '%s\n' "$_vmf_i" >> "$_vmf_plan.refs.inodes"
  done < "$_vmf_refs"
  : > "$_vmf_plan.others"
  : > "$_vmf_plan.others.inodes"
  if [ -s "$_vmf_others" ]; then
    while IFS='|' read -r _vmf_p _vmf_c; do
      [ -n "$_vmf_p" ] || continue
      printf '%s\n' "$_vmf_p" >> "$_vmf_plan.others"
      _vmf_i=$(vmf_inode "$_vmf_p")
      [ -n "$_vmf_i" ] && printf '%s\n' "$_vmf_i" >> "$_vmf_plan.others.inodes"
    done < "$_vmf_others"
  fi
  vmf_media_sources "$_vmf_id" "$_vmf_plan.media" all
  : > "$_vmf_plan.dirs"
  while IFS='|' read -r _vmf_t _vmf_m; do
    [ -n "$_vmf_m" ] || continue
    dirname "$_vmf_m" >> "$_vmf_plan.dirs"
  done < "$_vmf_plan.media"
  sort -u -o "$_vmf_plan.dirs" "$_vmf_plan.dirs"
  vmf_snapshot_names "$_vmf_id" > "$_vmf_plan.snaps"
  vmf_stems "$_vmf_refs" > "$_vmf_plan.stems"
  # Every file in the VM's folder, and in the folder of each media file (where a revert leaves a cdrom overlay).
  { $S find "$_vmf_folder" -maxdepth 1 -type f 2>/dev/null
    while IFS= read -r _vmf_d; do
      [ -n "$_vmf_d" ] || continue
      $S find "$_vmf_d" -maxdepth 1 -type f 2>/dev/null
    done < "$_vmf_plan.dirs"
  } | sort -u > "$_vmf_plan.files"
  : > "$_vmf_plan.inodes"
  while IFS= read -r _vmf_p; do
    _vmf_i=$(vmf_inode "$_vmf_p")
    [ -n "$_vmf_i" ] && printf '%s\n' "$_vmf_i" >> "$_vmf_plan.inodes"
  done < "$_vmf_plan.files"
  while IFS= read -r _vmf_p; do
    [ -n "$_vmf_p" ] || continue
    _vmf_i=$(vmf_inode "$_vmf_p")
    # Referenced by this VM, by path or as a hard link of a referenced file.
    if grep -Fxq -- "$_vmf_p" "$_vmf_plan.refs" 2>/dev/null; then continue; fi
    if [ -n "$_vmf_i" ] && grep -Fxq -- "$_vmf_i" "$_vmf_plan.refs.inodes" 2>/dev/null; then
      printf 'keep|%s|is a hard link of a file this VM still uses\n' "$_vmf_p" >> "$_vmf_plan"
      continue
    fi
    # Named by another domain (or a hard link of one of its files).
    if grep -Fxq -- "$_vmf_p" "$_vmf_plan.others" 2>/dev/null; then
      printf 'keep|%s|is used by another virtual machine\n' "$_vmf_p" >> "$_vmf_plan"
      continue
    fi
    if [ -n "$_vmf_i" ] && grep -Fxq -- "$_vmf_i" "$_vmf_plan.others.inodes" 2>/dev/null; then
      printf 'keep|%s|is a hard link of a file another virtual machine uses\n' "$_vmf_p" >> "$_vmf_plan"
      continue
    fi
    vmf_overlay_name "$(basename "$_vmf_p")" "$_vmf_plan.stems" "$_vmf_plan.snaps" || continue
    _vmf_uid=$($S stat -c %u "$_vmf_p" 2>/dev/null)
    if [ "$_vmf_uid" != "$(vmf_root_uid)" ]; then
      printf 'keep|%s|is not owned by root\n' "$_vmf_p" >> "$_vmf_plan"
      continue
    fi
    if ! _vmf_info=$(vmf_qemu_info "$_vmf_p" 2>/dev/null); then
      printf 'keep|%s|could not be read by qemu-img\n' "$_vmf_p" >> "$_vmf_plan"
      continue
    fi
    _vmf_fmt=${_vmf_info%%|*}
    _vmf_back=${_vmf_info#*|}
    [ "$_vmf_fmt" = qcow2 ] || continue
    [ -n "$_vmf_back" ] || continue
    case "$_vmf_p" in
      "$_vmf_folder"/*) ;;
      *)
        if ! vmf_media_overlay "$_vmf_p" "$_vmf_plan.media"; then
          printf 'keep|%s|is outside the VM folder and is not an overlay of its media\n' "$_vmf_p" >> "$_vmf_plan"
          continue
        fi
        ;;
    esac
    _vmf_links=$($S stat -c %h "$_vmf_p" 2>/dev/null)
    case "$_vmf_links" in ''|*[!0-9]*) _vmf_links=1 ;; esac
    if [ "$_vmf_links" -gt 1 ]; then
      _vmf_seen=$(grep -Fxc -- "$_vmf_i" "$_vmf_plan.inodes" 2>/dev/null)
      case "$_vmf_seen" in ''|*[!0-9]*) _vmf_seen=0 ;; esac
      if [ "$_vmf_seen" -lt "$_vmf_links" ]; then
        printf 'keep|%s|has %s hard links and not all of their names could be checked\n' "$_vmf_p" "$_vmf_links" >> "$_vmf_plan"
        continue
      fi
    fi
    printf 'orphan|%s|\n' "$_vmf_p" >> "$_vmf_plan"
  done < "$_vmf_plan.files"
  rm -f "$_vmf_plan.refs" "$_vmf_plan.refs.inodes" "$_vmf_plan.others" "$_vmf_plan.others.inodes" \
    "$_vmf_plan.media" "$_vmf_plan.dirs" "$_vmf_plan.snaps" "$_vmf_plan.stems" "$_vmf_plan.files" "$_vmf_plan.inodes"
}

# `<folder>/.bosun-trash/<timestamp>.<pid>`, made when it does not exist.
vmf_trash_begin() {
  _vmf_ts=$(date -u +%Y%m%dT%H%M%S 2>/dev/null) || _vmf_ts=$(date +%Y%m%dT%H%M%S 2>/dev/null)
  [ -n "$_vmf_ts" ] || _vmf_ts=now
  _vmf_dir="$1/.bosun-trash/$_vmf_ts.$$"
  $S mkdir -p "$_vmf_dir" 2>/dev/null || return 1
  printf '%s' "$_vmf_dir"
}

# Move every orphan of the plan into the trash, with a manifest for the restore. On failure every file moved so far is
# put back and a reason is printed.
vmf_trash_move() {
  _vmf_trash=$1; _vmf_plan=$2
  : | $S tee "$_vmf_trash/manifest" >/dev/null 2>&1
  while IFS='|' read -r _vmf_kind _vmf_p _vmf_why; do
    [ "$_vmf_kind" = orphan ] || continue
    [ -n "$_vmf_p" ] || continue
    _vmf_dest="$_vmf_trash/$(basename "$_vmf_p")"
    _vmf_i=2
    while [ -e "$_vmf_dest" ]; do
      _vmf_dest="$_vmf_trash/$(basename "$_vmf_p").$_vmf_i"
      _vmf_i=$((_vmf_i + 1))
    done
    if ! $S mv -- "$_vmf_p" "$_vmf_dest" 2>/dev/null; then
      _vmf_restore=$(vmf_trash_restore "$_vmf_trash")
      printf 'could not move %s' "$_vmf_p"
      [ -z "$_vmf_restore" ] || printf '; these files could not be put back:%s' "$_vmf_restore"
      return 1
    fi
    printf '%s|%s\n' "$_vmf_p" "$_vmf_dest" | $S tee -a "$_vmf_trash/manifest" >/dev/null 2>&1
  done < "$_vmf_plan"
  return 0
}

# Put every file of the manifest back. Prints what could not be restored.
vmf_trash_restore() {
  _vmf_trash=$1
  _vmf_bad=''
  if $S test -s "$_vmf_trash/manifest" 2>/dev/null; then
    _vmf_list=$(mktemp 2>/dev/null) || _vmf_list=''
    if [ -n "$_vmf_list" ] && $S cat "$_vmf_trash/manifest" > "$_vmf_list" 2>/dev/null; then
      while IFS='|' read -r _vmf_orig _vmf_dest; do
        [ -n "$_vmf_dest" ] || continue
        $S mv -- "$_vmf_dest" "$_vmf_orig" 2>/dev/null || _vmf_bad="$_vmf_bad $_vmf_orig"
      done < "$_vmf_list"
    fi
    [ -z "$_vmf_list" ] || rm -f "$_vmf_list"
  fi
  $S rm -f "$_vmf_trash/manifest" 2>/dev/null
  $S rmdir "$_vmf_trash" 2>/dev/null
  $S rmdir "$(dirname "$_vmf_trash")" 2>/dev/null
  [ -z "$_vmf_bad" ] || printf '%s' "$_vmf_bad"
}

# The commit: the trash folder and its (now empty) parent go.
vmf_trash_remove() {
  $S rm -rf "$1" 2>/dev/null
  $S rmdir "$(dirname "$1")" 2>/dev/null
  return 0
}

# 0 when every source `virsh domblklist --inactive` reports exists. Prints the missing ones otherwise.
vmf_check_inactive() {
  _vmf_t=$(mktemp 2>/dev/null) || return 0
  run $virsh_cmd domblklist --inactive "$1" 2>/dev/null | awk '$4 ~ /^\// { print $4 }' > "$_vmf_t"
  _vmf_bad=''
  while IFS= read -r _vmf_p; do
    [ -n "$_vmf_p" ] || continue
    $S test -e "$_vmf_p" 2>/dev/null || _vmf_bad="$_vmf_bad $_vmf_p"
  done < "$_vmf_t"
  rm -f "$_vmf_t"
  [ -z "$_vmf_bad" ] && return 0
  printf '%s' "$(printf '%s' "$_vmf_bad" | sed 's/^ //; s/ /, /g')"
  return 1
}

# 0 when the XML file is well formed. xmllint when installed, otherwise a tag stack, so a rewrite that only replaces
# the opening line of a multi-line element is caught before libvirt sees it.
vmf_xml_well_formed() {
  if have xmllint; then
    xmllint --noout "$1" 2>/dev/null && return 0
    xmllint --noout "$1" 2>&1 | sed -n '1p'
    return 1
  fi
  _vmf_bad=$(awk '
    {
      line = $0
      while (match(line, /<\/?[A-Za-z][^>]*>/)) {
        tag = substr(line, RSTART, RLENGTH)
        line = substr(line, RSTART + RLENGTH)
        if (tag ~ /^<\//) {
          name = tag; sub(/^<\//, "", name); sub(/[ \t>].*/, "", name)
          if (n == 0 || stack[n] != name) { print "unexpected " tag; bad = 1; exit 1 }
          n--
        } else if (tag !~ /\/>$/) {
          name = tag; sub(/^</, "", name); sub(/[ \t>].*/, "", name)
          stack[++n] = name
        }
      }
    }
    END { if (!bad && n != 0) { print "unclosed <" stack[n] ">"; exit 1 } }
  ' "$1" 2>/dev/null) || {
    printf 'the rewritten XML is not well formed (%s)' "${_vmf_bad:-unbalanced tags}"
    return 1
  }
  return 0
}

# Rewrite a snapshot's `<disks>` list so a media entry whose overlay is gone becomes `<disk name='sda' snapshot='no'/>`
# again, whether libvirt wrote it compact or as a multi-line element with `<driver>`/`<source>` children. A data disk is
# left alone: libvirt makes a new overlay for it. $1 in, $2 out, $3 media targets, $4 missing files.
vmf_disks_repair_xml() {
  awk -v targets="$3" -v gone="$4" '
    BEGIN {
      while ((getline t < targets) > 0) media[t] = 1
      while ((getline g < gone) > 0) miss[g] = 1
    }
    function emit() {
      if (name != "" && (name in media) && src != "" && (src in miss))
        print "    <disk name=\047" name "\047 snapshot=\047no\047/>"
      else
        printf "%s", buf
      buf = ""; name = ""; src = ""
    }
    /^[ \t]*<disks>/ { ind = 1; print; next }
    /^[ \t]*<\/disks>/ { ind = 0; print; next }
    ind && /^[ \t]*<disk[ >]/ {
      buf = $0 "\n"; name = ""; src = ""
      if ($0 ~ /name=/) { s = $0; sub(/.*name=./, "", s); sub(/[\047"].*/, "", s); name = s }
      if ($0 ~ /<source[ >]/ && $0 ~ /file=/) { s = $0; sub(/.*file=./, "", s); sub(/[\047"].*/, "", s); src = s }
      if ($0 ~ /\/>[ \t]*$/) { emit(); next }
      next
    }
    ind && buf != "" {
      buf = buf $0 "\n"
      if ($0 ~ /<source[ >]/ && $0 ~ /file=/ && src == "") { s = $0; sub(/.*file=./, "", s); sub(/[\047"].*/, "", s); src = s }
      if ($0 ~ /<\/disk>/) { emit(); next }
      next
    }
    { print }
  ' "$1" > "$2"
}

# Repair the snapshot XML libvirt rewrote (see vmf_disks_repair_xml) and redefine it. Prints nothing on success or a
# sentence when something was repaired; prints the reason and returns 1 when the XML could not be repaired, leaving the
# snapshot as it is.
vmf_snapshot_repair() {
  _vmf_id=$1; _vmf_sn=$2
  _vmf_dir=$(mktemp -d 2>/dev/null) || return 0
  run $virsh_cmd snapshot-dumpxml "$_vmf_id" "$_vmf_sn" 2>/dev/null | sed 's/></>\
</g' > "$_vmf_dir/in.xml"
  if [ ! -s "$_vmf_dir/in.xml" ]; then
    rm -rf "$_vmf_dir"
    return 0
  fi
  vmf_media_targets "$_vmf_id" > "$_vmf_dir/targets"
  awk '/^[ \t]*<disks>/ { ind = 1; next } /^[ \t]*<\/disks>/ { ind = 0; next } ind && /<source[ >]/ && /file=/ {
      s = $0; sub(/.*file=./, "", s); sub(/[\047"].*/, "", s); print s
    }' "$_vmf_dir/in.xml" | sort -u > "$_vmf_dir/srcs"
  : > "$_vmf_dir/gone"
  while IFS= read -r _vmf_p; do
    [ -n "$_vmf_p" ] || continue
    $S test -e "$_vmf_p" 2>/dev/null || printf '%s\n' "$_vmf_p" >> "$_vmf_dir/gone"
  done < "$_vmf_dir/srcs"
  vmf_disks_repair_xml "$_vmf_dir/in.xml" "$_vmf_dir/out.xml" "$_vmf_dir/targets" "$_vmf_dir/gone" || {
    rm -rf "$_vmf_dir"
    printf 'the snapshot XML could not be rewritten'
    return 1
  }
  if cmp -s "$_vmf_dir/in.xml" "$_vmf_dir/out.xml"; then
    rm -rf "$_vmf_dir"
    return 0
  fi
  if ! _vmf_why=$(vmf_xml_well_formed "$_vmf_dir/out.xml"); then
    rm -rf "$_vmf_dir"
    printf '%s' "$_vmf_why"
    return 1
  fi
  _vmf_flag=''
  [ "$(snap_current_name "$_vmf_id")" = "$_vmf_sn" ] && _vmf_flag=--current
  if ! _vmf_perr=$(run_t $virsh_cmd snapshot-create "$_vmf_id" "$_vmf_dir/out.xml" --redefine $_vmf_flag 2>&1 >/dev/null); then
    rm -rf "$_vmf_dir"
    printf '%s' "$_vmf_perr" | sed -n '$p' | cut -c1-200
    return 1
  fi
  rm -rf "$_vmf_dir"
  printf 'The snapshot disk list was repaired so the next revert can use it.'
  return 0
}

# 0 when a media drive of the running VM is on an overlay (the revert could not switch the live tray back).
vmf_live_media_overlay() {
  _vmf_t=$(mktemp 2>/dev/null) || return 1
  run $virsh_cmd dumpxml "$1" 2>/dev/null | sed 's/></>\
</g' | awk '
    /<disk[ >]/ {
      d = 1; dev = ""; f = ""; ro = 0; bs = 0
      if ($0 ~ /device=/) { s = $0; sub(/.*device=./, "", s); sub(/[\047"> ].*/, "", s); dev = s }
      if ($0 ~ /\/>[ \t]*$/) d = 0
      next
    }
    d && /<readonly/ { ro = 1 }
    d && /<backingStore[ >]/ && !/\/>[[:space:]]*$/ { bs++ }
    d && /<\/backingStore>/ { bs--; next }
    d && !bs && /<source / && /file=/ { if (f == "") { s = $0; sub(/.*file=./, "", s); sub(/[\047"].*/, "", s); f = s } }
    /<\/disk>/ {
      if ((dev == "cdrom" || dev == "floppy" || ro) && f != "") print f
      d = 0
    }
  ' > "$_vmf_t"
  while IFS= read -r _vmf_p; do
    [ -n "$_vmf_p" ] || continue
    _vmf_info=$(vmf_qemu_info "$_vmf_p" 2>/dev/null) || continue
    case "${_vmf_info#*|}" in
      '') ;;
      *) rm -f "$_vmf_t"; return 0 ;;
    esac
  done < "$_vmf_t"
  rm -f "$_vmf_t"
  return 1
}

# Eject the media of a VM (experimental `media=eject`), remembering each file in <folder>/.bosun-media-eject. A plain
# eject times out while the guest holds the tray lock, so --force is used. Prints a note for each drive.
vmf_media_eject() {
  _vmf_id=$1; _vmf_folder=$2
  VMF_MEDIA_NOTE=''
  _vmf_list=$(mktemp 2>/dev/null) || return 0
  vmf_media_sources "$_vmf_id" "$_vmf_list"
  [ -s "$_vmf_list" ] || { rm -f "$_vmf_list"; return 0; }
  $S mkdir -p "$_vmf_folder" 2>/dev/null || true
  _vmf_state=$(norm_state "$(lv_state "$_vmf_id")")
  _vmf_note=''
  : | $S tee "$_vmf_folder/.bosun-media-eject" >/dev/null 2>&1
  while IFS='|' read -r _vmf_t _vmf_p; do
    [ -n "$_vmf_t" ] || continue
    printf '%s|%s\n' "$_vmf_t" "$_vmf_p" | $S tee -a "$_vmf_folder/.bosun-media-eject" >/dev/null 2>&1
    _vmf_done=false
    if [ "$_vmf_state" = running ] || [ "$_vmf_state" = paused ]; then
      if run_t $virsh_cmd change-media "$_vmf_id" "$_vmf_t" --eject --force --live --config >/dev/null 2>&1; then
        _vmf_done=true
      fi
    fi
    if [ "$_vmf_done" != true ]; then
      if run_t $virsh_cmd change-media "$_vmf_id" "$_vmf_t" --eject --force --config >/dev/null 2>&1; then
        _vmf_done=true
      fi
    fi
    if [ "$_vmf_done" = true ]; then
      _vmf_note="$_vmf_note Ejected the CD-ROM $_vmf_p."
    else
      _vmf_note="$_vmf_note The media drive $_vmf_t could not be ejected."
    fi
  done < "$_vmf_list"
  rm -f "$_vmf_list"
  VMF_MEDIA_NOTE="$_vmf_note"
  printf '%s' "$_vmf_note"
}

# Put the media back on the files recorded by vmf_media_eject. `--live --config` when the VM is running, otherwise
# `--config`. Prints a note for each drive.
vmf_media_insert() {
  _vmf_id=$1; _vmf_folder=$2
  VMF_MEDIA_NOTE=''
  _vmf_file="$_vmf_folder/.bosun-media-eject"
  if ! $S test -s "$_vmf_file" 2>/dev/null; then $S rm -f "$_vmf_file"; return 0; fi
  _vmf_list=$(mktemp 2>/dev/null) || return 0
  $S cat "$_vmf_file" > "$_vmf_list" 2>/dev/null || { rm -f "$_vmf_list"; return 0; }
  _vmf_err=$(mktemp 2>/dev/null) || _vmf_err=''
  _vmf_state=$(norm_state "$(lv_state "$_vmf_id")")
  _vmf_overlay=false
  vmf_live_media_overlay "$_vmf_id" && _vmf_overlay=true
  _vmf_note=''
  while IFS='|' read -r _vmf_t _vmf_p; do
    [ -n "$_vmf_t" ] || continue
    _vmf_done=false
    _vmf_used=''
    _vmf_ins_err=''
    _vmf_ins_flags=''
    _vmf_upd_err=''
    _vmf_upd_flags=''
    if [ "$_vmf_state" = running ] || [ "$_vmf_state" = paused ]; then
      _vmf_ins_flags='--insert --live --config'
      if run_t $virsh_cmd change-media "$_vmf_id" "$_vmf_t" "$_vmf_p" --insert --live --config >"$_vmf_err" 2>&1; then
        _vmf_done=true; _vmf_used=insert
      else
        _vmf_ins_err=$(sed -n '$p' "$_vmf_err" 2>/dev/null | tr -d '\r' | cut -c1-200)
      fi
    fi
    if [ "$_vmf_done" != true ]; then
      _vmf_ins_flags='--insert --config'
      if run_t $virsh_cmd change-media "$_vmf_id" "$_vmf_t" "$_vmf_p" --insert --config >"$_vmf_err" 2>&1; then
        _vmf_done=true; _vmf_used=insert
      else
        _vmf_ins_err=$(sed -n '$p' "$_vmf_err" 2>/dev/null | tr -d '\r' | cut -c1-200)
      fi
    fi
    if [ "$_vmf_done" != true ] && [ "$_vmf_overlay" = true ]; then
      if [ "$_vmf_state" = running ] || [ "$_vmf_state" = paused ]; then
        _vmf_upd_flags='--update --force --live --config'
        if run_t $virsh_cmd change-media "$_vmf_id" "$_vmf_t" "$_vmf_p" --update --force --live --config >"$_vmf_err" 2>&1; then
          _vmf_done=true; _vmf_used=update
        else
          _vmf_upd_err=$(sed -n '$p' "$_vmf_err" 2>/dev/null | tr -d '\r' | cut -c1-200)
        fi
      fi
      if [ "$_vmf_done" != true ]; then
        _vmf_upd_flags='--update --force --config'
        if run_t $virsh_cmd change-media "$_vmf_id" "$_vmf_t" "$_vmf_p" --update --force --config >"$_vmf_err" 2>&1; then
          _vmf_done=true; _vmf_used=update
        else
          _vmf_upd_err=$(sed -n '$p' "$_vmf_err" 2>/dev/null | tr -d '\r' | cut -c1-200)
        fi
      fi
    fi
    if [ "$_vmf_done" = true ]; then
      if [ "$_vmf_used" = update ]; then
        _vmf_note="$_vmf_note Put the CD-ROM $_vmf_p back. The drive was on an overlay, so the media was updated with change-media $_vmf_t $_vmf_p $_vmf_upd_flags; the insert failed (change-media $_vmf_t $_vmf_p $_vmf_ins_flags): ${_vmf_ins_err:-no error text}."
      else
        _vmf_note="$_vmf_note Put the CD-ROM $_vmf_p back."
      fi
    else
      _vmf_now=$(vmf_media_current "$_vmf_id" "$_vmf_t" 2>/dev/null)
      _vmf_note="$_vmf_note The media drive $_vmf_t could not be given $_vmf_p back; it now holds ${_vmf_now:-an unknown file}; the last virsh error (change-media $_vmf_t $_vmf_p ${_vmf_upd_flags:-$_vmf_ins_flags}) was: ${_vmf_upd_err:-${_vmf_ins_err:-no error text}}."
    fi
  done < "$_vmf_list"
  rm -f "$_vmf_list"
  [ -z "$_vmf_err" ] || rm -f "$_vmf_err"
  $S rm -f "$_vmf_file"
  VMF_MEDIA_NOTE="$_vmf_note"
  printf '%s' "$_vmf_note"
}

# One sentence list with single spaces (no double space, no leading or trailing space).
vmf_sentences() {
  printf '%s' "$*" | tr '\n' ' ' | sed -e 's/  */ /g' -e 's/^ //' -e 's/ $//'
}
