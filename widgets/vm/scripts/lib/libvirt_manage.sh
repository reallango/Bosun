# Virtual Machines (Linux): the libvirt helpers Stage 3 needs (create from ISO, create from a cloud image, delete and the
# lists the forms read). Included after common.sh by inventory.sh, create-iso.sh, create-cloud.sh, delete-vm.sh and
# fetch-image.sh; the read-only scan and the power actions keep using the smaller libvirt.sh.
#
# `access` is direct or sudo, as the scan recorded it. Every helper uses `sudo -n` only (never a password prompt) and
# quotes every name it passes to a command. A VM's own folder is <pool path>/<name>/; delete only removes disks inside it.

lv_set_access() {
  # Sets virsh_cmd and S. A scan that recorded `direct` may still need sudo on a host where the account is not in the
  # libvirt group; fall back to passwordless sudo when the direct call does not answer.
  if [ "$access" = sudo ]; then
    virsh_cmd='sudo -n virsh -c qemu:///system'
  else
    virsh_cmd='virsh -c qemu:///system'
    if ! run $virsh_cmd list --all >/dev/null 2>&1; then
      if have sudo && run sudo -n $virsh_cmd list --all >/dev/null 2>&1; then
        virsh_cmd='sudo -n virsh -c qemu:///system'; access=sudo
      fi
    fi
  fi
  # File work in the pool is root-owned. Use sudo -n whenever this account is not root and passwordless sudo works,
  # even when virsh itself is reached directly through the libvirt group (S and virsh_cmd are independent).
  S=''
  if [ "$(id -u 2>/dev/null)" != 0 ] && have sudo && sudo -n true 2>/dev/null; then S='sudo -n'; fi
}


# ---- Unraid ------------------------------------------------------------------------------------------------------------
# Unraid has libvirt but no pools and no virt-install. Its VM Manager keeps VMs in DOMAINDIR and installer media in
# MEDIADIR (/boot/config/domain.cfg, defaults /mnt/user/domains and /mnt/user/isos); the VM service must be on, or libvirtd
# is not running at all. The default image folder is on Unraid's RAM root, so it is never used there.
lv_unraid() { [ -r "${VM_ROOT}/etc/unraid-version" ]; }

# A value of /boot/config/domain.cfg (KEY="value"), or the default when the file or key is missing.
lv_unraid_cfg() {
  _v=$(sed -n "s/^$1=\"\(.*\)\"[[:space:]]*\$/\1/p" "${VM_ROOT}/boot/config/domain.cfg" 2>/dev/null | head -n 1 | tr -d '\r')
  [ -n "$_v" ] || _v=$2
  while :; do case "$_v" in */) _v=${_v%/} ;; *) break ;; esac; done
  case "$_v" in /?*) ;; *) _v=$2 ;; esac
  case "$_v" in *[!A-Za-z0-9_./-]*) _v=$2 ;; esac
  printf '%s' "$_v"
}
lv_unraid_domaindir() { lv_unraid_cfg DOMAINDIR /mnt/user/domains; }
lv_unraid_mediadir() { lv_unraid_cfg MEDIADIR /mnt/user/isos; }
# The ISO share of the VM Manager: ISODIR in domain.cfg, then the older MEDIADIR key, then /mnt/user/isos; a folder the
# file does not have (or that is missing on the host) falls back to the share.
lv_unraid_isodir() {
  _d=$(lv_unraid_cfg ISODIR '')
  [ -n "$_d" ] || _d=$(lv_unraid_cfg MEDIADIR '')
  [ -n "$_d" ] || _d=/mnt/user/isos
  [ -d "$_d" ] || _d=/mnt/user/isos
  printf '%s' "$_d"
}

lv_unraid_service_off() { [ "$(sed -n 's/^SERVICE="\(.*\)"$/\1/p' "${VM_ROOT}/boot/config/domain.cfg" 2>/dev/null | head -n 1)" != enable ]; }

# Says why a VM cannot be stored: the array is not started (the folder would be made in RAM) or it is missing.
lv_unraid_storage_problem() {
  _d=$(lv_unraid_domaindir)
  if [ ! -d "$_d" ]; then printf "the VM folder %s does not exist; start Unraid's array (or fix the VM folder in Settings > VM Manager)" "$_d"; return 0; fi
  # A folder on the same device as / is Unraid's RAM disk, so the array is not what is behind it.
  if [ -z "$VM_ROOT" ] && [ "$(stat -c %d "$_d" 2>/dev/null)" = "$(stat -c %d / 2>/dev/null)" ]; then
    printf "the VM folder %s is on Unraid's RAM disk; start the array first" "$_d"; return 0
  fi
  return 1
}

lv_ready() {
  have virsh || { printf 'ERROR: virsh is not installed; run the install action first\n'; return 1; }
  lv_set_access
  run $virsh_cmd list --all >/dev/null 2>&1 || {
    if lv_unraid && lv_unraid_service_off; then
      printf "ERROR: Unraid's VM service is off; enable it in Settings > VM Manager\n"; return 1
    fi
    printf 'ERROR: libvirt does not answer for this account (it is not in the libvirt group and has no passwordless sudo)\n'
    return 1
  }
}

lv_pool_path() {
  # The path of the named pool. A bare name is required: an arbitrary "first pool" is unsafe, because virt-install's
  # scratch pool (`boot`) can be listed before the image pool.
  _pool=${1:-}
  [ -n "$_pool" ] || return 1
  $virsh_cmd pool-dumpxml "$_pool" 2>/dev/null | sed -n 's|.*<path>\(.*\)</path>.*|\1|p' | sed -n '1p'
}

lv_default_pool_path() {
  if lv_unraid; then lv_unraid_domaindir; return; fi
  # Prefer the pool literally named default, then any pool whose target is the conventional image folder, then the
  # conventional path itself. Never fall back to the first pool libvirt lists.
  _p=$(lv_pool_path default)
  if [ -z "$_p" ]; then
    _want="${VM_ROOT}/var/lib/libvirt/images"
    for _n in $($virsh_cmd pool-list --all --name 2>/dev/null); do
      [ "$_n" = default ] && continue
      _got=$(lv_pool_path "$_n")
      [ "$_got" = "$_want" ] || continue
      _p=$_got
      break
    done
  fi
  [ -n "$_p" ] || _p="${VM_ROOT}/var/lib/libvirt/images"
  printf '%s' "$_p"
}

lv_vm_dir() { printf '%s/%s' "$(lv_default_pool_path)" "$1"; }

lv_vm_disks() {
  # The file of every <disk device='disk'> of a domain, one per line. CD-ROM and other devices are left out.
  $virsh_cmd dumpxml "$1" 2>/dev/null | sed 's/></>\n</g' | awk -v q="'" '
    /<disk[ >]/ { d=$0; bs=0; next }
    /<\/disk>/ { d=""; next }
    # Files named inside <backingStore> are backing files, not the disk itself.
    d != "" && /<backingStore[ >]/ && !/\/>[[:space:]]*$/ { bs++ }
    d != "" && /<\/backingStore>/ { bs--; next }
    d != "" && !bs && /<source / && d ~ /device=.disk./ {
      s=$0
      if (s ~ /file=/) { sub(/.*file=./, "", s); sub(/[\047"].*/, "", s); print s }
    }'
}

lv_vm_has_tpm() {
  $virsh_cmd dumpxml "$1" 2>/dev/null | grep -q '<tpm'
}

lv_state() {
  $virsh_cmd domstate "$1" 2>/dev/null | sed -n '1p' | tr -d '\r'
}

lv_name() {
  $virsh_cmd domname "$1" 2>/dev/null | sed -n '1p' | tr -d '\r'
}

lv_undefine() {
  # Remove the definition, its NVRAM, TPM state and snapshot metadata. libvirt refuses to undefine a VM that still has
  # snapshots ("cannot delete inactive domain with 1 snapshots") unless told to drop their metadata. An older virsh that
  # does not know an option is retried without it (--tpm needs libvirt 8.6).
  for _opts in '--nvram --managed-save --snapshots-metadata --tpm' '--nvram --managed-save --snapshots-metadata' '--nvram --snapshots-metadata' '--nvram'; do
    _out=$(run_t $virsh_cmd undefine "$1" $_opts 2>&1)
    _rc=$?
    [ "$_rc" -eq 0 ] && return 0
    case "$_out" in
      *'unrecognized option'*|*'Unknown option'*|*'unknown option'*) ;;
      *) break ;;
    esac
  done
  printf '%s\n' "$_out" | sed -n '$p' | cut -c1-300
  return 1
}

# Every file a disk of the domain names, backing files included, one per line (to clean up a deleted VM's folder).
lv_vm_disk_chain() {
  $virsh_cmd dumpxml --inactive "$1" 2>/dev/null | sed 's/></>\
</g' | awk '
    /<disk[ >]/ { d = $0; next }
    /<\/disk>/ { d = ""; next }
    d != "" && d ~ /device=.disk./ && /<source / {
      s = $0
      if (s ~ /file=/) { sub(/.*file=./, "", s); sub(/[\047"].*/, "", s); print s }
    }'
}

# Every own <source file=...> of every disk of the domain, whatever its device (cdrom, floppy, read-only included),
# one per line. A snapshot revert can leave a cdrom on an overlay outside the VM folder; this finds it.
lv_vm_all_sources() {
  $virsh_cmd dumpxml --inactive "$1" 2>/dev/null | sed 's/></>\n</g' | awk '
    /<disk[ >]/ { d = 1; bs = 0; next }
    d && /<\/disk>/ { d = 0; next }
    d && /<backingStore[ >]/ && !/\/>[[:space:]]*$/ { bs++; next }
    d && /<\/backingStore>/ { bs--; next }
    d && !bs && /<source / && /file=/ { s = $0; sub(/.*file=./, "", s); sub(/[\047"].*/, "", s); print s }'
}

# The same for the definitions the VM's snapshots record (their saved domain XML), one file per line.
lv_snapshot_all_sources() {
  $virsh_cmd snapshot-list --name "$1" 2>/dev/null | while IFS= read -r _n; do
    [ -n "$_n" ] || continue
    $virsh_cmd snapshot-dumpxml "$1" "$_n" 2>/dev/null | sed 's/></>\n</g' | awk '
      /<disk[ >]/ { d = 1; bs = 0; next }
      d && /<\/disk>/ { d = 0; next }
      d && /<backingStore[ >]/ && !/\/>[[:space:]]*$/ { bs++; next }
      d && /<\/backingStore>/ { bs--; next }
      d && !bs && /<source / && /file=/ { s = $0; sub(/.*file=./, "", s); sub(/[\047"].*/, "", s); print s }'
  done
}

lv_json_networks() {
  # A select value and label per libvirt network, plus every host bridge. "none" comes first, so a form can default to
  # it: the default NAT network is attached only when the owner picks it.
  printf '{"value":"none","label":"None (no network)"}'
  for _n in $($virsh_cmd net-list --all --name 2>/dev/null); do
    case "$_n" in ''|*[!A-Za-z0-9._-]*) continue ;; esac
    printf ',{"value":"network=%s","label":"%s (libvirt network)","name":"%s","type":"libvirt network","details":"managed by libvirt"}' "$(esc "$_n")" "$(esc "$_n")" "$(esc "$_n")"
  done
  if have ip; then
    for _n in $(ip -o link show type bridge 2>/dev/null | sed -n 's/^[0-9]*: \([^:@]*\).*/\1/p'); do
      case "$_n" in ''|*[!A-Za-z0-9._-]*) continue ;; esac
      printf ',{"value":"bridge=%s","label":"%s (host bridge)","name":"%s","type":"host bridge","details":"Linux host bridge"}' "$(esc "$_n")" "$(esc "$_n")" "$(esc "$_n")"
    done
  fi
}

# The read-only Networks tab's rows: the same networks and bridges without the form's "none" entry.
lv_json_network_rows() {
  _first=1
  for _n in $($virsh_cmd net-list --all --name 2>/dev/null); do
    case "$_n" in ''|*[!A-Za-z0-9._-]*) continue ;; esac
    [ "$_first" = 1 ] || printf ','
    _first=0
    printf '{"name":"%s","type":"libvirt network","details":"managed by libvirt"}' "$(esc "$_n")"
  done
  if have ip; then
    for _n in $(ip -o link show type bridge 2>/dev/null | sed -n 's/^[0-9]*: \([^:@]*\).*/\1/p'); do
      case "$_n" in ''|*[!A-Za-z0-9._-]*) continue ;; esac
      [ "$_first" = 1 ] || printf ','
      _first=0
      printf '{"name":"%s","type":"host bridge","details":"Linux host bridge"}' "$(esc "$_n")"
    done
    # A physical NIC as a macvtap (direct) source: the only way to put a libvirt VM on the LAN without a host bridge.
    # The /sys/class/net/<name>/device link exists only for a real device, so bridges, VLANs and bonds are left out.
    for _n in $(ip -o link show 2>/dev/null | sed -n 's/^[0-9]*: \([^:@]*\).*/\1/p'); do
      case "$_n" in ''|lo|*[!A-Za-z0-9._-]*) continue ;; esac
      [ -e "${VM_ROOT}/sys/class/net/$_n/device" ] || continue
      printf ',{"value":"direct=%s","label":"LAN (direct) via %s"}' "$(esc "$_n")" "$(esc "$_n")"
    done
  fi
}

lv_json_pools() {
  _first=1
  for _n in $($virsh_cmd pool-list --all --name 2>/dev/null); do
    case "$_n" in ''|*[!A-Za-z0-9._-]*) continue ;; esac
    _p=$(lv_pool_path "$_n")
    [ "$_first" = 1 ] || printf ','
    _first=0
    printf '{"name":"%s","path":"%s"}' "$(esc "$_n")" "$(esc "$_p")"
  done
}

lv_json_isos() {
  # The .iso files under the two default folders (up to 200, with a little recursion). A missing folder is skipped.
  # The folders are root-owned 0711 on a stock Debian host, so the scan uses the same $S as the rest of the file work.
  _list=$(mktemp 2>/dev/null) || return 1
  _dirs="${VM_ROOT}/var/lib/libvirt/images ${VM_ROOT}/var/lib/libvirt/images/iso"
  # Unraid keeps installer media in its ISO share (a share), not in the RAM-backed image folder.
  if lv_unraid; then _dirs="$(lv_unraid_isodir) $(lv_unraid_mediadir) $(lv_unraid_domaindir)"; fi
  for _d in $_dirs; do
    [ -d "$_d" ] || continue
    $S find "$_d" -maxdepth 3 -type f -iname '*.iso' 2>/dev/null >> "$_list"
  done
  sort -u "$_list" > "$_list.u" 2>/dev/null
  _first=1
  while IFS= read -r _p; do
    [ -n "$_p" ] || continue
    _sz=$($S stat -c %s "$_p" 2>/dev/null | tr -d ' ')
    case "$_sz" in ''|*[!0-9]*) _sz=0 ;; esac
    _gb=$(awk -v b="$_sz" 'BEGIN { if (b == 0) print "0"; else printf "%.1f", b / 1073741824 }')
    [ "$_first" = 1 ] || printf ','
    _first=0
    printf '{"path":"%s","name":"%s","size_gb":%s}' "$(esc "$_p")" "$(esc "$(basename "$_p")")" "$_gb"
  done < "$_list.u"
  rm -f "$_list" "$_list.u"
}

lv_error_reason() {
  # virt-install ends with a generic "otherwise, please restart" hint; virsh often prints a generic "Failed to start
  # domain" line before the useful cause. Use every ERROR line except those generic lines, joined with "; ", and fall
  # back to the last stderr line. A leading timestamp and the ERROR label are stripped, and the result is capped.
  _err=$1
  _lines=$(grep -i 'ERROR' "$_err" 2>/dev/null)
  [ -n "$_lines" ] || _lines=$(sed -n '$p' "$_err" 2>/dev/null)
  _first=''
  _out=''
  while IFS= read -r _l; do
    [ -n "$_l" ] || continue
    _l=$(printf '%s' "$_l" | sed -e 's/^[[:space:]]*//' -e 's/^\[[^]]*\][[:space:]]*//' \
      -e 's/^[0-9][0-9T:._-]*[[:space:]]*//' -e 's/^[0-9][0-9:._-]*[[:space:]]*//' \
      -e 's/^[Ee][Rr][Rr][Oo][Rr][[:space:]:]*//')
    [ -n "$_l" ] || continue
    [ -n "$_first" ] || _first=$_l
    case "$_l" in
      'Failed to start domain'*|'Failed to define domain'*) continue ;;
    esac
    if [ -z "$_out" ]; then _out=$_l; else _out="$_out; $_l"; fi
  done <<EOF
$_lines
EOF
  [ -n "$_out" ] || _out=$_first
  printf '%s' "$_out" | cut -c1-300
}

lv_remove_pool_path() {
  # Remove only the pool whose target path is exactly $1. virt-install registers one per VM folder; the default pool and
  # every other path are left alone.
  _want=$1
  # Plain `read` trims the padding libvirt puts after every --name field; `IFS= read` would keep it and the lookup fails.
  $virsh_cmd pool-list --all --name 2>/dev/null | while read -r _p; do
    [ -n "$_p" ] || continue
    [ "$_p" = default ] && continue
    _x=$($virsh_cmd pool-dumpxml "$_p" 2>/dev/null)
    _got=$(printf '%s\n' "$_x" | sed -n 's:.*<path>\(.*\)</path>.*:\1:p' | sed -n '1p')
    [ "$_got" = "$_want" ] || continue
    $virsh_cmd pool-destroy "$_p" >/dev/null 2>&1 || true
    $virsh_cmd pool-undefine "$_p" >/dev/null 2>&1 || true
  done
}

lv_first_iso_dir() {
  # Unraid's image folder is on its RAM root, so the download goes into the ISO share the VM Manager is set to use.
  if lv_unraid; then lv_unraid_isodir; return; fi
  _d="${VM_ROOT}/var/lib/libvirt/images"
  printf '%s' "$_d"
}

lv_cloud_dir() { printf '%s/bosun-cloud' "${VM_ROOT}/var/lib/libvirt/images"; }

lv_swtpm() { have swtpm; }

lv_json_cloud_images() {
  _dir=$(lv_cloud_dir)
  printf '['
  _first=1
  for _i in ubuntu-24.04 debian-12; do
    _f="$_dir/$_i.qcow2"
    _cached=false; [ -f "$_f" ] && _cached=true
    [ "$_first" = 1 ] || printf ','
    _first=0
    printf '{"id":"%s","cached":%s,"path":"%s"}' "$_i" "$_cached" "$(esc "$_f")"
  done
  printf ']'
}
