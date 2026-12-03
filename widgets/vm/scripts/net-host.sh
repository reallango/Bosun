#!/bin/sh
# Virtual Machines (Linux): create or delete a host bridge or VLAN interface and persist it through NetworkManager or
# netplan. This is the risky half of the Networks page: it can move the address of the NIC that carries the default route
# or Bosun's SSH session, so a change to such an interface needs i_understand=true AND is guarded by a detached rollback
# timer. The timer is armed BEFORE the change and restores the previous configuration after N seconds unless the change
# is confirmed (the job confirms itself once it sees the host still answers; net_confirm can confirm explicitly). Bosun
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
case "$confirm_sec" in ''|*[!0-9]*) fail 'confirm_sec must be a whole number of seconds' ;; esac
[ "$confirm_sec" -ge 15 ] && [ "$confirm_sec" -le 600 ] || fail 'confirm_sec must be between 15 and 600 seconds'

manager=unmanaged
if have nmcli && { [ -e "${VM_ROOT}/run/NetworkManager" ] || { have systemctl && systemctl is-active --quiet NetworkManager 2>/dev/null; }; }; then manager=networkmanager
elif [ -d "${VM_ROOT}/etc/netplan" ] && have netplan; then manager=netplan
fi
[ "$manager" != unmanaged ] || fail 'unsupported network manager: this host has neither NetworkManager nor netplan; Bosun will not edit files it did not create'

state_dir=${NC_STATE_DIR}
mkdir -p "$state_dir" 2>/dev/null || true
$S mkdir -p "$state_dir" 2>/dev/null || true
$S chmod 700 "$state_dir" 2>/dev/null || true

ip_link_exists() { run ip link show "$1" >/dev/null 2>&1; }
ip_is_bridge() { run ip -o link show type bridge 2>/dev/null | sed -n 's/^[0-9]*: \([^:@]*\).*/\1/p' | grep -qx "$1"; }
ip_is_vlan() { run ip -o link show "$1" 2>/dev/null | grep -q 'vlan'; }
addr_rows_now() { run_t ip -j addr 2>/dev/null | nc_ip_addr_rows 2>/dev/null; }
default_if_now() { run_t ip -j route 2>/dev/null | nc_default_route_iface 2>/dev/null; }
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

np_file() { printf '%s/etc/netplan/90-bosun-%s.yaml' "${VM_ROOT}" "$1"; }

# ---- detached rollback -----------------------------------------------------------------------------------------
token="$(date +%s 2>/dev/null || printf 0)-$$"
restore="$state_dir/rollback-$token.sh"
deadline=$(( $(date +%s 2>/dev/null || printf 0) + confirm_sec ))
write_restore() {
  _body=$(cat)
  ( umask 077; { printf '#!/bin/sh\n# Bosun network rollback (detached).\n'; printf '%s\n' "$_body"; } > "$restore" ) 2>/dev/null \
    || printf '#!/bin/sh\n%s\n' "$_body" | $S sh -c "umask 077; cat > '$restore'" 2>/dev/null || true
  chmod 700 "$restore" 2>/dev/null || $S chmod 700 "$restore" 2>/dev/null || true
}
start_watchdog() {
  if have systemd-run; then
    run $S systemd-run --unit="bosun-net-$token" --on-active="$confirm_sec" --timer-property=AccuracySec=1s /bin/sh "$restore" >/dev/null 2>&1 && return 0
  fi
  if have setsid; then
    setsid sh -c "sleep $confirm_sec; $S /bin/sh '$restore'" </dev/null >/dev/null 2>&1 &
  else
    nohup sh -c "sleep $confirm_sec; $S /bin/sh '$restore'" </dev/null >/dev/null 2>&1 &
  fi
  return 0
}
stop_watchdog() { if have systemctl; then systemctl stop "bosun-net-$token" >/dev/null 2>&1 || true; fi; }
confirm_now() {
  ( umask 077; : > "$state_dir/confirmed-$token" ) 2>/dev/null || $S sh -c ": > '$state_dir/confirmed-$token'" 2>/dev/null || true
  rm -f "$state_dir/pending" 2>/dev/null || $S rm -f "$state_dir/pending" 2>/dev/null || true
  stop_watchdog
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
  start_watchdog
}
finish_rollback() {
  if probe_ok; then
    confirm_now
    printf 'DONE The change was applied and kept (the host still has a default route and Bosun can reach it).\n'
  else
    step 'the host no longer answers as expected; rolling back now'
    /bin/sh "$restore" >/dev/null 2>&1 || $S /bin/sh "$restore" >/dev/null 2>&1 || true
    rm -f "$state_dir/pending" 2>/dev/null || true
    fail 'the change cut the host off (no default route or no SSH address); the previous configuration was restored'
  fi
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
          printf 'rm -f %s\n' "'$(np_file "$name")'"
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
          printf 'netplan apply >/dev/null 2>&1 || true\n'
          ;;
      esac ;;
    vlan_delete)
      _vif="$parent.$vlan_id"
      case "$manager" in
        networkmanager)
          printf 'nmcli connection add type vlan ifname %s con-name %s dev %s id %s >/dev/null 2>&1 || true\n' "'$_vif'" "'bosun-$_vif'" "'$parent'" "$vlan_id"
          printf 'nmcli connection up %s >/dev/null 2>&1 || true\n' "'bosun-$_vif'"
          ;;
        netplan)
          printf 'cp %s %s\n' "'$state_dir/backup-vlan-$_vif.yaml'" "'$(np_file "$_vif")'"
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
  _orig=''
  [ -n "$uplink" ] && _orig=$(nm_uplink_conn "$uplink")
  step "creating the NetworkManager bridge bosun-$name"
  run nmcli connection add type bridge ifname "$name" con-name "bosun-$name" stp "$([ "$stp" = true ] && printf yes || printf no)" >/dev/null 2>&1 \
    || fail 'NetworkManager refused to create the bridge connection'
  if [ "$vlan_filtering" = true ]; then run nmcli connection modify "bosun-$name" bridge.vlan-filtering yes >/dev/null 2>&1 || true; fi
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
  ip_link_exists "$_vif" && { run ip link delete "$_vif" >/dev/null 2>&1 || true; }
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
  step "writing the netplan bridge file for $name"
  {
    printf 'network:\n  version: 2\n  bridges:\n    %s:\n' "$name"
    [ -n "$uplink" ] && printf '      interfaces: [%s]\n' "$uplink"
    printf '      dhcp4: %s\n      parameters:\n        stp: %s\n' "$([ -n "$uplink" ] && printf true || printf false)" "$stp"
  } | np_write "$_f" || fail "cannot write $_f"
  np_apply || fail "netplan could not apply the bridge $name"
  changed=true
  printf 'DONE The bridge %s was created%s.\n' "$name" "$([ -n "$uplink" ] && printf " with $uplink in it" || printf '')"
}
np_bridge_delete() {
  _f=$(np_file "$name")
  [ -f "$_f" ] || fail "Bosun did not create the bridge $name; it will not delete it"
  step "removing the netplan bridge file for $name"
  rm -f "$_f" 2>/dev/null || $S rm -f "$_f"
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
    [ -n "$bridge" ] && printf '  bridges:\n    %s:\n      interfaces: [%s]\n      dhcp4: true\n' "$bridge" "$_vif"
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
    [ "$risky" = true ] && { if [ "$changed" = true ]; then finish_rollback; else confirm_now; fi; }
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
      fi
      restore_for | arm_start "bridge_delete $name"
    fi
    case "$manager" in networkmanager) nm_bridge_delete ;; netplan) np_bridge_delete ;; esac
    [ "$risky" = true ] && { if [ "$changed" = true ]; then finish_rollback; else confirm_now; fi; }
    ;;
  vlan_create)
    nc_valid_ifname "$parent" || fail 'invalid parent interface name'
    nc_valid_vlan "$vlan_id" || fail 'the VLAN id must be 1-4094'
    [ -z "$bridge" ] || nc_valid_ifname "$bridge" || fail 'invalid bridge name'
    guard_owned "$parent"; guard_risky "$parent"; touches_protected "$parent" && risky=true
    [ "$risky" = true ] && restore_for | arm_start "vlan_create $parent.$vlan_id"
    step "creating VLAN $parent.$vlan_id"
    case "$manager" in networkmanager) nm_vlan_create ;; netplan) np_vlan_create ;; esac
    [ "$risky" = true ] && { if [ "$changed" = true ]; then finish_rollback; else confirm_now; fi; }
    ;;
  vlan_delete)
    nc_valid_ifname "$parent" || fail 'invalid parent interface name'
    nc_valid_vlan "$vlan_id" || fail 'the VLAN id must be 1-4094'
    _vif="$parent.$vlan_id"
    if touches_protected "$_vif"; then
      [ "$i_understand" = true ] || fail "$_vif carries the default route or Bosun's SSH session; tick i_understand to delete it, and the change is rolled back in ${confirm_sec}s unless confirmed"
      risky=true
    fi
    if [ "$risky" = true ]; then
      if [ "$manager" = netplan ]; then
        _f=$(np_file "$_vif"); [ -f "$_f" ] && { cp "$_f" "$state_dir/backup-vlan-$_vif.yaml" 2>/dev/null || $S cp "$_f" "$state_dir/backup-vlan-$_vif.yaml" 2>/dev/null || true; }
      fi
      restore_for | arm_start "vlan_delete $_vif"
    fi
    case "$manager" in networkmanager) nm_vlan_delete ;; netplan) np_vlan_delete ;; esac
    [ "$risky" = true ] && { if [ "$changed" = true ]; then finish_rollback; else confirm_now; fi; }
    ;;
esac
exit 0
