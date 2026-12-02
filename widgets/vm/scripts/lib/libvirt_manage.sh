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

lv_ready() {
  have virsh || { printf 'ERROR: virsh is not installed; run the install action first\n'; return 1; }
  lv_set_access
  run $virsh_cmd list --all >/dev/null 2>&1 || {
    printf 'ERROR: libvirt does not answer for this account (it is not in the libvirt group and has no passwordless sudo)\n'
    return 1
  }
}

lv_pool_path() {
  # The path of the named pool, or of the first pool that has one.
  _pool=${1:-}
  if [ -z "$_pool" ]; then
    _pool=$($virsh_cmd pool-list --all --name 2>/dev/null | sed -n '1p' | sed 's/[[:space:]]*$//')
  fi
  [ -n "$_pool" ] || return 1
  $virsh_cmd pool-dumpxml "$_pool" 2>/dev/null | sed -n 's|.*<path>\(.*\)</path>.*|\1|p' | sed -n '1p'
}

lv_default_pool_path() {
  _p=$(lv_pool_path default)
  [ -n "$_p" ] || _p=$(lv_pool_path '')
  [ -n "$_p" ] || _p=${BOSUN_TEST_ROOT:-}/var/lib/libvirt/images
  printf '%s' "$_p"
}

lv_vm_dir() { printf '%s/%s' "$(lv_default_pool_path)" "$1"; }

lv_vm_disks() {
  # The file of every <disk device='disk'> of a domain, one per line. CD-ROM and other devices are left out.
  $virsh_cmd dumpxml "$1" 2>/dev/null | sed 's/></>\n</g' | awk -v q="'" '
    /<disk[ >]/ { d=$0; next }
    /<\/disk>/ { d=""; next }
    d != "" && /<source / && d ~ /device=.disk./ {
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
  # Remove the definition, its NVRAM and any TPM state. --tpm needs libvirt 8.6; an older virsh is retried without it.
  _out=$(run_t $virsh_cmd undefine "$1" --nvram --managed-save --tpm 2>&1)
  _rc=$?
  [ "$_rc" -eq 0 ] && return 0
  case "$_out" in
    *'unrecognized option'*|*'Unknown option'*|*'unknown option'*)
      _out=$(run_t $virsh_cmd undefine "$1" --nvram --managed-save 2>&1); _rc=$?
      [ "$_rc" -eq 0 ] && return 0
      _out=$(run_t $virsh_cmd undefine "$1" --nvram 2>&1); _rc=$?
      [ "$_rc" -eq 0 ] && return 0 ;;
  esac
  printf '%s\n' "$_out" | sed -n '$p' | cut -c1-300
  return 1
}

lv_json_networks() {
  # A select value and label per libvirt network, plus every host bridge. "none" comes first, so a form can default to
  # it: the default NAT network is attached only when the owner picks it.
  printf '{"value":"none","label":"None (no network)"}'
  for _n in $($virsh_cmd net-list --all --name 2>/dev/null); do
    case "$_n" in ''|*[!A-Za-z0-9._-]*) continue ;; esac
    printf ',{"value":"network=%s","label":"%s (libvirt network)"}' "$(esc "$_n")" "$(esc "$_n")"
  done
  if have ip; then
    for _n in $(ip -o link show type bridge 2>/dev/null | sed -n 's/^[0-9]*: \([^:@]*\).*/\1/p'); do
      case "$_n" in ''|*[!A-Za-z0-9._-]*) continue ;; esac
      printf ',{"value":"bridge=%s","label":"%s (host bridge)"}' "$(esc "$_n")" "$(esc "$_n")"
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
  for _d in "${VM_ROOT}/var/lib/libvirt/images" "${VM_ROOT}/var/lib/libvirt/images/iso"; do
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
  # Prefer the first stderr line with ERROR; virt-install's last line is often a generic "otherwise, please restart"
  # hint. Strip a leading timestamp and the ERROR label, then cap the result.
  _err=$1
  _line=$(grep -i -m1 'ERROR' "$_err" 2>/dev/null | sed -n '1p')
  [ -n "$_line" ] || _line=$(sed -n '$p' "$_err" 2>/dev/null)
  printf '%s' "$_line" | sed -e 's/^[[:space:]]*//' -e 's/^\[[^]]*\][[:space:]]*//' \
    -e 's/^[0-9][0-9T:._-]*[[:space:]]*//' -e 's/^[0-9][0-9:._-]*[[:space:]]*//' \
    -e 's/^[Ee][Rr][Rr][Oo][Rr][[:space:]:]*//' | cut -c1-300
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
