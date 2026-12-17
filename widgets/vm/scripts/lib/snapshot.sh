# Virtual Machines (Linux): the libvirt snapshot helpers. Included by snapshots.sh and the snapshot-*.sh scripts after
# common.sh and libvirt_manage.sh. A snapshot is named by its libvirt name (its "id"); a VM by its UUID. Nothing here
# prompts: libvirt is reached with the same `access` (direct or `sudo -n`) as the rest of the package.
#
# Bosun marks the snapshots it creates with a `bosun: ` description prefix. Only those are ever removed by retention;
# a snapshot without the marker is never deleted automatically. The description shown to people has the prefix removed.

SNAP_BOSUN_PREFIX='bosun: '

# Mutating snapshot calls can merge or write gigabytes, so they get the script's 300 s budget rather than the 10 s
# read timeout used by `run_t`.
snap_run_t() { if have timeout; then timeout "${VM_SNAPSHOT_TIMEOUT:-300}" "$@"; else "$@"; fi; }

# a >= b for dotted versions (1 if not). awk keeps it readable and handles a missing component.
snap_version_ge() {
  awk -v a="$1" -v b="$2" 'BEGIN {
    sub(/^v/, "", a); sub(/^v/, "", b)
    n = split(a, x, "."); m = split(b, y, ".")
    for (i = 1; i <= 3; i++) {
      xv = (i <= n && x[i] ~ /^[0-9]+$/) ? x[i] + 0 : 0
      yv = (i <= m && y[i] ~ /^[0-9]+$/) ? y[i] + 0 : 0
      if (xv > yv) exit 0
      if (xv < yv) exit 1
    }
    exit 0
  }'
}

snap_libvirt_version() {
  _v=$(run $virsh_cmd --version 2>/dev/null | sed -n '1p' | tr -d '\r')
  [ -n "$_v" ] || _v=$(run libvirtd --version 2>/dev/null | sed -n 's/.*libvirtd[^0-9]*\([0-9][0-9.]*\).*/\1/p' | sed -n '1p')
  printf '%s' "$_v"
}

# 0 when this host can do the named external-snapshot operation, otherwise an ERROR line.
snap_require_external() {
  _want=$1
  _what=$2
  _ver=$(snap_libvirt_version)
  if ! snap_version_ge "$_ver" "$_want"; then
    printf 'ERROR: libvirt %s cannot %s external snapshots; it needs libvirt %s or later. Upgrade libvirt on this host.\n' "${_ver:-unknown}" "$_what" "$_want"
    return 1
  fi
  return 0
}

snap_xml() { run $virsh_cmd dumpxml --inactive "$1"; }

# One line per writable data disk: target|source|format. CD-ROMs, floppies and read-only disks are left out: libvirt
# gives a read-only drive an overlay of its own and rebases it on revert when it is snapshotted, which leaves the guest
# pointing at a qcow2 file where its installer ISO used to be.
snap_disks() {
  snap_xml "$1" | sed 's/></>\n</g' | awk '
    /<disk[ >]/ {
      indisk = 1; bs = 0; device = ""; target = ""; file = ""; fmt = ""; ro = 0
      if ($0 ~ /device=/) { s = $0; sub(/.*device=./, "", s); sub(/[\047"> ].*/, "", s); device = s }
      next
    }
    indisk && /<\/disk>/ {
      if (device == "disk" && !ro && target != "" && file != "") print target "|" file "|" fmt
      indisk = 0
      next
    }
    indisk && /<readonly/ { ro = 1; next }
    indisk && !bs && /<driver/ { if ($0 ~ /type=/) { s = $0; sub(/.*type=./, "", s); sub(/[\047"> ].*/, "", s); fmt = s } }
    # Only the own <source> of the disk counts: those inside <backingStore> name backing files, not the disk.
    indisk && /<backingStore[ >]/ && !/\/>[[:space:]]*$/ { bs++ }
    indisk && /<\/backingStore>/ { bs--; next }
    indisk && !bs && /<source/ { if (file == "" && $0 ~ /file=/) { s = $0; sub(/.*file=./, "", s); sub(/[\047"].*/, "", s); file = s } }
    indisk && !bs && /<target/ { if ($0 ~ /dev=/) { s = $0; sub(/.*dev=./, "", s); sub(/[\047"].*/, "", s); target = s } }
  '
}

# Targets of the drives that are never snapshotted (cdrom, floppy, read-only): the snapshot names each with
# `snapshot=no`, or libvirt gives the drive an external overlay and rebases it when the VM is reverted.
snap_media_targets() {
  snap_xml "$1" | sed 's/></>\n</g' | awk '
    /<disk[ >]/ {
      indisk = 1; device = ""; target = ""; ro = 0
      if ($0 ~ /device=/) { s = $0; sub(/.*device=./, "", s); sub(/[\047"> ].*/, "", s); device = s }
      next
    }
    indisk && /<\/disk>/ {
      if ((device == "cdrom" || device == "floppy" || ro) && target != "") print target
      indisk = 0
      next
    }
    indisk && /<readonly/ { ro = 1; next }
    indisk && /<target/ { if (target == "" && $0 ~ /dev=/) { s = $0; sub(/.*dev=./, "", s); sub(/[\047"].*/, "", s); target = s } }
  '
}

# target|source|format|device of the drives that are never snapshotted, from the inactive definition (or the live one
# with $2 = live). A revert of an external
# snapshot can rebase such a drive onto a new overlay (a libvirt that ignores snapshot=no on revert), so what each one
# points at before the revert is recorded and put back afterwards (see snap_media_restore).
snap_media_sources() {
  if [ "$2" = live ]; then run $virsh_cmd dumpxml "$1"; else snap_xml "$1"; fi | sed 's/></>\n</g' | awk '
    /<disk[ >]/ {
      indisk = 1; device = ""; target = ""; file = ""; fmt = ""; ro = 0; bs = 0
      if ($0 ~ /device=/) { s = $0; sub(/.*device=./, "", s); sub(/[\047"> ].*/, "", s); device = s }
      next
    }
    indisk && /<\/disk>/ {
      if ((device == "cdrom" || device == "floppy" || ro) && target != "" && file != "") print target "|" file "|" fmt "|" device
      indisk = 0
      next
    }
    indisk && /<readonly/ { ro = 1; next }
    indisk && /<driver/ && !bs { if ($0 ~ /type=/) { s = $0; sub(/.*type=./, "", s); sub(/[\047"> ].*/, "", s); fmt = s } }
    indisk && /<backingStore[ >]/ && !/\/>[[:space:]]*$/ { bs++; next }
    indisk && /<\/backingStore>/ { bs--; next }
    indisk && !bs && /<source/ { if (file == "" && $0 ~ /file=/) { s = $0; sub(/.*file=./, "", s); sub(/[\047"].*/, "", s); file = s } }
    indisk && /<target/ { if (target == "" && $0 ~ /dev=/) { s = $0; sub(/.*dev=./, "", s); sub(/[\047"].*/, "", s); target = s } }
  '
}

# Internal snapshots need a qcow2 disk; a raw disk cannot hold one. UEFI/pflash firmware and an existing external
# snapshot also force the external form: mixing internal and external snapshots on one VM is not supported by libvirt.
snap_is_uefi() {
  snap_xml "$1" | grep -Eq "<loader[^>]*type=['\"]pflash|<nvram[ >]"
}

snap_has_external() {
  _names=$(mktemp 2>/dev/null) || return 1
  if ! snap_names "$1" > "$_names"; then rm -f "$_names"; return 1; fi
  _found=1
  while IFS= read -r _n; do
    [ -n "$_n" ] || continue
    if [ "$(snap_location "$1" "$_n")" = external ]; then _found=0; break; fi
  done < "$_names"
  rm -f "$_names"
  return "$_found"
}

snap_has_internal() {
  _names=$(mktemp 2>/dev/null) || return 1
  if ! snap_names "$1" > "$_names"; then rm -f "$_names"; return 1; fi
  _found=1
  while IFS= read -r _n; do
    [ -n "$_n" ] || continue
    if [ "$(snap_location "$1" "$_n")" = internal ]; then _found=0; break; fi
  done < "$_names"
  rm -f "$_names"
  return "$_found"
}

snap_internal_ok() {
  snap_is_uefi "$1" && return 1
  snap_has_external "$1" && return 1
  _disks=$(snap_disks "$1")
  [ -n "$_disks" ] || return 1
  _bad=$(printf '%s\n' "$_disks" | awk -F'|' '$3 != "qcow2" { print; exit }')
  [ -z "$_bad" ]
}

# Snapshot names, one per line. Real virsh refuses `--tree` together with `--name` (they are mutually exclusive), so
# names and parents are read separately: this list, then snapshot-dumpxml (or snapshot-info) for each parent.
snap_names() {
  _raw=$(mktemp 2>/dev/null) || return 1
  if ! run $virsh_cmd snapshot-list --name "$1" > "$_raw" 2>/dev/null; then rm -f "$_raw"; return 1; fi
  tr -d '\r' < "$_raw" | sed '/^[[:space:]]*$/d'
  rm -f "$_raw"
}

# Snapshot names as name|parent (parent empty for a root). The order is the backend's; callers that need tree order
# (deletion, retention) build the parent map themselves, so parsing virsh's indented tree is not needed.
snap_tree() {
  _names=$(mktemp 2>/dev/null) || _names=/tmp/bosun-snapnames.$$
  if ! snap_names "$1" > "$_names"; then rm -f "$_names"; return 1; fi
  while IFS= read -r _name; do
    [ -n "$_name" ] || continue
    printf '%s|%s\n' "$_name" "$(snap_parent "$1" "$_name")"
  done < "$_names"
  rm -f "$_names"
}

# Every descendant of a snapshot, parents before children.
snap_descendants() {
  awk -F'|' -v root="$2" '
    { parent[$1] = $2; names[++n] = $1 }
    END {
      head = 1; tail = 1; q[1] = root
      while (head <= tail) {
        cur = q[head++]
        for (i = 1; i <= n; i++) if (parent[names[i]] == cur) { print names[i]; q[++tail] = names[i] }
      }
    }' "$1"
}

snap_direct_children() {
  awk -F'|' -v p="$2" '$2 == p { print $1 }' "$1"
}

snap_reverse_lines() { awk '{ a[NR] = $0 } END { for (i = NR; i >= 1; i--) print a[i] }'; }

# Can libvirt delete this snapshot alone, keeping its children? Internal snapshots reparent their children. External
# snapshots need libvirt >= 9.0 and at most one child; a mixed internal/external chain is not supported.
snap_can_delete_one() {
  _id=$1; _name=$2; _tree=$3
  _loc=$(snap_location "$_id" "$_name")
  _children=$(snap_direct_children "$_tree" "$_name")
  [ -n "$_children" ] || return 0
  if [ "$_loc" = external ]; then
    snap_version_ge "$(snap_libvirt_version)" 9.0 || return 1
    [ "$(printf '%s\n' "$_children" | sed '/^$/d' | wc -l | tr -d ' ')" -le 1 ] || return 1
  fi
  while IFS= read -r _c; do
    [ -n "$_c" ] || continue
    [ "$(snap_location "$_id" "$_c")" = "$_loc" ] || return 1
  done <<EOF
$_children
EOF
  return 0
}

snap_info_field() {
  run $virsh_cmd snapshot-info "$1" "$2" 2>/dev/null | sed -n "s/^$3:[[:space:]]*//p" | sed -n '1p' | tr -d '\r'
}

snap_dumpxml() { run $virsh_cmd snapshot-dumpxml "$1" "$2" 2>/dev/null; }

snap_dump_field() {
  snap_dumpxml "$1" "$2" | sed -n "s:.*<$3>\(.*\)</$3>.*:\1:p" | sed -n '1p'
}

snap_parent() {
  # Real virsh writes <parent>, <name> and </parent> on separate lines. The awk state also handles a compact parent and
  # never mistakes the snapshot's own top-level <name> for the parent when both are on one line.
  _p=$(snap_dumpxml "$1" "$2" | awk '
    {
      if (!in_parent && /<parent>/) {
        in_parent = 1
        line = $0
        sub(/^.*<parent>/, "", line)
        if (line ~ /<name>/) {
          sub(/^.*<name>/, "", line)
          sub(/<\/name>.*$/, "", line)
          print line
          exit
        }
      } else if (in_parent && /<name>/) {
        line = $0
        sub(/^.*<name>/, "", line)
        sub(/<\/name>.*$/, "", line)
        print line
        exit
      }
      if (in_parent && /<\/parent>/) exit
    }')
  [ -n "$_p" ] || _p=$(snap_info_field "$1" "$2" Parent)
  case "$_p" in ''|--) _p='' ;; esac
  printf '%s' "$_p"
}

snap_created_epoch() { snap_dump_field "$1" "$2" creationTime; }

snap_iso_from_epoch() {
  _e=$1
  case "$_e" in ''|*[!0-9]*) printf ''; return ;; esac
  _d=$(date -u -d "@$_e" +%Y-%m-%dT%H:%M:%SZ 2>/dev/null) \
    || _d=$(date -u -r "$_e" +%Y-%m-%dT%H:%M:%SZ 2>/dev/null) \
    || _d=''
  printf '%s' "$_d"
}

snap_is_current() {
  case "$(snap_info_field "$1" "$2" Current)" in yes|Yes|true) return 0 ;; esac
  return 1
}

snap_location() {
  _l=$(snap_info_field "$1" "$2" Location)
  case "$_l" in internal|external) printf '%s' "$_l" ;; *) printf 'unknown' ;; esac
}

snap_has_memory() {
  _x=$(snap_dumpxml "$1" "$2")
  case "$_x" in
    *"<memory snapshot='no'"*|*'<memory snapshot="no"'*) return 1 ;;
    *'<memory '*) return 0 ;;
  esac
  return 1
}

snap_state_at() {
  case "$(snap_info_field "$1" "$2" State)" in
    running) printf 'running' ;;
    paused|pmsuspended) printf 'paused' ;;
    shutoff|"shut off") printf 'off' ;;
    disk-snapshot) printf 'disk only (running)' ;;
    *) printf 'unknown' ;;
  esac
}

# libvirt refuses to revert a disk-snapshot state, whether the VM is running or off. Mark those rows so the UI can hide
# Revert and snapshot-revert.sh can explain why instead of passing libvirt's raw error through.
snap_revertible() {
  [ "$(snap_info_field "$1" "$2" State)" != disk-snapshot ]
}

snap_description() { snap_dump_field "$1" "$2" description; }

snap_is_bosun() {
  case "$(snap_description "$1" "$2")" in
    "$SNAP_BOSUN_PREFIX"*|'bosun:') return 0 ;;
  esac
  return 1
}

snap_user_description() {
  _d=$(snap_description "$1" "$2")
  case "$_d" in
    "$SNAP_BOSUN_PREFIX"*) _d=${_d#"$SNAP_BOSUN_PREFIX"} ;;
    'bosun:') _d='' ;;
  esac
  printf '%s' "$_d"
}

# The description to store, with the marker that makes a snapshot Bosun's own.
snap_marker_description() {
  case "$1" in
    '') printf '%s' 'bosun: ' ;;
    "$SNAP_BOSUN_PREFIX"*) printf '%s' "$1" ;;
    'bosun:'*) printf 'bosun: %s' "${1#bosun:}" ;;
    *) printf 'bosun: %s' "$1" ;;
  esac
}

# XML text escaping for a description or name put back into snapshot-dumpxml.
snap_xml_escape() {
  printf '%s' "$1" | sed 's/&/\&amp;/g; s/</\&lt;/g; s/>/\&gt;/g; s/"/\&quot;/g'
}

# The size of an external snapshot's disk, in GB, when the file is readable; null otherwise.
snap_size_gb() {
  [ "$(snap_location "$1" "$2")" = external ] || { printf 'null'; return; }
  _f=$(snap_dumpxml "$1" "$2" | sed 's/></>\n</g' | sed -n "s/.*<source file='\([^']*\)'.*/\1/p" | sed -n '1p')
  [ -n "$_f" ] || { printf 'null'; return; }
  _sz=$($S stat -c %s "$_f" 2>/dev/null | tr -d ' ')
  case "$_sz" in ''|*[!0-9]*) printf 'null' ;; *) awk -v b="$_sz" 'BEGIN { printf "%.1f", b / 1073741824 }' ;; esac
}

# "count|current" for one domain, one snapshot-list call plus snapshot-current only when there is a snapshot.
snap_count_current() {
  _names=$(run $virsh_cmd snapshot-list --name "$1" 2>/dev/null | sed '/^[[:space:]]*$/d')
  _n=0
  [ -n "$_names" ] && _n=$(printf '%s\n' "$_names" | wc -l | tr -d ' ')
  _cur=''
  if [ "$_n" -gt 0 ]; then
    _cur=$(run $virsh_cmd snapshot-current --name "$1" 2>/dev/null | sed -n '1p' | tr -d '\r')
  fi
  printf '%s|%s' "$_n" "$_cur"
}

# One snapshot row. Uses the caller's `rows` accumulator.
snap_row() {
  _b=$1; _vid=$2; _vname=$3; _vstate=$4; _sname=$5
  _desc=$(snap_user_description "$_vid" "$_sname")
  _epoch=$(snap_created_epoch "$_vid" "$_sname")
  _created=$(snap_iso_from_epoch "$_epoch")
  _parent=$(snap_parent "$_vid" "$_sname")
  _is_current=false; snap_is_current "$_vid" "$_sname" && _is_current=true
  _mem=false; snap_has_memory "$_vid" "$_sname" && _mem=true
  _state=$(snap_state_at "$_vid" "$_sname")
  _kind=$(snap_location "$_vid" "$_sname")
  _size=$(snap_size_gb "$_vid" "$_sname")
  _bosun=false; snap_is_bosun "$_vid" "$_sname" && _bosun=true
  _revertible=false; snap_revertible "$_vid" "$_sname" && _revertible=true
  _cur_text=''; [ "$_is_current" = true ] && _cur_text=current
  _mem_text=''; [ "$_mem" = true ] && _mem_text=memory
  _bosun_text=''; [ "$_bosun" = true ] && _bosun_text=Bosun
  _revert_text='Yes'
  [ "$_revertible" = true ] || _revert_text='No: disk-only snapshot of a running VM'
  _created_json=null
  [ -n "$_created" ] && _created_json="\"$(esc "$_created")\""
  row="{\"backend\":\"$_b\",\"access\":\"$(esc "$access")\",\"vm_id\":\"$(esc "$_vid")\",\"vm_name\":\"$(esc "$_vname")\",\"vm_state\":\"$(esc "$_vstate")\",\"name\":\"$(esc "$_sname")\",\"id\":\"$(esc "$_sname")\",\"description\":\"$(esc "$_desc")\",\"created_at\":$_created_json,\"parent\":\"$(esc "$_parent")\",\"is_current\":$_is_current,\"has_memory\":$_mem,\"state\":\"$_state\",\"kind\":\"$_kind\",\"size_gb\":$_size,\"created_by_bosun\":$_bosun,\"revertible\":$_revertible,\"revert_text\":\"$_revert_text\",\"current_text\":\"$_cur_text\",\"memory_text\":\"$_mem_text\",\"created_by_text\":\"$_bosun_text\",\"checkpoint_type\":null,\"auto_checkpoints\":null}"
  rows="${rows}${rows:+,}$row"
}

# The metadata of one VM and its rows. Uses the caller's `rows` and `vms` accumulators and sets `vm_meta`.
snap_list_vm() {
  _b=$1; _vid=$2; _vname=$3; _vstate=$4
  _count=0; _current=''
  _tree=$(mktemp 2>/dev/null) || _tree=/tmp/bosun-snaptree.$$
  snap_tree "$_vid" > "$_tree"
  while IFS='|' read -r _sname _sparent; do
    [ -n "$_sname" ] || continue
    _count=$((_count + 1))
    snap_is_current "$_vid" "$_sname" && _current=$_sname
    snap_row "$_b" "$_vid" "$_vname" "$_vstate" "$_sname"
  done < "$_tree"
  rm -f "$_tree"
  _cur_json=null
  [ -n "$_current" ] && _cur_json="\"$(esc "$_current")\""
  vm_meta="{\"backend\":\"$_b\",\"id\":\"$(esc "$_vid")\",\"name\":\"$(esc "$_vname")\",\"state\":\"$(esc "$_vstate")\",\"snapshot_count\":$_count,\"current_snapshot\":$_cur_json,\"checkpoint_type\":null,\"auto_checkpoints\":null}"
  vms="${vms}${vms:+,}$vm_meta"
}

# The overlay a snapshot writes next to a disk: <vdiskname>.<snapshot>.qcow2 (the disk's own .qcow2 extension is not
# repeated), so a disk vdisk1.qcow2 gets vdisk1.<snapshot>.qcow2, as Unraid's VM Manager names them too.
snap_overlay_base() {
  _base=$(basename "$1")
  case "$_base" in *.qcow2) _base=${_base%.qcow2} ;; esac
  printf '%s' "$_base"
}

snap_overlay_path() {
  _dir=$(dirname "$1")
  _safe=$(printf '%s' "$2" | tr -c 'A-Za-z0-9._-' '_')
  printf '%s/%s.%s.qcow2' "$_dir" "$(snap_overlay_base "$1")" "$_safe"
}

snap_mem_path() {
  _dir=$(dirname "$1")
  _safe=$(printf '%s' "$2" | tr -c 'A-Za-z0-9._-' '_')
  printf '%s/%s.%s.mem' "$_dir" "$(snap_overlay_base "$1")" "$_safe"
}

# The memory file a snapshot records, if it has one.
snap_memory_file() {
  snap_dumpxml "$1" "$2" | sed 's/></>\n</g' | sed -n "s/.*<memory [^>]*file='\([^']*\)'.*/\1/p" | sed -n '1p'
}

# On Unraid libvirt leaves an overlay root:root 0600: Unraid's own VM Manager (root) can read it, the `users` group
# cannot. Unraid's disks are root:users 0660, so the files a snapshot or a revert created get the same owner and mode.
# $1 is a list of files, one per line; a host that is not Unraid is left alone.
snap_fix_overlay_owner() {
  lv_unraid || return 0
  while IFS= read -r _f; do
    [ -n "$_f" ] || continue
    $S chown root:users "$_f" 2>/dev/null || true
    $S chmod 0660 "$_f" 2>/dev/null || true
  done <<EOF
$1
EOF
}

# 0 when the XML document is well formed. Uses xmllint when it is installed, otherwise a tag-stack check, because a
# rewrite that only replaces the opening line of a multi-line element leaves a stray closing tag that libvirt reports
# as an unhelpful "----------^" line.
snap_xml_well_formed() {
  if have xmllint; then
    if xmllint --noout "$1" 2>/dev/null; then return 0; fi
    printf '%s' "$(xmllint --noout "$1" 2>&1 | sed -n '1p')"
    return 1
  fi
  _bad=$(awk '
    {
      line = $0
      while (match(line, /<\/?[A-Za-z][^>]*>/)) {
        tag = substr(line, RSTART, RLENGTH); line = substr(line, RSTART + RLENGTH)
        if (tag ~ /^<\//) {
          name = tag; sub(/^<\//, "", name); sub(/>.*/, "", name)
          if (n == 0 || stack[n] != name) { print "unexpected " tag; exit 1 }
          n--
        } else if (tag !~ /\/>$/) {
          name = tag; sub(/^</, "", name); sub(/[ \t>].*/, "", name); stack[++n] = name
        }
      }
    }
    END { if (n != 0) { print "unclosed <" stack[n] ">"; exit 1 } }
  ' "$1" 2>/dev/null) || { printf 'the rewritten XML is not well formed (%s)' "${_bad:-unbalanced tags}"; return 1; }
  return 0
}

# The whole <disk> element of every drive that is never snapshotted, one file per target in the folder $2
# (`<target>.xml`), as the definition has it now. `virsh update-device --live` takes exactly this element after a
# revert rebased the drive onto a new overlay.
snap_media_blocks() {
  _id=$1; _dir=$2
  snap_xml "$_id" | sed 's/></>\n</g' | awk -v dir="$_dir" '
    /<disk[ >]/ {
      d = 1; n = 0; tgt = ""; ro = 0; dev = ""
      if ($0 ~ /device=/) { s = $0; sub(/.*device=./, "", s); sub(/[\047"> ].*/, "", s); dev = s }
    }
    d {
      n++; line[n] = $0
      if (/<readonly/) ro = 1
      if (/<target/ && tgt == "" && /dev=/) { s = $0; sub(/.*dev=./, "", s); sub(/[\047"].*/, "", s); tgt = s }
      if (/<\/disk>/) {
        if ((dev == "cdrom" || dev == "floppy" || ro) && tgt != "") {
          f = dir "/" tgt ".xml"
          printf "" > f
          for (i = 1; i <= n; i++) print line[i] > f
          close(f)
        }
        d = 0
      }
      next
    }
  '
}

# Rewrite the disk list of a snapshot XML ($1 -> $2): every media target named in $3 becomes the self-closing
# `<disk name='<target>' snapshot='no'/>`, whether the entry libvirt wrote is self-closing or a multi-line element with
# <driver>/<source> children (which libvirt writes after a revert). Everything else is copied unchanged.
snap_media_metadata_rewrite() {
  awk -v targets="$3" '
    BEGIN { while ((getline t < targets) > 0) media[t] = 1 }
    /^[ \t]*<disks>/ { in_disks = 1; print; next }
    /^[ \t]*<\/disks>/ { in_disks = 0; print; next }
    in_disks && /^[ \t]*<disk[ >]/ {
      l = $0; s = l
      if (s ~ /name=/) { sub(/.*name=./, "", s); sub(/[\047"].*/, "", s) } else s = ""
      if (s != "" && (s in media)) {
        print "    <disk name=\047" s "\047 snapshot=\047no\047/>"
        if (l !~ /\/>[[:space:]]*$/) skip = 1
        next
      }
      print; next
    }
    skip { if (/<\/disk>/) skip = 0; next }
    { print }
  ' "$1" > "$2"
}

# Put the media entries of one snapshot's own disk list back to snapshot='no'. A revert of an external memory snapshot
# makes libvirt rewrite that list with an external overlay for every drive, cdrom included, so the next revert would
# give the drive a new overlay again. Prints the reason on failure (status 1).
snap_media_snapshot_reset() {
  _id=$1; _sn=$2; _targets=$3
  [ -s "$_targets" ] || return 0
  _dir=$(mktemp -d 2>/dev/null) || return 0
  snap_dumpxml "$_id" "$_sn" | sed 's/></>\n</g' > "$_dir/in.xml"
  [ -s "$_dir/in.xml" ] || { rm -rf "$_dir"; return 0; }
  _t=$(mktemp 2>/dev/null) || { rm -rf "$_dir"; return 0; }
  cut -d'|' -f1 "$_targets" > "$_t" 2>/dev/null || : > "$_t"
  snap_media_metadata_rewrite "$_dir/in.xml" "$_dir/out.xml" "$_t" || { rm -f "$_t"; rm -rf "$_dir"; return 0; }
  if cmp -s "$_dir/in.xml" "$_dir/out.xml"; then rm -f "$_t"; rm -rf "$_dir"; return 0; fi
  if ! _why=$(snap_xml_well_formed "$_dir/out.xml"); then rm -f "$_t"; rm -rf "$_dir"; printf '%s' "$_why"; return 1; fi
  _flag=''
  [ "$(snap_current_name "$_id")" = "$_sn" ] && _flag=--current
  if ! _perr=$(run_t $virsh_cmd snapshot-create "$_id" "$_dir/out.xml" --redefine $_flag 2>&1 >/dev/null); then
    rm -f "$_t"; rm -rf "$_dir"; printf '%s' "$_perr"; return 1
  fi
  rm -f "$_t"; rm -rf "$_dir"
  return 0
}

# Put every cdrom/floppy/read-only drive back on the file it had before the revert. $2 is `target|source|format` captured
# before the revert (see snap_media_sources): a drive whose source changed (a libvirt that rebases the drive onto a new
# overlay on revert) gets its own source back, the driver type it had, and no <backingStore>. The definition is written
# again, a running domain's live device is updated from the element captured in $4, the snapshot's own disk list is put
# back to snapshot='no', and the overlay the revert made is removed when nothing names it any more and qemu-img shows it
# is backed by the drive's own source. Prints a short note on success, the reason on failure (status 1).
snap_media_restore() {
  _id=$1; _want=$2; _sn=$3; _blocks=$4
  [ -s "$_want" ] || return 0
  _now=$(mktemp 2>/dev/null) || return 0
  snap_media_sources "$_id" > "$_now" 2>/dev/null || { rm -f "$_now"; return 0; }
  _nowlive=''
  case "$(norm_state "$(lv_state "$_id")")" in
    running|paused)
      _nowlive=$(mktemp 2>/dev/null) || _nowlive=''
      [ -n "$_nowlive" ] && { snap_media_sources "$_id" live > "$_nowlive" 2>/dev/null || : > "$_nowlive"; }
      ;;
  esac
  _fix=$(mktemp 2>/dev/null) || { rm -f "$_now" "$_nowlive"; return 0; }
  # The persistent definition and the live device can disagree after a revert: a drive is repaired when either one
  # moved off the file it had before.
  awk -F'|' 'NR == FNR { src[$1] = $2; fmt[$1] = $3; dev[$1] = $4; next }
    ($1 in src) && ($2 != src[$1] || $3 != fmt[$1]) { print $1 "|" src[$1] "|" fmt[$1] "|" $2 "|" dev[$1] }' "$_want" "$_now" ${_nowlive:+"$_nowlive"} 2>/dev/null | sort -u > "$_fix"
  rm -f "$_now" "$_nowlive"
  if [ ! -s "$_fix" ]; then rm -f "$_fix"; return 0; fi
  _rdir=$(mktemp -d 2>/dev/null) || { rm -f "$_fix"; return 0; }
  snap_xml "$_id" | sed 's/></>\n</g' > "$_rdir/in.xml" || { rm -rf "$_rdir"; rm -f "$_fix"; return 0; }
  awk -v fixes="$_fix" '
    BEGIN {
      while ((getline l < fixes) > 0) {
        n = split(l, a, "|")
        want[a[1]] = a[2]; wfmt[a[1]] = (a[3] == "" ? "raw" : a[3])
      }
    }
    /<disk[ >]/ { d = 1; nd = 0; tgt = "" }
    d {
      nd++; line[nd] = $0
      if (/<target/ && tgt == "" && /dev=/) { s = $0; sub(/.*dev=./, "", s); sub(/[\047"].*/, "", s); tgt = s }
      if (/<\/disk>/) { flush(); d = 0 }
      next
    }
    { print }
    function flush(   i, l, bs) {
      bs = 0
      for (i = 1; i <= nd; i++) {
        l = line[i]
        if (!(tgt in want)) { print l; continue }
        if (l ~ /<backingStore[ >]/ && l !~ /\/>[[:space:]]*$/) { bs++; continue }
        if (l ~ /<\/backingStore>/) { if (bs > 0) bs--; continue }
        if (bs > 0) continue
        if (l ~ /<backingStore[^>]*\/>/) continue
        if (l ~ /<source/ && l ~ /file=/) { print "      <source file=\047" want[tgt] "\047/>"; continue }
        if (l ~ /<driver/) {
          if (l ~ /type=/) sub(/type=.[^\047"]*./, "type=\047" wfmt[tgt] "\047", l)
          else sub(/\/>[[:space:]]*$/, " type=\047" wfmt[tgt] "\047/>", l)
        }
        print l
      }
    }
  ' "$_rdir/in.xml" > "$_rdir/out.xml" || { rm -rf "$_rdir"; rm -f "$_fix"; printf 'could not rewrite the VM definition'; return 1; }
  _removed=0
  _live_fail=''
  _snnote=''
  if ! cmp -s "$_rdir/in.xml" "$_rdir/out.xml"; then
    if ! _why=$(snap_xml_well_formed "$_rdir/out.xml"); then
      rm -rf "$_rdir"; rm -f "$_fix"
      printf '%s' "$_why"
      return 1
    fi
    if ! _perr=$(run_t $virsh_cmd define "$_rdir/out.xml" 2>&1 >/dev/null); then
      rm -rf "$_rdir"; rm -f "$_fix"
      printf '%s' "$_perr"
      return 1
    fi
  fi
  # A running domain keeps the live device on the overlay until it is told about the new source. Removable media is
  # changed with change-media (libvirt keeps the disk's own driver); another read-only disk falls back to update-device.
  case "$(norm_state "$(lv_state "$_id")")" in
    running|paused)
      while IFS='|' read -r _t _src _fmt _stray _dev; do
        [ -n "$_t" ] || continue
        case "$_dev" in
          cdrom|floppy)
            if run_t $virsh_cmd change-media "$_id" "$_t" "$_src" --update --live --config >/dev/null 2>&1; then continue; fi
            # The definition is already right; ask for the config alone so the persistent entry is not left behind.
            run_t $virsh_cmd change-media "$_id" "$_t" "$_src" --update --config >/dev/null 2>&1 || true
            ;;
          *)
            [ -f "$_blocks/$_t.xml" ] && run_t $virsh_cmd update-device "$_id" "$_blocks/$_t.xml" --live >/dev/null 2>&1 && continue
            ;;
        esac
        _live_fail="$_live_fail $_t"
      done < "$_fix"
      ;;
  esac
  # libvirt rewrote the snapshot's own disk list on the revert: put the media drives back to snapshot='no'.
  if ! _serr=$(snap_media_snapshot_reset "$_id" "$_sn" "$_want"); then
    _snnote=" The snapshot's disk list could not be put back (${_serr:-no reason given})."
  fi
  # A file still named by the domain or by a snapshot is never removed.
  _refs=$(mktemp 2>/dev/null) || _refs=''
  if [ -n "$_refs" ]; then
    { snap_xml "$_id"; snap_names "$_id" 2>/dev/null | while IFS= read -r _n; do [ -n "$_n" ] && snap_dumpxml "$_id" "$_n" 2>/dev/null; done; } > "$_refs" 2>/dev/null
  fi
  while IFS='|' read -r _t _src _fmt _stray _dev; do
    [ -n "$_stray" ] || continue
    [ "$_stray" != "$_src" ] || continue
    # The live device still names it when the media change failed; removing the file would pull it out from under qemu.
    case " $_live_fail " in *" $_t "*) continue ;; esac
    [ -z "$_refs" ] || ! grep -Fq "$_stray" "$_refs" 2>/dev/null || continue
    $S test -f "$_stray" 2>/dev/null || continue
    have qemu-img || continue
    $S qemu-img info -U "$_stray" 2>/dev/null | grep -q '^file format: qcow2' || continue
    # Only a root-owned overlay (libvirt makes them) backed by the drive's own file is the one this revert made.
    [ "$($S stat -c %u "$_stray" 2>/dev/null)" = 0 ] || continue
    if snap_file_in_chain "$_src" "$_stray"; then
      $S rm -f "$_stray" 2>/dev/null && _removed=$((_removed + 1))
    fi
  done < "$_fix"
  [ -z "$_refs" ] || rm -f "$_refs"
  rm -rf "$_rdir"; rm -f "$_fix"
  _out=''
  if [ "$_removed" -gt 0 ]; then
    if [ "$_removed" -eq 1 ]; then _out='Removed the stray overlay the revert made.'; else _out="Removed $_removed stray overlays the revert made."; fi
  fi
  if [ -n "$_live_fail" ]; then
    _s="The live device of${_live_fail} could not be changed; the definition was updated."
    if [ -n "$_out" ]; then _out="$_out $_s"; else _out=$_s; fi
  fi
  if [ -n "$_snnote" ]; then
    if [ -n "$_out" ]; then _out="$_out $_snnote"; else _out=$_snnote; fi
  fi
  [ -z "$_out" ] || printf '%s' "$_out"
  return 0
}

# libvirt names the overlay a revert creates `<disk>.<timestamp>` (no extension, and a second revert appends another
# timestamp). Give it a flat, stable name again: `<disk>.<snapshot>.qcow2`, or the next free `<disk>.<snapshot>.<n>.qcow2`
# when the snapshot's own overlay already has the first name. A shut-off VM's file is renamed; a running VM gets the new
# name as a hard link and the definition is pointed at it, because its qemu has the file open and libvirt cannot change
# the source of a writable disk live, so both names stay valid until it restarts. $3 is the writable disk sources
# captured before the revert; $4 is `live` for a running/paused VM. On any failure the files are put back. Prints
# `old|new|how` per file; returns 1 with a reason when the definition could not be written.
snap_rename_revert_overlays() {
  _id=$1; _sn=$2; _before=$3; _live=${4:-}
  _now=$(mktemp 2>/dev/null) || return 0
  snap_disks "$_id" > "$_now" 2>/dev/null || { rm -f "$_now"; return 0; }
  _safe=$(printf '%s' "$_sn" | tr -c 'A-Za-z0-9._-' '_')
  _plan=''
  while IFS='|' read -r _t _f _fmt; do
    [ -n "$_f" ] || continue
    if [ -s "$_before" ] && grep -Fxq -- "$_f" "$_before" 2>/dev/null; then continue; fi
    _b=${_f##*/}
    case "$_b" in *.qcow2) continue ;; esac
    case "$_b" in *.[0-9]*) ;; *) continue ;; esac
    # The disk's own base image names it (`vdisk1.qcow2`), whatever timestamps and snapshot names libvirt appended.
    _stem=''
    _bottom=$($S qemu-img info --backing-chain -U "$_f" 2>/dev/null | sed -n 's/^image: //p' | sed 's/\r$//' | tail -n 1)
    case "$_bottom" in
      *.qcow2) _stem=${_bottom##*/}; _stem=${_stem%.qcow2} ;;
    esac
    if [ -z "$_stem" ] || [ "$_stem" = "$_b" ]; then
      _stem=$_b
      case "$_stem" in *.qcow2) _stem=${_stem%.qcow2} ;; esac
      while :; do case "$_stem" in *.[0-9]*) _stem=${_stem%.*} ;; *) break ;; esac; done
      case "$_stem" in *."$_safe") _stem=${_stem%."$_safe"} ;; esac
    fi
    [ -n "$_stem" ] || continue
    _dirn=$(dirname "$_f")
    _new="$_dirn/$_stem.$_safe.qcow2"
    if [ -e "$_new" ] && [ "$_new" != "$_f" ]; then
      _n=2
      while [ -e "$_dirn/$_stem.$_safe.$_n.qcow2" ] && [ "$_n" -lt 100 ]; do _n=$((_n + 1)); done
      _new="$_dirn/$_stem.$_safe.$_n.qcow2"
    fi
    [ "$_new" = "$_f" ] && continue
    [ -e "$_new" ] && continue
    _plan="$_plan$_t|$_f|$_new
"
  done < "$_now"
  rm -f "$_now"
  [ -n "$_plan" ] || return 0
  _dir=$(mktemp -d 2>/dev/null) || return 0
  : > "$_dir/moved"
  _ok=true
  while IFS='|' read -r _t _old _new; do
    [ -n "$_old" ] || continue
    if [ "$_live" = live ]; then
      # A hard link, not a rename: the running qemu keeps using the old path, which still resolves to the same file.
      if $S ln -- "$_old" "$_new" 2>/dev/null; then printf '%s|%s|link\n' "$_old" "$_new" >> "$_dir/moved"; else _ok=false; break; fi
    else
      if $S mv -- "$_old" "$_new" 2>/dev/null; then printf '%s|%s|move\n' "$_old" "$_new" >> "$_dir/moved"; else _ok=false; break; fi
    fi
  done <<EOF
$_plan
EOF
  if [ "$_ok" = true ]; then
    snap_xml "$_id" | sed 's/></>\
</g' > "$_dir/in.xml"
    awk -v plan="$_dir/moved" '
      BEGIN { while ((getline l < plan) > 0) { n = index(l, "|"); rest = substr(l, n + 1); m = index(rest, "|"); from[substr(l, 1, n - 1)] = substr(rest, 1, m - 1) } }
      { l = $0
        if (l ~ /<source / && l ~ /file=/) {
          s = l; sub(/.*file=./, "", s); sub(/[\047"].*/, "", s)
          if (s in from) sub(/file=.[^\047"]*./, "file=\047" from[s] "\047", l)
        }
        print l }
    ' "$_dir/in.xml" > "$_dir/out.xml" || _ok=false
    if [ "$_ok" = true ] && ! cmp -s "$_dir/in.xml" "$_dir/out.xml"; then
      if ! _perr=$(run_t $virsh_cmd define "$_dir/out.xml" 2>&1 >/dev/null); then
        _ok=false
        printf '%s' "$_perr" | sed -n '$p' | cut -c1-200 > "$_dir/why"
      fi
    fi
  fi
  if [ "$_ok" != true ]; then
    while IFS='|' read -r _old _new _how; do
      [ -n "$_old" ] || continue
      case "$_how" in
        link) $S rm -f "$_new" 2>/dev/null || true ;;
        *) $S mv -- "$_new" "$_old" 2>/dev/null || true ;;
      esac
    done < "$_dir/moved"
    cat "$_dir/why" 2>/dev/null
    rm -rf "$_dir"
    return 1
  fi
  # The snapshot's own <disks> list names the overlay the revert made; point it at the new name too, so the next
  # revert finds its source. Best effort: the files are already renamed and the definition is right.
  _names=$(mktemp 2>/dev/null) || _names=''
  if [ -n "$_names" ] && snap_names "$_id" > "$_names" 2>/dev/null; then
    while IFS= read -r _sn2; do
      [ -n "$_sn2" ] || continue
      _sx=$(mktemp 2>/dev/null) || continue
      _so=$(mktemp 2>/dev/null) || { rm -f "$_sx"; continue; }
      if ! snap_dumpxml "$_id" "$_sn2" > "$_sx" 2>/dev/null; then rm -f "$_sx" "$_so"; continue; fi
      cp "$_sx" "$_so" 2>/dev/null || { rm -f "$_sx" "$_so"; continue; }
      while IFS='|' read -r _old _new _how; do
        [ -n "$_old" ] || continue
        awk -v o="$_old" -v n="$_new" '{ while ((i = index($0, o)) > 0) $0 = substr($0, 1, i - 1) n substr($0, i + length(o)); print }' \
          "$_sx" > "$_sx.tmp" 2>/dev/null && mv "$_sx.tmp" "$_sx"
      done < "$_dir/moved"
      if ! cmp -s "$_so" "$_sx"; then
        _flag=''
        [ "$(snap_current_name "$_id")" = "$_sn2" ] && _flag=--current
        run_t $virsh_cmd snapshot-create "$_id" "$_sx" --redefine $_flag >/dev/null 2>&1 || true
      fi
      rm -f "$_sx" "$_so"
    done < "$_names"
  fi
  [ -z "$_names" ] || rm -f "$_names"
  cat "$_dir/moved"
  if [ "$_live" != live ]; then
    while IFS='|' read -r _old _new _how; do
      [ "$_how" = move ] || continue
      _dn=$(dirname "$_new"); _bn=${_new##*/}; _stem=${_bn%%.*}
      for _sib in "$_dn/$_stem".[0-9]*; do
        [ -f "$_sib" ] || continue
        [ "$_sib" = "$_new" ] && continue
        [ "$($S stat -c %d:%i "$_sib" 2>/dev/null)" = "$($S stat -c %d:%i "$_new" 2>/dev/null)" ] || continue
        $S rm -f "$_sib" 2>/dev/null || true
      done
    done < "$_dir/moved"
  fi
  rm -rf "$_dir"
  return 0
}

# Overlays a revert replaced. A writable disk source that was active before the revert, is no longer part of the current
# chain, is not named by any snapshot, and is a root-owned qcow2 file (what libvirt makes) is removed: nothing can read
# it any more. The base image and a file a snapshot still uses are never touched. Prints a sentence when it removed
# something.
snap_drop_stale_overlays() {
  _id=$1; _before=$2
  [ -s "$_before" ] || return 0
  _chain=$(mktemp 2>/dev/null) || return 0
  _refs=$(mktemp 2>/dev/null) || { rm -f "$_chain"; return 0; }
  snap_domain_disk_files "$_id" 2>/dev/null | while IFS= read -r _f; do
    [ -n "$_f" ] || continue
    $S qemu-img info --backing-chain -U "$_f" 2>/dev/null | sed -n 's/^image: //p' | sed 's/\r$//'
  done | sort -u > "$_chain"
  { snap_xml "$_id"; snap_names "$_id" 2>/dev/null | while IFS= read -r _n; do [ -n "$_n" ] && snap_dumpxml "$_id" "$_n" 2>/dev/null; done; } > "$_refs" 2>/dev/null
  _n=0
  while IFS= read -r _f; do
    [ -n "$_f" ] || continue
    $S test -f "$_f" 2>/dev/null || continue
    grep -Fxq -- "$_f" "$_chain" 2>/dev/null && continue
    grep -Fq -- "$_f" "$_refs" 2>/dev/null && continue
    $S qemu-img info -U "$_f" 2>/dev/null | grep -q '^file format: qcow2' || continue
    [ "$($S stat -c %u "$_f" 2>/dev/null)" = 0 ] || continue
    $S rm -f "$_f" 2>/dev/null && _n=$((_n + 1))
  done < "$_before"
  rm -f "$_chain" "$_refs"
  if [ "$_n" -eq 1 ]; then printf 'Removed 1 stale overlay file.';
  elif [ "$_n" -gt 1 ]; then printf 'Removed %s stale overlay files.' "$_n"; fi
}

# Disk source files named by one snapshot's <disks> block. The snapshot XML also contains the saved domain XML, so only
# the <disks> section is read; the saved domain's active source is not a snapshot file.
snap_snapshot_disk_files() {
  snap_dumpxml "$1" "$2" | sed 's/></>\n</g' | awk '
    /<disks>/ { in_disks = 1; next }
    in_disks && /<\/disks>/ { in_disks = 0; next }
    in_disks { print }
  ' | sed -n -e "s/.*<source[^>]*file='\([^']*\)'.*/\1/p" -e 's/.*<source[^>]*file="\([^"]*\)".*/\1/p'
}

# The state a snapshot reverts to is the saved <domain> in its XML, not the <disks> overlay created at snapshot time.
# That overlay holds changes made after the snapshot and libvirt may discard it when the VM is reverted away.
snap_saved_domain_disk_files() {
  snap_dumpxml "$1" "$2" | sed 's/></>\n</g' | awk '
    /<domain[ >]/ { in_domain = 1 }
    in_domain { print }
    in_domain && /<\/domain>/ { exit }
  ' | sed -n -e "s/.*<source[^>]*file='\([^']*\)'.*/\1/p" -e 's/.*<source[^>]*file="\([^"]*\)".*/\1/p'
}

snap_domain_disk_files() { snap_disks "$1" | awk -F'|' '$2 != "" { print $2 }'; }

snap_current_name() {
  _cur=$(run $virsh_cmd snapshot-current --name "$1" 2>/dev/null | sed -n '1p' | tr -d '\r')
  if [ -z "$_cur" ]; then
    _names=$(mktemp 2>/dev/null) || return 0
    if snap_names "$1" > "$_names"; then
      while IFS= read -r _n; do
        [ -n "$_n" ] || continue
        if snap_is_current "$1" "$_n"; then _cur=$_n; break; fi
      done < "$_names"
    fi
    rm -f "$_names"
  fi
  printf '%s' "$_cur"
}

snap_is_ancestor() {
  _anc=$2; _tree=$3
  _cur=$(snap_current_name "$1")
  [ -n "$_cur" ] || return 1
  snap_descendants "$_tree" "$_anc" | grep -Fxq -- "$_cur"
}

# Is needle the top file or anywhere in top's backing chain? Used only for a safety check; a missing qemu-img is caught by
# snap_verify_current_chains, which refuses the operation rather than guessing.
snap_file_in_chain() {
  _needle=$1; _top=$2
  [ -n "$_needle" ] && [ -n "$_top" ] || return 1
  [ "$_needle" = "$_top" ] && return 0
  have qemu-img || return 1
  $S qemu-img info --backing-chain -U "$_top" 2>/dev/null | awk -v want="$_needle" '
    /^image: / {
      p = $0; sub(/^image: /, "", p); sub(/\r$/, "", p)
      if (p == want) found = 1
    }
    /^backing file: / {
      p = $0; sub(/^backing file: /, "", p); sub(/\r$/, "", p)
      if (p == want) found = 1
      sub(/ \(actual path: .*$/, "", p)
      if (p == want) found = 1
      if (match($0, /\(actual path: [^)]*\)/)) {
        p = substr($0, RSTART + 14, RLENGTH - 15)
        if (p == want) found = 1
      }
    }
    END { exit !found }
  '
}

snap_verify_file_chain() {
  _file=$1
  have qemu-img || { printf 'qemu-img is not installed, so the disk chain cannot be verified'; return 1; }
  if ! $S qemu-img info --backing-chain -U "$_file" >/dev/null 2>&1; then
    printf 'qemu-img cannot resolve the disk chain for %s' "$_file"
    return 1
  fi
  return 0
}

# Every file the domain and each remaining snapshot currently names must resolve through qemu-img. Refuse when the check
# cannot be done: an external delete is not worth guessing about.
snap_verify_current_chains() {
  _id=$1
  _files=$(mktemp 2>/dev/null) || { printf 'cannot create a temporary file'; return 1; }
  _names=$(mktemp 2>/dev/null) || { rm -f "$_files"; printf 'cannot create a temporary file'; return 1; }
  snap_domain_disk_files "$_id" > "$_files"
  if ! snap_names "$_id" > "$_names"; then
    rm -f "$_files" "$_names"
    printf 'cannot list the snapshots to verify their disk chains'
    return 1
  fi
  while IFS= read -r _n; do
    [ -n "$_n" ] || continue
    snap_saved_domain_disk_files "$_id" "$_n" >> "$_files"
  done < "$_names"
  rm -f "$_names"
  while IFS= read -r _f; do
    [ -n "$_f" ] || continue
    if ! _why=$(snap_verify_file_chain "$_f"); then
      rm -f "$_files"
      printf '%s' "$_why"
      return 1
    fi
  done < "$_files"
  rm -f "$_files"
  return 0
}

# Refuse the external deletes that libvirt cannot do without touching a file another snapshot or the active domain
# still needs. A current snapshot is refused outright: its overlay is the active disk. A non-current parent is allowed
# only with one child and only when it is not an ancestor of the current snapshot; a non-current leaf is allowed.
snap_external_delete_check() {
  _id=$1; _target=$2; _tree=$3; _allow_children=${4:-false}
  [ "$(snap_location "$_id" "$_target")" = external ] || return 0
  _cur=$(snap_current_name "$_id")
  if [ "$_cur" = "$_target" ]; then
    printf "refusing to delete %s: it is the VM's current external snapshot; this libvirt cannot delete it without breaking the disk chain. Revert to another snapshot first.\n" "$_target"
    return 1
  fi
  _children=$(snap_direct_children "$_tree" "$_target")
  _child_count=0
  [ -n "$_children" ] && _child_count=$(printf '%s\n' "$_children" | sed '/^$/d' | wc -l | tr -d ' ')
  if [ "$_allow_children" != true ] && [ "$_child_count" -gt 1 ]; then
    printf 'refusing to delete external snapshot %s alone: it has more than one child' "$_target"
    return 1
  fi
  if [ "$_child_count" -eq 1 ] && snap_is_ancestor "$_id" "$_target" "$_tree"; then
    printf 'refusing to delete external snapshot %s: it is an ancestor of the current snapshot' "$_target"
    return 1
  fi
  if [ "$_allow_children" = true ]; then
    _desc=$(snap_descendants "$_tree" "$_target")
    while IFS= read -r _d; do
      [ -n "$_d" ] || continue
      if [ "$_d" = "$_cur" ]; then
        printf 'refusing to delete a tree that contains the current external snapshot %s' "$_d"
        return 1
      fi
    done <<EOF
$_desc
EOF
  fi
  _target_files=$(mktemp 2>/dev/null) || { printf 'cannot create a temporary file'; return 1; }
  _active=$(mktemp 2>/dev/null) || { rm -f "$_target_files"; printf 'cannot create a temporary file'; return 1; }
  _remaining=$(mktemp 2>/dev/null) || { rm -f "$_target_files" "$_active"; printf 'cannot create a temporary file'; return 1; }
  _desc=$(mktemp 2>/dev/null) || { rm -f "$_target_files" "$_active" "$_remaining"; printf 'cannot create a temporary file'; return 1; }
  snap_snapshot_disk_files "$_id" "$_target" > "$_target_files"
  snap_domain_disk_files "$_id" > "$_active"
  snap_names "$_id" > "$_remaining"
  snap_descendants "$_tree" "$_target" > "$_desc"
  if [ ! -s "$_target_files" ]; then
    rm -f "$_target_files" "$_active" "$_remaining" "$_desc"
    printf 'cannot identify the disk files of external snapshot %s' "$_target"
    return 1
  fi
  while IFS= read -r _tf; do
    [ -n "$_tf" ] || continue
    if grep -Fxq -- "$_tf" "$_active"; then
      rm -f "$_target_files" "$_active" "$_remaining" "$_desc"
      printf 'refusing to delete external snapshot %s: %s is the active disk' "$_target" "$_tf"
      return 1
    fi
    while IFS= read -r _af; do
      [ -n "$_af" ] || continue
      if snap_file_in_chain "$_tf" "$_af"; then
        rm -f "$_target_files" "$_active" "$_remaining" "$_desc"
        printf 'refusing to delete external snapshot %s: %s is in the active disk chain' "$_target" "$_tf"
        return 1
      fi
    done < "$_active"
    while IFS= read -r _rn; do
      [ -n "$_rn" ] || continue
      [ "$_rn" = "$_target" ] && continue
      if snap_snapshot_disk_files "$_id" "$_rn" | grep -Fxq -- "$_tf"; then
        rm -f "$_target_files" "$_active" "$_remaining" "$_desc"
        printf 'refusing to delete external snapshot %s: %s is still named by snapshot %s' "$_target" "$_tf" "$_rn"
        return 1
      fi
      grep -Fxq -- "$_rn" "$_desc" && continue
      while IFS= read -r _rf; do
        [ -n "$_rf" ] || continue
        if snap_file_in_chain "$_tf" "$_rf"; then
          rm -f "$_target_files" "$_active" "$_remaining" "$_desc"
          printf 'refusing to delete external snapshot %s: %s is a backing file of snapshot %s' "$_target" "$_tf" "$_rn"
          return 1
        fi
      done <<EOF
$(snap_snapshot_disk_files "$_id" "$_rn")
EOF
    done < "$_remaining"
  done < "$_target_files"
  rm -f "$_target_files" "$_active" "$_remaining" "$_desc"
  if ! _why=$(snap_verify_current_chains "$_id"); then
    printf '%s' "$_why"
    return 1
  fi
  return 0
}

snap_error_reason() { lv_error_reason "$1"; }

# Internal snapshot: memory included unless the caller asked for disk-only. Sets SNAP_ERROR and returns non-zero on
# failure so the caller can decide whether an external snapshot is the right fallback.
snap_create_internal() {
  _id=$1; _name=$2; _desc=$3; _mem=$4
  set -- snapshot-create-as "$_id" "$_name" "$_desc"
  _disks=$(snap_disks "$_id")
  if [ "$_mem" != true ]; then
    set -- "$@" --disk-only
    while IFS='|' read -r _target _file _fmt; do
      [ -n "$_target" ] || continue
      set -- "$@" --diskspec "$_target,snapshot=internal"
    done <<EOF
$_disks
EOF
  fi
  # A cdrom or another read-only drive is never part of a snapshot: libvirt would overlay it and rebase it on revert.
  while IFS= read -r _target; do
    [ -n "$_target" ] || continue
    set -- "$@" --diskspec "$_target,snapshot=no"
  done <<EOF
$(snap_media_targets "$_id")
EOF
  _err=$(mktemp 2>/dev/null) || _err=/tmp/bosun-snapcreate.$$
  if ! snap_run_t $virsh_cmd "$@" >/dev/null 2>"$_err"; then
    SNAP_ERROR=$(snap_error_reason "$_err")
    rm -f "$_err"
    return 1
  fi
  rm -f "$_err"
  return 0
}

# External snapshot: one overlay next to every disk, and a memory file when requested. Sets SNAP_ERROR on failure.
snap_create_external() {
  _id=$1; _name=$2; _desc=$3; _mem=$4
  _disks=$(snap_disks "$_id")
  [ -n "$_disks" ] || { SNAP_ERROR='the VM has no disk to snapshot'; return 1; }
  # `--disk-only` and `--memspec` are mutually exclusive in real virsh ("memory state cannot be saved with offline or
  # disk-only snapshot"). A memory snapshot is an external snapshot without --disk-only; disk-only is used otherwise.
  # `--atomic` is a disk-only option, so it is not passed with --memspec.
  set -- snapshot-create-as "$_id" "$_name" "$_desc"
  if [ "$_mem" = true ]; then
    :
  else
    set -- "$@" --disk-only --atomic
  fi
  _first=''
  _n=0
  while IFS='|' read -r _target _file _fmt; do
    [ -n "$_target" ] || continue
    [ -n "$_file" ] || continue
    case "$_file" in
      /dev/*) SNAP_ERROR="external snapshots need a file-backed disk; $_target is $_file"; return 1 ;;
    esac
    _overlay=$(snap_overlay_path "$_file" "$_name")
    [ -n "$_first" ] || _first=$(snap_mem_path "$_file" "$_name")
    set -- "$@" --diskspec "$_target,file=$_overlay,snapshot=external"
    _n=$((_n + 1))
  done <<EOF
$_disks
EOF
  [ "$_n" -gt 0 ] || { SNAP_ERROR='the VM has no file-backed disk to snapshot'; return 1; }
  # A cdrom, floppy or read-only disk stays out of the snapshot: with no diskspec libvirt gives it an overlay and rebases
  # it onto that file when the VM is reverted, so the guest loses its installer ISO (or its virtual floppy).
  while IFS= read -r _target; do
    [ -n "$_target" ] || continue
    set -- "$@" --diskspec "$_target,snapshot=no"
  done <<EOF
$(snap_media_targets "$_id")
EOF
  if [ "$_mem" = true ]; then
    set -- "$@" --memspec "file=$_first,snapshot=external"
  fi
  _err=$(mktemp 2>/dev/null) || _err=/tmp/bosun-snapcreate.$$
  if ! snap_run_t $virsh_cmd "$@" >/dev/null 2>"$_err"; then
    SNAP_ERROR=$(snap_error_reason "$_err")
    rm -f "$_err"
    return 1
  fi
  rm -f "$_err"
  return 0
}

# libvirt (10.0 at least) saves only the new overlay and ONE level of backing file in a domain's persistent definition
# after an external snapshot or a revert, and in the domain a snapshot records. A VM made from a cloud image has a longer
# chain (overlay -> VM disk -> shared base image), so the base image is then missing. The next start is refused by
# AppArmor ("Could not open .../ubuntu-24.04.qcow2: Permission denied") because libvirt only allows the files its XML
# names. snap_chain_rewrite fixes an XML document (a domain, or a snapshot with its domains): every file disk's
# <backingStore> chain is replaced by what qemu-img reports. $1 is the XML file, $2 a work folder; the result is
# $2/out.xml. Returns 0 even when there was nothing to change; $2/changed exists when the output differs.
snap_chain_rewrite() {
  _xml=$1; _wd=$2
  have qemu-img || return 1
  : > "$_wd/snips"
  # The own file of each disk (not a backing file), one per line.
  awk '
    { l = $0; sub(/^[ \t]+/, "", l) }
    l ~ /^<disk[ >]/ { d = (l ~ /device=.disk./); bs = 0 }
    l ~ /^<\/disk>/ { d = 0 }
    d && l ~ /^<backingStore[ >]/ && l !~ /\/>[[:space:]]*$/ { bs++ }
    d && l ~ /^<\/backingStore>/ { bs--; next }
    d && !bs && l ~ /^<source / && l ~ /file=/ { s = l; sub(/.*file=./, "", s); sub(/[\047"].*/, "", s); print s }
  ' "$_xml" | sort -u > "$_wd/tops"
  while IFS= read -r _top; do
    [ -n "$_top" ] || continue
    case "$_top" in *[\'\"\<\>\&\|]*) continue ;; esac
    # Backing files below the top image, nearest first, as path|format.
    $S qemu-img info --backing-chain -U "$_top" 2>/dev/null | awk '
      /^image: / { p = $0; sub(/^image: /, "", p); sub(/\r$/, "", p); n++; path[n] = p }
      /^file format: / { f = $0; sub(/^file format: /, "", f); sub(/\r$/, "", f); fmt[n] = f }
      END { for (i = 2; i <= n; i++) print path[i] "|" fmt[i] }' > "$_wd/chain"
    [ -s "$_wd/chain" ] || continue
    # Nested from the far end inwards: the farthest file is closed with an empty <backingStore/>.
    _snip='<backingStore/>'
    _ok=true
    snap_reverse_lines < "$_wd/chain" > "$_wd/rev"
    while IFS='|' read -r _bp _bf; do
      case "$_bp$_bf" in *[\'\"\<\>\&]*) _ok=false; break ;; esac
      [ -n "$_bf" ] || _bf=qcow2
      _snip="<backingStore type='file'><format type='$_bf'/><source file='$_bp'/>$_snip</backingStore>"
    done < "$_wd/rev"
    [ "$_ok" = true ] && printf '%s|%s\n' "$_top" "$_snip" >> "$_wd/snips"
  done < "$_wd/tops"
  # Drop each file disk's existing <backingStore> block and put the full chain in front of its <target>.
  awk -v snips="$_wd/snips" '
    BEGIN { while ((getline line < snips) > 0) { i = index(line, "|"); snip[substr(line, 1, i - 1)] = substr(line, i + 1) } }
    { l = $0; sub(/^[ \t]+/, "", l) }
    l ~ /^<disk[ >]/ { d = (l ~ /device=.disk./); bs = 0; top = ""; held = 0 }
    d {
      if (l ~ /^<backingStore[ >]/ && l !~ /\/>[[:space:]]*$/) { bs++; next }
      if (l ~ /^<backingStore[ ]*\/>/ || l ~ /^<backingStore [^>]*\/>/) next
      if (l ~ /^<\/backingStore>/) { bs--; next }
      if (bs > 0) next
      if (top == "" && l ~ /^<source / && l ~ /file=/) { s = l; sub(/.*file=./, "", s); sub(/[\047"].*/, "", s); top = s }
      if (l ~ /^<target / && top in snip) print snip[top]
    }
    { print }
    l ~ /^<\/disk>/ { d = 0 }
  ' "$_xml" > "$_wd/out.xml" || return 1
  cmp -s "$_xml" "$_wd/out.xml" || : > "$_wd/changed"
  return 0
}

# Fix the saved definition of a domain (see snap_chain_rewrite). Prints nothing and returns 0 on success; prints a short
# reason and returns 1 when it could not.
snap_pin_chain() {
  _id=$1
  have qemu-img || { printf 'qemu-img is not installed'; return 1; }
  _dir=$(mktemp -d 2>/dev/null) || { printf 'no temporary folder'; return 1; }
  if ! snap_xml "$_id" | sed 's/></>\
</g' > "$_dir/in.xml" || [ ! -s "$_dir/in.xml" ]; then rm -rf "$_dir"; printf 'could not read the VM definition'; return 1; fi
  snap_chain_rewrite "$_dir/in.xml" "$_dir" || { rm -rf "$_dir"; printf 'could not rewrite the VM definition'; return 1; }
  if [ -e "$_dir/changed" ]; then
    if ! _perr=$(run_t $virsh_cmd define "$_dir/out.xml" 2>&1 >/dev/null); then
      rm -rf "$_dir"
      printf '%s' "$_perr" | sed -n '$p' | cut -c1-200
      return 1
    fi
  fi
  rm -rf "$_dir"
  return 0
}

# Make a snapshot revertable. Two things in the XML libvirt saved with it stop a revert:
#  - A snapshot taken while a cloud-init CD-ROM was inserted keeps that image's path. virt-install deletes the image once
#    the VM has booted, and libvirt then refuses ("source for disk 'sda' is not a regular file; refusing to generate
#    external snapshot name"). The CD-ROM / floppy sources whose file no longer exists are dropped, so the drive is empty.
#  - The recorded disk chains name one backing level only (see snap_chain_rewrite), and the revert starts the VM from
#    them. The whole chain is written back.
# Disks proper are otherwise untouched. Prints nothing and returns 0 when nothing needed doing or it worked; prints a
# short reason and returns 1 when it could not.
snap_prepare_revert() {
  _id=$1; _sn=$2
  _dir=$(mktemp -d 2>/dev/null) || return 0
  snap_dumpxml "$_id" "$_sn" | sed 's/></>\
</g' > "$_dir/in.xml"
  [ -s "$_dir/in.xml" ] || { rm -rf "$_dir"; return 0; }
  awk '
    { l = $0; sub(/^[ \t]+/, "", l) }
    l ~ /^<disk[ >]/ { d = (l ~ /device=.(cdrom|floppy)./) }
    l ~ /^<\/disk>/ { d = 0 }
    d && l ~ /^<source / && l ~ /file=/ && l ~ /\/>[[:space:]]*$/ { s = l; sub(/.*file=./, "", s); sub(/[\047"].*/, "", s); print s }
  ' "$_dir/in.xml" | sort -u > "$_dir/media"
  : > "$_dir/gone"
  while IFS= read -r _f; do
    [ -n "$_f" ] || continue
    $S test -e "$_f" 2>/dev/null || printf '%s\n' "$_f" >> "$_dir/gone"
  done < "$_dir/media"
  awk -v gone="$_dir/gone" '
    BEGIN { while ((getline f < gone) > 0) miss[f] = 1 }
    { l = $0; sub(/^[ \t]+/, "", l) }
    l ~ /^<disk[ >]/ { d = (l ~ /device=.(cdrom|floppy)./) }
    l ~ /^<\/disk>/ { d = 0 }
    d && l ~ /^<source / && l ~ /file=/ && l ~ /\/>[[:space:]]*$/ {
      s = l; sub(/.*file=./, "", s); sub(/[\047"].*/, "", s)
      if (s in miss) next
    }
    { print }
  ' "$_dir/in.xml" > "$_dir/media.xml" || { rm -rf "$_dir"; printf 'could not rewrite the snapshot'; return 1; }
  # A cdrom, floppy or read-only drive must not be snapshotted: some libvirt versions still rebase one onto an overlay
  # when an external snapshot is reverted, so the snapshot's own disk list says snapshot='no' for it. The revert path
  # also puts the drive back afterwards (snap_media_restore), because libvirt may ignore this.
  awk '
    { l = $0; sub(/^[ \t]+/, "", l) }
    l ~ /^<\/disks>/ { d = 0; ro = 0 }
    l ~ /^<disk[ >]/ && l !~ /\/>[[:space:]]*$/ { d = (l ~ /device=.(cdrom|floppy)./); ro = 0; tgt = "" }
    l ~ /^<readonly/ { ro = 1 }
    l ~ /^<target/ && l ~ /dev=/ { s = l; sub(/.*dev=./, "", s); sub(/[\047"].*/, "", s); tgt = s }
    l ~ /^<\/disk>/ { if ((d || ro) && tgt != "") print tgt; d = 0; ro = 0 }
  ' "$_dir/media.xml" | sort -u > "$_dir/media_targets"
  snap_media_metadata_rewrite "$_dir/media.xml" "$_dir/media2.xml" "$_dir/media_targets" || { rm -rf "$_dir"; printf 'could not rewrite the snapshot'; return 1; }
  mv "$_dir/media2.xml" "$_dir/media.xml"
  cmp -s "$_dir/in.xml" "$_dir/media.xml" || : > "$_dir/changed"
  mkdir "$_dir/c" && snap_chain_rewrite "$_dir/media.xml" "$_dir/c" 2>/dev/null
  if [ -e "$_dir/c/changed" ]; then cp "$_dir/c/out.xml" "$_dir/final.xml"; : > "$_dir/changed"; else cp "$_dir/media.xml" "$_dir/final.xml"; fi
  if [ ! -e "$_dir/changed" ]; then rm -rf "$_dir"; return 0; fi
  if ! _why=$(snap_xml_well_formed "$_dir/final.xml"); then rm -rf "$_dir"; printf '%s' "$_why"; return 1; fi
  _flag=''
  [ "$(snap_current_name "$_id")" = "$_sn" ] && _flag=--current
  if ! _perr=$(run_t $virsh_cmd snapshot-create "$_id" "$_dir/final.xml" --redefine $_flag 2>&1 >/dev/null); then
    rm -rf "$_dir"
    printf '%s' "$_perr"
    return 1
  fi
  rm -rf "$_dir"
  return 0
}

# Overlay files Bosun created for one external snapshot. Only our `<disk>.<snapshot>.qcow2` and `<disk>.<snapshot>.mem`
# names are listed, and only for a snapshot carrying the Bosun marker, so an external snapshot made by someone else is
# never touched.
snap_overlay_files() {
  [ "$(snap_location "$1" "$2")" = external ] || return 0
  snap_is_bosun "$1" "$2" || return 0
  _safe=$(printf '%s' "$2" | tr -c 'A-Za-z0-9._-' '_')
  snap_dumpxml "$1" "$2" | sed 's/></>\n</g' |
    sed -n -e "s/.*<source file='\([^']*\)'.*/\1/p" -e "s/.*<memory [^>]*file='\([^']*\)'.*/\1/p" |
    while IFS= read -r _f; do
      case "$_f" in
        *."$_safe".qcow2|*."$2".mem|*."$_safe".mem) printf '%s\n' "$_f" ;;
      esac
    done
}

# Remove the overlay files libvirt left behind after a successful delete, but never a file still named by the domain or
# by another snapshot. If the remaining XML cannot be read, leave every file in place: a wrong rm loses data.
snap_remove_overlays() {
  _id=$1; _files=$2
  [ -s "$_files" ] || return 0
  _refs=$(mktemp 2>/dev/null) || return 0
  _names=$(mktemp 2>/dev/null) || { rm -f "$_refs"; return 0; }
  _tops=$(mktemp 2>/dev/null) || { rm -f "$_refs" "$_names"; return 0; }
  _ok=true
  snap_xml "$_id" >> "$_refs" || _ok=false
  run $virsh_cmd dumpxml "$_id" >> "$_refs" 2>/dev/null || _ok=false
  snap_names "$_id" > "$_names" || _ok=false
  snap_domain_disk_files "$_id" >> "$_tops" || _ok=false
  while IFS= read -r _n; do
    [ -n "$_n" ] || continue
    snap_dumpxml "$_id" "$_n" >> "$_refs" || _ok=false
    snap_saved_domain_disk_files "$_id" "$_n" >> "$_tops" || _ok=false
  done < "$_names"
  if [ "$_ok" = true ]; then
    while IFS= read -r _f; do
      [ -n "$_f" ] || continue
      if grep -Fq "file='$_f'" "$_refs" || grep -Fq "file=\"$_f\"" "$_refs"; then continue; fi
      case "$_f" in
        *.mem) $S rm -f "$_f" 2>/dev/null || true ;;
        *)
          have qemu-img || continue
          _used=false
          while IFS= read -r _top; do
            [ -n "$_top" ] || continue
            if snap_file_in_chain "$_f" "$_top"; then _used=true; break; fi
          done < "$_tops"
          [ "$_used" = true ] && continue
          $S rm -f "$_f" 2>/dev/null || true
          ;;
      esac
    done < "$_files"
  fi
  rm -f "$_refs" "$_names" "$_tops"
}

snap_delete_one() {
  _sid=$1; _sname=$2
  _loc=$(snap_location "$_sid" "$_sname")
  _tree=''
  if [ "$_loc" = external ]; then
    _verr=$(snap_require_external 9.0 delete) || { printf '%s\n' "$_verr"; return 1; }
    _tree=$(mktemp 2>/dev/null) || _tree=/tmp/bosun-snapdel-tree.$$
    snap_tree "$_sid" > "$_tree"
    if ! _why=$(snap_external_delete_check "$_sid" "$_sname" "$_tree" false); then
      rm -f "$_tree"
      printf 'ERROR: %s\n' "$_why"
      return 1
    fi
    rm -f "$_tree"
    if ! _why=$(snap_verify_current_chains "$_sid"); then
      printf 'ERROR: refusing to delete snapshot %s: %s\n' "$_sname" "$_why"
      return 1
    fi
  fi
  _files=$(mktemp 2>/dev/null) || _files=/tmp/bosun-snapfiles.$$
  snap_overlay_files "$_sid" "$_sname" > "$_files"
  _err=$(mktemp 2>/dev/null) || _err=/tmp/bosun-snapdel.$$
  if ! snap_run_t $virsh_cmd snapshot-delete "$_sid" "$_sname" >/dev/null 2>"$_err"; then
    _why=$(snap_error_reason "$_err")
    rm -f "$_err" "$_files"
    printf 'ERROR: libvirt could not delete the snapshot %s: %s\n' "$_sname" "${_why:-no reason given}"
    return 1
  fi
  rm -f "$_err"
  if [ "$_loc" = external ]; then
    if ! _why=$(snap_verify_current_chains "$_sid"); then
      rm -f "$_files"
      printf 'ERROR: snapshot %s was deleted, but the remaining disk chains do not verify: %s\n' "$_sname" "$_why"
      return 1
    fi
  fi
  snap_remove_overlays "$_sid" "$_files"
  rm -f "$_files"
  return 0
}

# Delete a snapshot and every descendant, deepest first. This works for internal and external snapshots, and never
# asks libvirt for --children (which external snapshots reject). The tree is checked before anything is removed so a
# refusal cannot leave only some descendants deleted.
snap_delete_with_children() {
  _id=$1; _name=$2; _tree=$3
  _target=$_name
  _loc=$(snap_location "$_id" "$_target")
  if [ "$_loc" = external ]; then
    _verr=$(snap_require_external 9.0 delete) || { printf '%s\n' "$_verr"; return 1; }
    if ! _why=$(snap_external_delete_check "$_id" "$_target" "$_tree" true); then
      printf 'ERROR: %s\n' "$_why"
      return 1
    fi
  fi
  _all=$(mktemp 2>/dev/null) || { printf 'ERROR: cannot create a temporary file\n'; return 1; }
  printf '%s\n' "$_target" > "$_all"
  snap_descendants "$_tree" "$_target" >> "$_all"
  _has_external=false
  while IFS= read -r _n; do
    [ -n "$_n" ] || continue
    [ "$(snap_location "$_id" "$_n")" = external ] || continue
    _has_external=true
    if ! _why=$(snap_external_delete_check "$_id" "$_n" "$_tree" true); then
      rm -f "$_all"
      printf 'ERROR: %s\n' "$_why"
      return 1
    fi
  done < "$_all"
  rm -f "$_all"
  if [ "$_has_external" = true ]; then
    if ! _why=$(snap_verify_current_chains "$_id"); then
      printf 'ERROR: refusing to delete the snapshot tree: %s\n' "$_why"
      return 1
    fi
  fi
  _desc=$(mktemp 2>/dev/null) || { printf 'ERROR: cannot create a temporary file\n'; return 1; }
  _rev=$(mktemp 2>/dev/null) || { rm -f "$_desc"; printf 'ERROR: cannot create a temporary file\n'; return 1; }
  snap_descendants "$_tree" "$_target" > "$_desc"
  snap_reverse_lines < "$_desc" > "$_rev"
  while IFS= read -r _d; do
    [ -n "$_d" ] || continue
    snap_delete_one "$_id" "$_d" || { rm -f "$_desc" "$_rev"; return 1; }
  done < "$_rev"
  rm -f "$_desc" "$_rev"
  snap_delete_one "$_id" "$_target"
}

# Retention: after a create, remove the oldest Bosun-created snapshots until at most `keep` remain. A snapshot is
# skipped when any descendant was not created by Bosun, so a snapshot Bosun did not make is never touched. Prints a
# note on stdout when it could not get down to `keep`.
snap_prune() {
  _id=$1; _keep=$2
  _note=''
  [ -n "$_keep" ] || return 0
  while :; do
    _tree=$(mktemp 2>/dev/null) || return 0
    snap_tree "$_id" > "$_tree"
    _list=$(mktemp 2>/dev/null) || { rm -f "$_tree"; return 0; }
    while IFS='|' read -r _n _p; do
      [ -n "$_n" ] || continue
      snap_is_bosun "$_id" "$_n" || continue
      _c=$(snap_created_epoch "$_id" "$_n")
      printf '%s|%s\n' "$_c" "$_n" >> "$_list"
    done < "$_tree"
    _count=$(wc -l < "$_list" | tr -d ' ')
    if [ "$_count" -le "$_keep" ]; then rm -f "$_tree" "$_list"; printf '%s' "$_note"; return 0; fi
    _sorted=$(mktemp 2>/dev/null) || { rm -f "$_tree" "$_list"; return 0; }
    sort -t'|' -k1,1n "$_list" > "$_sorted"
    _victim=''
    while IFS='|' read -r _c _n; do
      [ -n "$_n" ] || continue
      snap_is_current "$_id" "$_n" && continue
      if ! _why=$(snap_external_delete_check "$_id" "$_n" "$_tree" false); then
        _note=" Could not prune older snapshot $_n: $_why."
        continue
      fi
      _victim=$_n; break
    done < "$_sorted"
    rm -f "$_sorted" "$_list"
    if [ -z "$_victim" ]; then
      rm -f "$_tree"
      printf '%s' "${_note:- Could not prune older snapshots: the remaining one is current, or libvirt cannot delete it alone.}"
      return 0
    fi
    _out=$(mktemp 2>/dev/null) || _out=/tmp/bosun-snapprune.$$
    if ! snap_delete_one "$_id" "$_victim" >"$_out" 2>&1; then
      _why=$(sed -n '1p' "$_out" | sed 's/^ERROR: //')
      rm -f "$_out" "$_tree"
      printf ' Could not prune older snapshots: %s' "${_why:-the new snapshot is still there.}"
      return 0
    fi
    _note=''
    rm -f "$_out" "$_tree"
  done
}
