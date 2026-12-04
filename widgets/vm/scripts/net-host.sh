#!/bin/sh
# Virtual Machines (Linux): create or delete a host bridge or VLAN interface and persist it through NetworkManager or
# netplan. This is the risky half of the Networks page: it can move the address of the NIC that carries the default route
# or Bosun's SSH session, so a change to such an interface needs i_understand=true AND is guarded by a detached rollback
# timer. The timer is armed BEFORE the change and restores the previous configuration after N seconds unless a *new*
# SSH connection runs net_confirm (the action's follow-up does that automatically; the page's button does it by hand). Bosun
# never edits a connection or netplan file it did not create, and refuses Docker- and libvirt-owned interfaces.
# The fragments (common.sh, net_common.sh) are included above this comment by the package.
fail() { printf 'ERROR: %s\n' "$*"; exit 1; }
step() { printf '[step] %s\n' "$*"; }
op=${BOSUN_PARAM_op:-}
name=${BOSUN_PARAM_name:-}
uplink=${BOSUN_PARAM_uplink:-}
stp=${BOSUN_PARAM_stp:-false}
vlan_filtering=${BOSUN_PARAM_vlan_filtering:-false}
parent=${BOSUN_PARAM_parent:-}
vlan_id=${BOSUN_PARAM_vlan_id:-}
bridge=${BOSUN_PARAM_bridge:-}
make_bridge=${BOSUN_PARAM_make_bridge:-true}
i_understand=${BOSUN_PARAM_i_understand:-false}
confirm_sec=${BOSUN_PARAM_confirm_sec:-90}
access=${BOSUN_PARAM_access:-}
[ "$access" = sudo ] || access=''
S=''
[ "$(id -u 2>/dev/null)" != 0 ] && have sudo && sudo -n true 2>/dev/null && S='sudo -n'

case "$op" in bridge_create|bridge_delete|vlan_create|vlan_delete) ;; *) fail 'unknown host network operation' ;; esac
case "$i_understand" in true|false) ;; *) fail 'i_understand must be true or false' ;; esac
case "$stp" in true|false) ;; *) fail 'stp must be true or false' ;; esac
case "$vlan_filtering" in true|false) ;; *) fail 'vlan_filtering must be true or false' ;; esac
case "$make_bridge" in true|false) ;; *) fail 'make_bridge must be true or false' ;; esac
case "$confirm_sec" in ''|*[!0-9]*) fail 'confirm_sec must be a whole number of seconds' ;; esac
[ "$confirm_sec" -ge 15 ] && [ "$confirm_sec" -le 600 ] || fail 'confirm_sec must be between 15 and 600 seconds'
wait_sec=${BOSUN_NET_WAIT_SEC:-30}
case "$wait_sec" in ''|*[!0-9]*) fail 'BOSUN_NET_WAIT_SEC must be a whole number of seconds' ;; esac
if [ "$op" = vlan_create ]; then
  if [ "$make_bridge" = true ]; then
    if [ -z "$bridge" ]; then case "$vlan_id" in ''|*[!0-9]*) ;; *) bridge="br-vlan$vlan_id" ;; esac; fi
  else
    bridge=''
  fi
fi

manager=unmanaged
if have nmcli && { [ -e "${VM_ROOT}/run/NetworkManager" ] || { have systemctl && systemctl is-active --quiet NetworkManager 2>/dev/null; }; }; then manager=networkmanager
elif [ -d "${VM_ROOT}/etc/netplan" ] && have netplan; then manager=netplan
fi
[ "$manager" != unmanaged ] || fail 'unsupported network manager: this host has neither NetworkManager nor netplan; Bosun will not edit files it did not create'

state_dir=${NC_STATE_DIR}
mkdir -p "$state_dir" 2>/dev/null || true
$S mkdir -p "$state_dir" 2>/dev/null || true
$S chmod 700 "$state_dir" 2>/dev/null || true
nc_prune_state "$state_dir"

ip_link_exists() { run ip link show "$1" >/dev/null 2>&1; }
ip_is_bridge() { run ip -o link show type bridge 2>/dev/null | sed -n 's/^[0-9]*: \([^:@]*\).*/\1/p' | grep -qx "$1"; }
ip_is_vlan() { run ip -o link show "$1" 2>/dev/null | grep -q 'vlan'; }
# Delete a live link with sudo; a silent failure here made a deleted VLAN stay up on the host.
ip_delete_link() {
  _link=$1; _type=${2:-}
  ip_link_exists "$_link" || return 0
  if [ -n "$_type" ]; then
    run $S ip link delete "$_link" type "$_type" >/dev/null 2>&1 || true
  else
    run $S ip link delete "$_link" >/dev/null 2>&1 || true
  fi
  ip_link_exists "$_link" && fail "could not delete the interface $_link (it is still present)"
  return 0
}
addr_rows_now() { run_t ip -j addr 2>/dev/null | nc_ip_addr_rows 2>/dev/null; }
mac_of() { printf '%s\n' "$(addr_rows_now)" | awk -F'|' -v n="$1" '$1 == n { print $2; exit }'; }
v4_of() { printf '%s\n' "$(addr_rows_now)" | awk -F'|' -v n="$1" '$1 == n { print $4; exit }'; }
default_if_now() { run_t ip -j route 2>/dev/null | nc_default_route_iface 2>/dev/null; }
default_gateway_now() { run ip route show default 2>/dev/null | awk '{ for (i = 1; i <= NF; i++) if ($i == "via") { print $(i + 1); exit } }'; }
ssh_if_now() {
  _server=$(printf '%s' "${SSH_CONNECTION:-}" | awk '{ print $3 }')
  [ -n "$_server" ] || return 0
  nc_ssh_iface "$_server" "$(addr_rows_now)"
}
touches_protected() {
  [ -n "$1" ] || return 1
  have ip || return 1
  _dr=$(default_if_now); [ -n "$_dr" ] && [ "$_dr" = "$1" ] && return 0
  _si=$(ssh_if_now); [ -n "$_si" ] && [ "$_si" = "$1" ] && return 0
  return 1
}
guard_owned() {
  case "$(nc_classify "$1")" in
    docker) fail "$1 is owned by Docker; Bosun will not touch it" ;;
    libvirt) fail "$1 is owned by libvirt; Bosun will not touch it" ;;
  esac
  return 0
}
guard_risky() {
  [ -n "$1" ] || return 0
  if touches_protected "$1"; then
    [ "$i_understand" = true ] || fail "$1 carries the default route or Bosun's SSH session; tick i_understand to change it, and the change is rolled back in ${confirm_sec}s unless confirmed"
  fi
  return 0
}
bridge_is_bosun() {
  case "$manager" in
    networkmanager) run nmcli connection show "bosun-$1" >/dev/null 2>&1 ;;
    netplan) [ -f "$(np_file "$1")" ] ;;
    *) return 1 ;;
  esac
}
guard_bridge_owned() {
  [ -n "$1" ] || return 0
  if ip_link_exists "$1" && ! bridge_is_bosun "$1"; then
    fail "the bridge $1 already exists and Bosun did not create it; refusing to change it"
  fi
  return 0
}

np_file() { printf '%s/etc/netplan/90-bosun-%s.yaml' "${VM_ROOT}" "$1"; }
# Netplan files are root:root 0600 on Ubuntu 24.04. Read them through the same elevation as every write; a file that
# cannot be read is a hard failure (status 2), never "no address here", or a static host would get dhcp4 on the bridge.
np_cat() { if [ -n "$S" ]; then $S cat "$1" 2>/dev/null; else cat "$1" 2>/dev/null; fi; }
# Whether the uplink has DHCPv6 enabled in a netplan file. The bridge has to repeat it; DHCPv4 identity is handled below.
np_uplink_dhcp6() {
  # Keep this loop variable separate from np_bridge_create's _f: the function runs in the caller's shell.
  for _nf in "${VM_ROOT}"/etc/netplan/*.yaml; do
    [ -f "$_nf" ] || continue
    _text=$(np_cat "$_nf") || return 2
    printf '%s\n' "$_text" | awk -v n="$1" '
      function ind(s,  i) { i = 0; while (substr(s, i + 1, 1) == " ") i++; return i }
      { raw = $0; sub(/#.*/, "", raw); if (raw ~ /^[[:space:]]*$/) next
        i = ind(raw); t = raw; sub(/^[[:space:]]*/, "", t)
        if (!inblk) { if (t == n ":") { inblk = 1; base = i } next }
        if (i <= base) { inblk = 0; next }
        if (t ~ /^dhcp6:[[:space:]]*true/) found = 1
      }
      END { exit(found ? 0 : 1) }
    ' && return 0
  done
  return 1
}
# The uplink's static addresses from the netplan files, or nothing when it uses DHCP (or no file names it).
np_uplink_static_addrs() {
  for _nf in "${VM_ROOT}"/etc/netplan/*.yaml; do
    [ -f "$_nf" ] || continue
    _text=$(np_cat "$_nf") || return 2
    printf '%s\n' "$_text" | awk -v n="$1" '
      function ind(s,  i) { i = 0; while (substr(s, i + 1, 1) == " ") i++; return i }
      { raw = $0; sub(/#.*/, "", raw); if (raw ~ /^[[:space:]]*$/) next
        i = ind(raw); t = raw; sub(/^[[:space:]]*/, "", t)
        if (!inblk) { if (t == n ":") { inblk = 1; base = i } next }
        if (i <= base) { inblk = 0; next }
        if (t ~ /^dhcp4:[[:space:]]*true/) dhcp = 1
        if (t ~ /^addresses:/) { instr = 1; next }
        if (instr) {
          if (t ~ /^- /) { a = t; sub(/^- /, "", a); gsub(/[\[\],]/, "", a); if (a != "") addrs[++na] = a }
          else instr = 0
        }
      }
      END {
        if (dhcp) exit 1
        for (i = 1; i <= na; i++) printf "%s%s", (i > 1 ? ", " : ""), addrs[i]
        if (na) printf "\n"
      }
    ' && return 0
  done
  return 1
}

# The DHCPv4 identity systemd-networkd used for the uplink. A lease's CLIENTID is either 01+MAC (mac identity) or
# ff+IAID+DUID (duid identity). Reusing it is the only way to get the same lease after moving the MAC to a bridge.
np_ifindex() { run ip -o link show dev "$1" 2>/dev/null | sed -n 's/^\([0-9][0-9]*\):.*/\1/p' | head -n 1; }
np_lease_clientid() {
  _idx=$(np_ifindex "$1"); [ -n "$_idx" ] || return 1
  _text=$(np_cat "${VM_ROOT}/run/systemd/netif/leases/$_idx") || return 1
  printf '%s\n' "$_text" | sed -n 's/^CLIENTID=//p' | head -n 1
}
# Print "mac " or "duid <iaid>" for the bridge's DHCPv4 configuration.
np_dhcp_identity() {
  _cid=$(np_lease_clientid "$1") || { printf 'mac '; return 0; }
  case "$_cid" in
    01*) printf 'mac ' ;;
    ff*)
      _hex=$(printf '%s' "$_cid" | cut -c3-10)
      printf '%s' "$_hex" | grep -Eq '^[0-9a-fA-F]{8}$' || { printf 'ERROR: cannot read the DHCP IAID for %s.\n' "$1" >&2; return 1; }
      _iaid=$(nc_hex_uint "$_hex") || { printf 'ERROR: cannot read the DHCP IAID for %s.\n' "$1" >&2; return 1; }
      printf 'duid %s' "$_iaid" ;;
    '') printf 'mac ' ;;
    *) printf 'ERROR: unsupported DHCP client identifier for %s.\n' "$1" >&2; return 1 ;;
  esac
}
np_dropin_dir() { printf '%s/etc/systemd/network/10-netplan-%s.network.d' "${VM_ROOT}" "$1"; }
np_write_dropin() {
  _dir=$(np_dropin_dir "$1"); _iaid=$2; _file="$_dir/50-bosun-dhcp.conf"
  # systemd-networkd reads these as the unprivileged systemd-network user. The drop-in has no secret, so it must be
  # world-readable; a 0600 file makes networkd ignore the whole .network and the bridge stays unmanaged.
  $S mkdir -p "$_dir" 2>/dev/null || mkdir -p "$_dir" 2>/dev/null || return 1
  $S chmod 0755 "$_dir" 2>/dev/null || chmod 0755 "$_dir" 2>/dev/null || return 1
  printf '[DHCPv4]\nClientIdentifier=duid\nIAID=%s\n' "$_iaid" \
    | $S sh -c "umask 022; cat > '$_file'" 2>/dev/null \
    || { printf '[DHCPv4]\nClientIdentifier=duid\nIAID=%s\n' "$_iaid" > "$_file"; } 2>/dev/null || return 1
  $S chmod 0644 "$_file" 2>/dev/null || chmod 0644 "$_file" 2>/dev/null || return 1
}
np_remove_dropin() {
  _dir=$(np_dropin_dir "$1")
  rm -rf "$_dir" 2>/dev/null || $S rm -rf "$_dir" 2>/dev/null || true
}
# systemd-networkd's setup state for a link (`unmanaged`, `configured`, ...), so a failed bridge can say why.
networkd_state() {
  _out=$(run networkctl --no-pager list "$1" 2>/dev/null)
  if [ -n "$_out" ]; then
    _line=$(printf '%s\n' "$_out" | awk -v n="$1" '$2 == n { print $NF; exit }')
    [ -n "$_line" ] && { printf '%s' "$_line"; return 0; }
  fi
  run networkctl --no-pager status "$1" 2>/dev/null | sed -n 's/^[[:space:]]*State:[[:space:]]*//p' | head -n 1
}
# The bridge must have the uplink's old address; otherwise the lease identity was not preserved and the host may be
# unreachable. Wait for DHCP, then let the caller run the rollback immediately. The output is the full reason.
wait_bridge_address() {
  _br=$1; _old=$2
  [ -n "$_old" ] && [ "$wait_sec" -gt 0 ] || return 0
  _until=$(( $(date +%s 2>/dev/null || printf 0) + wait_sec ))
  while :; do
    _new=$(v4_of "$_br")
    case ",$_new," in *",$_old,"*) return 0 ;; esac
    if [ "$(date +%s 2>/dev/null || printf 0)" -ge "$_until" ]; then
      if [ -n "$_new" ]; then
        printf 'the bridge got %s instead of %s' "$_new" "$_old"
      else
        _state=$(networkd_state "$_br")
        if [ -n "$_state" ]; then
          printf '%s is %s by systemd-networkd and has no IPv4 address (expected %s)' "$_br" "$_state" "$_old"
        else
          printf '%s has no IPv4 address (expected %s)' "$_br" "$_old"
        fi
      fi
      return 1
    fi
    sleep 1
  done
}

# ---- detached rollback -----------------------------------------------------------------------------------------
token="$(date +%s 2>/dev/null || printf 0)-$$"
restore="$state_dir/rollback-$token.sh"
deadline=$(( $(date +%s 2>/dev/null || printf 0) + confirm_sec ))
write_restore() {
  _body=$(cat)
  # The timer can fire while a slow action is still returning. A confirmed marker makes the rollback a no-op, and the
  # script removes its own files in both cases. The rollback marker lets net_confirm report that it was too late.
  _head=$(printf '#!/bin/sh\n# Bosun network rollback (detached).\nif [ -f %s ] || [ -f %s ]; then rm -f %s %s/pending; exit 0; fi\n' \
    "'$state_dir/confirmed-$token'" "'$state_dir/rolledback-$token'" "'$restore'" "'$state_dir'")
  _tail=$(printf 'printf %s > %s 2>/dev/null || true\nrm -f %s %s/pending\n' \
    "'rolled back\\n'" "'$state_dir/rolledback-$token'" "'$restore'" "'$state_dir'")
  ( umask 077; { printf '%s\n' "$_head"; printf '%s\n' "$_body"; printf '%s\n' "$_tail"; } > "$restore" ) 2>/dev/null \
    || printf '%s\n%s\n%s\n' "$_head" "$_body" "$_tail" | $S sh -c "umask 077; cat > '$restore'" 2>/dev/null || true
  chmod 700 "$restore" 2>/dev/null || $S chmod 700 "$restore" 2>/dev/null || true
}
start_watchdog() {
  _delay=${1:-$confirm_sec}; _suffix=${2:-}
  if have systemd-run; then
    # Ignore a restore script that has already been removed (a confirmed or immediate rollback): the unit must not
    # fail later just because its command is gone.
    run $S systemd-run --unit="bosun-net-$token$_suffix" --on-active="${_delay}s" --timer-property=AccuracySec=1s \
      /bin/sh -c "test ! -f '$restore' || /bin/sh '$restore'" >/dev/null 2>&1 && return 0
  fi
  if have setsid; then
    setsid sh -c "sleep $_delay; test ! -f '$restore' || $S /bin/sh '$restore'" </dev/null >/dev/null 2>&1 &
  else
    nohup sh -c "sleep $_delay; test ! -f '$restore' || $S /bin/sh '$restore'" </dev/null >/dev/null 2>&1 &
  fi
  return 0
}
stop_watchdog() {
  if have systemctl; then
    # systemd-run --on-active creates a transient timer, not only the service unit. -keep is the post-action timer.
    $S systemctl stop "bosun-net-$token.timer" "bosun-net-$token.service" "bosun-net-$token-keep.timer" "bosun-net-$token-keep.service" >/dev/null 2>&1 \
      || systemctl stop "bosun-net-$token.timer" "bosun-net-$token.service" "bosun-net-$token-keep.timer" "bosun-net-$token-keep.service" >/dev/null 2>&1 || true
    # A unit that already ran (and failed because its script was gone) stays in the failed list without this.
    $S systemctl reset-failed "bosun-net-$token.timer" "bosun-net-$token.service" "bosun-net-$token-keep.timer" "bosun-net-$token-keep.service" >/dev/null 2>&1 \
      || systemctl reset-failed "bosun-net-$token.timer" "bosun-net-$token.service" "bosun-net-$token-keep.timer" "bosun-net-$token-keep.service" >/dev/null 2>&1 || true
  fi
}
rollback_now() {
  $S /bin/sh "$restore" >/dev/null 2>&1 || /bin/sh "$restore" >/dev/null 2>&1 || true
  stop_watchdog
}
confirm_now() {
  ( umask 077; : > "$state_dir/confirmed-$token" ) 2>/dev/null || $S sh -c ": > '$state_dir/confirmed-$token'" 2>/dev/null || true
  rm -f "$state_dir/pending" 2>/dev/null || $S rm -f "$state_dir/pending" 2>/dev/null || true
  stop_watchdog
  printf 'CONFIRMED %s\n' "$token"
}
probe_ok() {
  have ip || return 0
  [ -n "$(default_if_now)" ] || return 1
  _server=$(printf '%s' "${SSH_CONNECTION:-}" | awk '{ print $3 }')
  if [ -n "$_server" ]; then
    _si=$(nc_ssh_iface "$_server" "$(addr_rows_now)")
    [ -n "$_si" ] || return 1
  fi
  return 0
}
arm_start() {
  # Arm the timer BEFORE the change, so a session drop during the change is still rolled back.
  write_restore
  ( umask 077; printf '%s|%s|%s\n' "$token" "$1" "$deadline" > "$state_dir/pending" ) 2>/dev/null \
    || $S sh -c "printf '%s|%s|%s\n' '$token' '$1' '$deadline' > '$state_dir/pending'" 2>/dev/null || true
  # Core runs the follow-up confirmation only for a staged change; print the signal before the change, so a dropped
  # session after it was applied still tells core which token to confirm.
  printf 'PENDING %s %s\n' "$token" "$confirm_sec"
  # The action itself may take up to the script timeout. The timer must not fire before it returns, so start a long
  # crash-safety timer now and replace it with the real confirm window in leave_pending.
  start_watchdog "$((confirm_sec + 360))"
}
leave_pending() {
  # Do not confirm here: the session that made the change may be the one that died. A new connection (the action's
  # follow-up net_confirm, or the page button) writes the marker; otherwise the detached timer restores the old config.
  # Reset the timer now, so the confirm window starts when the change has actually been applied.
  _pending=$(cat "$state_dir/pending" 2>/dev/null || $S cat "$state_dir/pending" 2>/dev/null || true)
  _desc=$(printf '%s' "$_pending" | awk -F'|' '{ print $2 }')
  deadline=$(( $(date +%s 2>/dev/null || printf 0) + confirm_sec ))
  ( umask 077; printf '%s|%s|%s\n' "$token" "$_desc" "$deadline" > "$state_dir/pending" ) 2>/dev/null \
    || $S sh -c "printf '%s|%s|%s\n' '$token' '$_desc' '$deadline' > '$state_dir/pending'" 2>/dev/null || true
  stop_watchdog
  start_watchdog "$confirm_sec" "-keep"
  printf 'DONE The change was applied; it is kept only after a new SSH connection confirms it (net_confirm) within %ss.\n' "$confirm_sec"
}
restore_for() {
  # The restore commands for the current operation, written before it is applied.
  case "$op" in
    bridge_create)
      case "$manager" in
        networkmanager)
          _orig=$(nm_uplink_conn "$uplink")
          printf 'nmcli connection delete %s >/dev/null 2>&1 || true\n' "'bosun-$name-port'"
          printf 'nmcli connection delete %s >/dev/null 2>&1 || true\n' "'bosun-$name'"
          [ -n "$_orig" ] && printf 'nmcli connection up %s >/dev/null 2>&1 || true\n' "'$_orig'"
          printf 'ip link delete %s type bridge >/dev/null 2>&1 || true\n' "'$name'"
          ;;
        netplan)
          printf 'rm -rf %s\n' "'$(np_dropin_dir "$name")'"
          printf 'rm -f %s\n' "'$(np_file "$name")'"
          # netplan apply never deletes a virtual link; delete the bridge first so the uplink is released, then let
          # netplan apply give the uplink its old address back.
          printf 'ip link delete %s type bridge >/dev/null 2>&1 || true\n' "'$name'"
          printf 'netplan apply >/dev/null 2>&1 || true\n'
          ;;
      esac ;;
    bridge_delete)
      case "$manager" in
        networkmanager)
          ORIG_CONN=''; [ -f "$state_dir/bridge-$name.env" ] && . "$state_dir/bridge-$name.env" 2>/dev/null || true
          [ -n "${ORIG_CONN:-}" ] && printf 'nmcli connection up %s >/dev/null 2>&1 || true\n' "'$ORIG_CONN'"
          ;;
        netplan)
          printf 'cp %s %s\n' "'$state_dir/backup-bridge-$name.yaml'" "'$(np_file "$name")'"
          [ -d "$state_dir/dropin-bridge-$name" ] && printf 'mkdir -p %s\ncp -a %s/. %s/\n' "'$(np_dropin_dir "$name")'" "'$state_dir/dropin-bridge-$name'" "'$(np_dropin_dir "$name")'"
          printf 'ip link show %s >/dev/null 2>&1 || ip link add name %s type bridge >/dev/null 2>&1 || true\n' "'$name'" "'$name'"
          printf 'ip link set %s up >/dev/null 2>&1 || true\n' "'$name'"
          printf 'netplan apply >/dev/null 2>&1 || true\n'
          ;;
      esac ;;
    vlan_create)
      _vif="$parent.$vlan_id"
      case "$manager" in
        networkmanager)
          printf 'nmcli connection delete %s >/dev/null 2>&1 || true\n' "'bosun-$_vif'"
          [ -n "$bridge" ] && printf 'nmcli connection delete %s >/dev/null 2>&1 || true\n' "'bosun-$bridge'"
          printf 'ip link delete %s >/dev/null 2>&1 || true\n' "'$_vif'"
          ;;
        netplan)
          printf 'rm -f %s\n' "'$(np_file "$_vif")'"
          # netplan apply does not delete virtual links; release and remove the bridge first, then the VLAN.
          [ -n "$bridge" ] && printf 'ip link delete %s type bridge >/dev/null 2>&1 || true\n' "'$bridge'"
          printf 'ip link delete %s >/dev/null 2>&1 || true\n' "'$_vif'"
          printf 'netplan apply >/dev/null 2>&1 || true\n'
          ;;
      esac ;;
    vlan_delete)
      _vif="$parent.$vlan_id"
      case "$manager" in
        networkmanager)
          printf 'nmcli connection add type vlan ifname %s con-name %s dev %s id %s >/dev/null 2>&1 || true\n' "'$_vif'" "'bosun-$_vif'" "'$parent'" "$vlan_id"
          if [ -n "$bridge" ]; then
            _br_mac=$(mac_of "$parent")
            printf 'nmcli connection add type bridge ifname %s con-name %s stp no >/dev/null 2>&1 || true\n' "'$bridge'" "'bosun-$bridge'"
            [ -n "$_br_mac" ] && printf 'nmcli connection modify %s bridge.mac-address %s >/dev/null 2>&1 || true\n' "'bosun-$bridge'" "'$_br_mac'"
            printf 'nmcli connection modify %s master %s slave-type bridge >/dev/null 2>&1 || true\n' "'bosun-$_vif'" "'$bridge'"
            printf 'nmcli connection up %s >/dev/null 2>&1 || true\n' "'bosun-$bridge'"
          else
            printf 'nmcli connection up %s >/dev/null 2>&1 || true\n' "'bosun-$_vif'"
          fi
          ;;
        netplan)
          printf 'cp %s %s\n' "'$state_dir/backup-vlan-$_vif.yaml'" "'$(np_file "$_vif")'"
          # Deleting a VLAN removes its live link too; recreate it (and its bridge) before netplan apply restores the file.
          printf 'ip link show %s >/dev/null 2>&1 || ip link add link %s name %s type vlan id %s >/dev/null 2>&1 || true\n' "'$_vif'" "'$parent'" "'$_vif'" "$vlan_id"
          if [ -n "$bridge" ]; then
            printf 'ip link show %s >/dev/null 2>&1 || ip link add name %s type bridge >/dev/null 2>&1 || true\n' "'$bridge'" "'$bridge'"
            printf 'ip link set %s master %s >/dev/null 2>&1 || true\n' "'$_vif'" "'$bridge'"
            printf 'ip link set %s up >/dev/null 2>&1 || true\n' "'$bridge'"
          fi
          printf 'ip link set %s up >/dev/null 2>&1 || true\n' "'$_vif'"
          printf 'netplan apply >/dev/null 2>&1 || true\n'
          ;;
      esac ;;
  esac
}

# ---- NetworkManager --------------------------------------------------------------------------------------------
nm_uplink_conn() { run nmcli -t -f NAME,DEVICE connection show --active 2>/dev/null | awk -F: -v d="$1" '$2 == d { print $1; exit }'; }
nm_field() { run nmcli -g "$2" connection show "$1" 2>/dev/null | head -n 1; }
nm_bridge_create() {
  if ip_link_exists "$name"; then
    ip_is_bridge && { printf 'DONE The bridge %s already exists; nothing changed.\n' "$name"; return 0; }
    fail "$name already exists and is not a bridge"
  fi
  _orig=''; _old_v4=''
  [ -n "$uplink" ] && { _orig=$(nm_uplink_conn "$uplink"); _old_v4=$(v4_of "$uplink"); }
  _orig_mac=''; [ -n "$uplink" ] && _orig_mac=$(mac_of "$uplink")
  _orig_client=''; _orig_iaid=''
  [ -n "$_orig" ] && { _orig_client=$(nm_field "$_orig" ipv4.dhcp-client-id); _orig_iaid=$(nm_field "$_orig" ipv4.dhcp-iaid); }
  step "creating the NetworkManager bridge bosun-$name"
  run nmcli connection add type bridge ifname "$name" con-name "bosun-$name" stp "$([ "$stp" = true ] && printf yes || printf no)" >/dev/null 2>&1 \
    || fail 'NetworkManager refused to create the bridge connection'
  if [ "$vlan_filtering" = true ]; then run nmcli connection modify "bosun-$name" bridge.vlan-filtering yes >/dev/null 2>&1 || true; fi
  [ -n "$_orig_mac" ] && { run nmcli connection modify "bosun-$name" bridge.mac-address "$_orig_mac" >/dev/null 2>&1 || true; }
  # Keep the uplink's DHCP identity, or make one from the MAC; NetworkManager otherwise sends a DUID and the router
  # gives the bridge a different lease than the NIC had.
  [ -n "$uplink" ] && { run nmcli connection modify "bosun-$name" ipv4.dhcp-client-id "${_orig_client:-mac}" >/dev/null 2>&1 || true; }
  [ -n "$_orig_iaid" ] && { run nmcli connection modify "bosun-$name" ipv4.dhcp-iaid "$_orig_iaid" >/dev/null 2>&1 || true; }
  if [ -n "$uplink" ]; then
    _orig_addr=$(nm_field "$_orig" ipv4.addresses); _orig_gw=$(nm_field "$_orig" ipv4.gateway)
    _orig_dns=$(nm_field "$_orig" ipv4.dns); _orig_method=$(nm_field "$_orig" ipv4.method)
    step "moving $uplink into the bridge $name"
    run nmcli connection add type ethernet ifname "$uplink" con-name "bosun-$name-port" master "$name" slave-type bridge >/dev/null 2>&1 \
      || fail "NetworkManager refused to make $uplink a port of $name"
    if [ -n "$_orig_addr" ] && [ "$_orig_method" != auto ]; then
      run nmcli connection modify "bosun-$name" ipv4.addresses "$_orig_addr" ipv4.method manual >/dev/null 2>&1 || true
      [ -n "$_orig_gw" ] && { run nmcli connection modify "bosun-$name" ipv4.gateway "$_orig_gw" >/dev/null 2>&1 || true; }
      [ -n "$_orig_dns" ] && { run nmcli connection modify "bosun-$name" ipv4.dns "$_orig_dns" >/dev/null 2>&1 || true; }
    fi
    [ -n "$_orig" ] && { run nmcli connection down "$_orig" >/dev/null 2>&1 || true; }
  fi
  run nmcli connection up "bosun-$name" >/dev/null 2>&1 || fail "NetworkManager could not bring up the bridge $name"
  if [ -n "$_old_v4" ] && ! _got=$(wait_bridge_address "$name" "${_old_v4%%,*}"); then
    rollback_now
    fail "${_got:-the bridge has no IPv4 address}; rolled back"
  fi
  changed=true
  ( umask 077; printf 'ORIG_CONN=%s\n' "'$_orig'" > "$state_dir/bridge-$name.env" ) 2>/dev/null || true
  printf 'DONE The bridge %s was created%s.\n' "$name" "$([ -n "$uplink" ] && printf " and $uplink was moved into it" || printf '')"
}
nm_bridge_delete() {
  if ! run nmcli connection show "bosun-$name" >/dev/null 2>&1; then
    if ip_link_exists "$name"; then fail "Bosun did not create the bridge $name; it will not delete it"; fi
    printf 'DONE The bridge %s does not exist; nothing changed.\n' "$name"; return 0
  fi
  _state="$state_dir/bridge-$name.env"; ORIG_CONN=''
  [ -f "$_state" ] && . "$_state" 2>/dev/null || true
  step "deleting the NetworkManager bridge $name"
  run nmcli connection delete "bosun-$name-port" >/dev/null 2>&1 || true
  run nmcli connection delete "bosun-$name" >/dev/null 2>&1 || true
  ip_delete_link "$name" bridge
  if [ -n "${ORIG_CONN:-}" ]; then run nmcli connection up "$ORIG_CONN" >/dev/null 2>&1 || true; fi
  rm -f "$_state" 2>/dev/null || $S rm -f "$_state" 2>/dev/null || true
  changed=true
  printf 'DONE The bridge %s was deleted%s.\n' "$name" "$([ -n "${ORIG_CONN:-}" ] && printf " and $ORIG_CONN was restored" || printf '')"
}
nm_vlan_create() {
  _vif="$parent.$vlan_id"
  if ip_link_exists "$_vif"; then
    ip_is_vlan && { printf 'DONE The VLAN interface %s already exists; nothing changed.\n' "$_vif"; return 0; }
    fail "$_vif already exists and is not a VLAN interface"
  fi
  step "creating the NetworkManager VLAN $_vif on $parent"
  run nmcli connection add type vlan ifname "$_vif" con-name "bosun-$_vif" dev "$parent" id "$vlan_id" >/dev/null 2>&1 \
    || fail "NetworkManager refused to create the VLAN interface $_vif"
  if [ -n "$bridge" ]; then
    run nmcli connection add type bridge ifname "$bridge" con-name "bosun-$bridge" stp no >/dev/null 2>&1 || true
    _parent_mac=$(mac_of "$parent"); [ -n "$_parent_mac" ] && { run nmcli connection modify "bosun-$bridge" bridge.mac-address "$_parent_mac" >/dev/null 2>&1 || true; }
    run nmcli connection modify "bosun-$_vif" master "$bridge" slave-type bridge >/dev/null 2>&1 || fail "NetworkManager refused to add $_vif to $bridge"
    run nmcli connection up "bosun-$bridge" >/dev/null 2>&1 || fail "NetworkManager could not bring up the bridge $bridge"
  else
    run nmcli connection up "bosun-$_vif" >/dev/null 2>&1 || fail "NetworkManager could not bring up $_vif"
  fi
  changed=true
  printf 'DONE The VLAN interface %s was created%s.\n' "$_vif" "$([ -n "$bridge" ] && printf " and the bridge $bridge was put on it" || printf '')"
}
nm_vlan_delete() {
  _vif="$parent.$vlan_id"
  if ! run nmcli connection show "bosun-$_vif" >/dev/null 2>&1; then
    if ip_link_exists "$_vif"; then fail "Bosun did not create the VLAN interface $_vif; it will not delete it"; fi
    printf 'DONE The VLAN interface %s does not exist; nothing changed.\n' "$_vif"; return 0
  fi
  step "deleting the NetworkManager VLAN $_vif"
  run nmcli connection delete "bosun-$_vif" >/dev/null 2>&1 || true
  [ -n "$bridge" ] && { run nmcli connection delete "bosun-$bridge" >/dev/null 2>&1 || true; }
  ip_delete_link "$_vif"
  changed=true
  printf 'DONE The VLAN interface %s was deleted.\n' "$_vif"
}

# ---- netplan ---------------------------------------------------------------------------------------------------
np_apply() { if [ -n "$S" ]; then run $S netplan apply; else run netplan apply; fi; }
np_write() {
  _f=$1
  _body=$(cat)
  ( umask 077; printf '%s\n' "$_body" > "$_f" ) 2>/dev/null \
    || printf '%s\n' "$_body" | $S sh -c "umask 077; cat > '$_f'"
}
np_bridge_create() {
  if ip_link_exists "$name"; then
    ip_is_bridge && { printf 'DONE The bridge %s already exists; nothing changed.\n' "$name"; return 0; }
    fail "$name already exists and is not a bridge"
  fi
  _f=$(np_file "$name")
  _mac=''; _v4=''; _gw=''; _dhcp6=false; _dhcp_kind=mac; _dhcp_iaid=''; _old_v4=''
  if [ -n "$uplink" ]; then
    _mac=$(mac_of "$uplink"); _old_v4=$(v4_of "$uplink")
    _v4=$(np_uplink_static_addrs "$uplink"); _st=$?
    [ "$_st" -le 1 ] || fail "cannot read the netplan files for $uplink; refusing to change $name"
    np_uplink_dhcp6 "$uplink"; _st=$?
    [ "$_st" -le 1 ] || fail "cannot read the netplan files for $uplink; refusing to change $name"
    [ "$_st" = 0 ] && _dhcp6=true
    _gw=$(default_gateway_now)
    if [ -z "$_v4" ]; then
      _identity=$(np_dhcp_identity "$uplink") || fail "cannot read the DHCP identity of $uplink; refusing to move its lease"
      set -- $_identity
      _dhcp_kind=${1:-mac}; _dhcp_iaid=${2:-}
    fi
  fi
  step "writing the netplan bridge file for $name"
  {
    printf 'network:\n  version: 2\n  bridges:\n    %s:\n' "$name"
    [ -n "$uplink" ] && printf '      interfaces: [%s]\n' "$uplink"
    # Keeping the uplink's MAC makes DHCP hand the same address back after the switch to the bridge.
    [ -n "$_mac" ] && printf '      macaddress: %s\n' "$_mac"
    if [ -n "$_v4" ]; then
      printf '      dhcp4: false\n      addresses: [%s]\n' "$_v4"
      [ -n "$_gw" ] && printf '      routes:\n        - to: default\n          via: %s\n' "$_gw"
    else
      printf '      dhcp4: %s\n' "$([ -n "$uplink" ] && printf true || printf false)"
      if [ -n "$uplink" ]; then
        # The normal case is mac; a lease obtained with the systemd-networkd DUID is overridden by the drop-in below.
        printf '      dhcp-identifier: mac\n'
        if [ "$_dhcp6" = true ]; then
          printf '      dhcp6: true\n'
        fi
      fi
    fi
    printf '      parameters:\n        stp: %s\n' "$stp"
    if [ -n "$uplink" ]; then
      # The uplink is a bridge port now; its own DHCP client must stop competing for the old address.
      printf '  ethernets:\n    %s:\n      dhcp4: false\n      dhcp6: false\n' "$uplink"
    fi
  } | np_write "$_f" || fail "cannot write $_f"
  if [ "$_dhcp_kind" = duid ]; then
    np_write_dropin "$name" "$_dhcp_iaid" || { rm -f "$_f" 2>/dev/null || $S rm -f "$_f" 2>/dev/null || true; fail "cannot write the DHCP identity drop-in for $name"; }
  fi
  np_apply || fail "netplan could not apply the bridge $name"
  if [ -n "$_old_v4" ] && ! _got=$(wait_bridge_address "$name" "${_old_v4%%,*}"); then
    rollback_now
    fail "${_got:-the bridge has no IPv4 address}; rolled back"
  fi
  changed=true
  printf 'DONE The bridge %s was created%s.\n' "$name" "$([ -n "$uplink" ] && printf " with $uplink in it" || printf '')"
}
np_bridge_delete() {
  _f=$(np_file "$name")
  [ -f "$_f" ] || fail "Bosun did not create the bridge $name; it will not delete it"
  step "removing the netplan bridge file for $name"
  rm -f "$_f" 2>/dev/null || $S rm -f "$_f"
  np_remove_dropin "$name"
  # netplan apply does not delete a virtual link whose definition is gone, and it cannot give the uplink its address
  # back while the uplink is still enslaved. Delete the bridge first, then apply the restored uplink config.
  ip_delete_link "$name" bridge
  np_apply || fail "netplan could not apply the removal of $name"
  changed=true
  printf 'DONE The bridge %s was deleted.\n' "$name"
}
np_vlan_create() {
  _vif="$parent.$vlan_id"
  if ip_link_exists "$_vif"; then
    ip_is_vlan && { printf 'DONE The VLAN interface %s already exists; nothing changed.\n' "$_vif"; return 0; }
    fail "$_vif already exists and is not a VLAN interface"
  fi
  _f=$(np_file "$_vif")
  step "writing the netplan VLAN file for $_vif"
  {
    printf 'network:\n  version: 2\n  vlans:\n    %s:\n      id: %s\n      link: %s\n' "$_vif" "$vlan_id" "$parent"
    [ -n "$bridge" ] && { _parent_mac=$(mac_of "$parent"); printf '  bridges:\n    %s:\n      interfaces: [%s]\n      dhcp4: true\n' "$bridge" "$_vif"; [ -n "$_parent_mac" ] && printf '      macaddress: %s\n' "$_parent_mac"; }
  } | np_write "$_f" || fail "cannot write $_f"
  np_apply || fail "netplan could not apply the VLAN $_vif"
  changed=true
  printf 'DONE The VLAN interface %s was created%s.\n' "$_vif" "$([ -n "$bridge" ] && printf " and the bridge $bridge was put on it" || printf '')"
}
np_vlan_delete() {
  _vif="$parent.$vlan_id"
  _f=$(np_file "$_vif")
  [ -f "$_f" ] || fail "Bosun did not create the VLAN interface $_vif; it will not delete it"
  step "removing the netplan VLAN file for $_vif"
  rm -f "$_f" 2>/dev/null || $S rm -f "$_f"
  # Delete the bridge first so the VLAN is no longer a bridge port, then the VLAN link; netplan apply cannot remove
  # virtual links whose definition is gone.
  [ -n "$bridge" ] && ip_delete_link "$bridge" bridge
  ip_delete_link "$_vif"
  np_apply || fail "netplan could not apply the removal of $_vif"
  changed=true
  printf 'DONE The VLAN interface %s was deleted.\n' "$_vif"
}

# ---- the operation ---------------------------------------------------------------------------------------------
risky=false
changed=false
case "$op" in
  bridge_create)
    nc_valid_ifname "$name" || fail 'invalid bridge name (letters, digits, dot, dash and underscore; 15 characters max)'
    [ -z "$uplink" ] || nc_valid_ifname "$uplink" || fail 'invalid uplink NIC name'
    guard_owned "$name"
    if [ -n "$uplink" ]; then guard_owned "$uplink"; guard_risky "$uplink"; touches_protected "$uplink" && risky=true; fi
    [ "$risky" = true ] && restore_for | arm_start "bridge_create $name (uplink $uplink)"
    step "creating bridge $name"
    case "$manager" in networkmanager) nm_bridge_create ;; netplan) np_bridge_create ;; esac
    [ "$risky" = true ] && { if [ "$changed" = true ]; then leave_pending; else confirm_now; fi; }
    ;;
  bridge_delete)
    nc_valid_ifname "$name" || fail 'invalid bridge name'
    case "$(nc_classify "$name")" in docker|libvirt) fail "$name is owned by Docker or libvirt; Bosun will not delete it" ;; esac
    if touches_protected "$name"; then
      [ "$i_understand" = true ] || fail "$name carries the default route or Bosun's SSH session; tick i_understand to delete it, and the change is rolled back in ${confirm_sec}s unless confirmed"
      risky=true
    fi
    if [ "$risky" = true ]; then
      if [ "$manager" = netplan ]; then
        _f=$(np_file "$name"); [ -f "$_f" ] && { cp "$_f" "$state_dir/backup-bridge-$name.yaml" 2>/dev/null || $S cp "$_f" "$state_dir/backup-bridge-$name.yaml" 2>/dev/null || true; }
        _drop=$(np_dropin_dir "$name"); [ -d "$_drop" ] && { rm -rf "$state_dir/dropin-bridge-$name" 2>/dev/null || $S rm -rf "$state_dir/dropin-bridge-$name" 2>/dev/null || true; cp -a "$_drop" "$state_dir/dropin-bridge-$name" 2>/dev/null || $S cp -a "$_drop" "$state_dir/dropin-bridge-$name" 2>/dev/null || true; }
      fi
      restore_for | arm_start "bridge_delete $name"
    fi
    case "$manager" in networkmanager) nm_bridge_delete ;; netplan) np_bridge_delete ;; esac
    [ "$risky" = true ] && { if [ "$changed" = true ]; then leave_pending; else confirm_now; fi; }
    ;;
  vlan_create)
    nc_valid_ifname "$parent" || fail 'invalid parent interface name'
    nc_valid_vlan "$vlan_id" || fail 'the VLAN id must be 1-4094'
    [ -z "$bridge" ] || nc_valid_ifname "$bridge" || fail 'invalid bridge name'
    guard_bridge_owned "$bridge"
    guard_owned "$parent"; guard_risky "$parent"; touches_protected "$parent" && risky=true
    [ "$risky" = true ] && restore_for | arm_start "vlan_create $parent.$vlan_id"
    step "creating VLAN $parent.$vlan_id"
    case "$manager" in networkmanager) nm_vlan_create ;; netplan) np_vlan_create ;; esac
    [ "$risky" = true ] && { if [ "$changed" = true ]; then leave_pending; else confirm_now; fi; }
    ;;
  vlan_delete)
    nc_valid_ifname "$parent" || fail 'invalid parent interface name'
    nc_valid_vlan "$vlan_id" || fail 'the VLAN id must be 1-4094'
    _vif="$parent.$vlan_id"
    _br=${bridge:-br-vlan$vlan_id}
    guard_bridge_owned "$_br"
    if touches_protected "$_vif" || { [ -n "$_br" ] && touches_protected "$_br"; }; then
      [ "$i_understand" = true ] || fail "$_vif or its bridge $_br carries the default route or Bosun's SSH session; tick i_understand to delete it, and the change is rolled back in ${confirm_sec}s unless confirmed"
      risky=true
    fi
    if [ "$risky" = true ]; then
      if [ "$manager" = netplan ]; then
        _f=$(np_file "$_vif"); [ -f "$_f" ] && { cp "$_f" "$state_dir/backup-vlan-$_vif.yaml" 2>/dev/null || $S cp "$_f" "$state_dir/backup-vlan-$_vif.yaml" 2>/dev/null || true; }
      fi
      restore_for | arm_start "vlan_delete $_vif"
    fi
    case "$manager" in networkmanager) nm_vlan_delete ;; netplan) np_vlan_delete ;; esac
    [ "$risky" = true ] && { if [ "$changed" = true ]; then leave_pending; else confirm_now; fi; }
    ;;
esac
exit 0
