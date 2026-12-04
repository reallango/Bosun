#!/bin/sh
# Virtual Machines (Linux): create, start, stop, delete and edit a libvirt network. These do not touch the host's own
# interfaces (no host-network risk): libvirt creates its own bridge (virbrN) or uses an existing host bridge/NIC for a
# macvtap network. Every value is validated before anything changes, `sudo -n` is the only way rights are raised, and a
# create for an identical existing network is a no-op success.
# The fragments (common.sh, net_common.sh) are included above this comment by the package.
fail() { printf 'ERROR: %s\n' "$*"; exit 1; }
op=${BOSUN_PARAM_op:-}
name=${BOSUN_PARAM_name:-}
mode=${BOSUN_PARAM_mode:-nat}
bridge=${BOSUN_PARAM_bridge:-}
nic=${BOSUN_PARAM_nic:-}
ipv4=${BOSUN_PARAM_ipv4:-}
dhcp_start=${BOSUN_PARAM_dhcp_start:-}
dhcp_end=${BOSUN_PARAM_dhcp_end:-}
autostart=${BOSUN_PARAM_autostart:-true}
start=${BOSUN_PARAM_start:-true}
force=${BOSUN_PARAM_force:-false}
access=${BOSUN_PARAM_access:-}
[ "$access" = sudo ] || access=''
virsh_cmd='virsh -c qemu:///system'
[ "$access" = sudo ] && virsh_cmd='sudo -n virsh -c qemu:///system'

nl_err() { printf '%s\n' "$1" | tr -d '\000-\037' | sed -n '$p' | cut -c1-300; }
NL_ERR=''
# Run one virsh command, keep its last stderr line in NL_ERR, and return its status.
nl_run() {
  _e=$(mktemp 2>/dev/null) || { NL_ERR=''; return 1; }
  if run_t $virsh_cmd "$@" >/dev/null 2>"$_e"; then rm -f "$_e"; NL_ERR=''; return 0; fi
  NL_ERR=$(nl_err "$(cat "$_e" 2>/dev/null)"); rm -f "$_e"; return 1
}
nl_dnsmasq_hint() { case "$1" in *dnsmasq*) printf ' Install dnsmasq-base (the DHCP/DNS helper libvirt needs) and start the network again.' ;; esac; }
case "$autostart" in true|false|'') ;; *) fail 'autostart must be true or false' ;; esac
case "$start" in true|false) ;; *) fail 'start must be true or false' ;; esac
case "$force" in true|false) ;; *) fail 'force must be true or false' ;; esac
case "$op" in net_create|net_start|net_stop|net_autostart|net_delete|net_edit) ;; *) fail 'unknown network operation' ;; esac
case "$name" in ''|*[!A-Za-z0-9._-]*|[!A-Za-z0-9]*) fail 'invalid network name (letters, digits, dot, dash and underscore; start with a letter or digit)' ;; esac
[ "${#name}" -le 63 ] || fail 'the network name may be at most 63 characters'
have virsh || fail 'virsh is not installed; run the install action first'
if ! run $virsh_cmd list --all >/dev/null 2>&1; then
  if [ "$access" != sudo ] && have sudo && run sudo -n virsh -c qemu:///system list --all >/dev/null 2>&1; then
    virsh_cmd='sudo -n virsh -c qemu:///system'
  else
    fail 'libvirt does not answer for this account (it is not in the libvirt group and has no passwordless sudo)'
  fi
fi

nl_exists() { run $virsh_cmd net-info "$1" >/dev/null 2>&1; }
# net-info prints one key per line; match the key's own line, not a later "Autostart: yes".
nl_active() { run $virsh_cmd net-info "$1" 2>/dev/null | grep -Eq '^[[:space:]]*Active:[[:space:]]*yes'; }
nl_autostart_on() { run $virsh_cmd net-info "$1" 2>/dev/null | grep -Eq '^[[:space:]]*Autostart:[[:space:]]*yes'; }
nl_vms() {
  # How many running/defined domains use the network. One domiflist per domain, capped so a large host is not killed.
  _c=0
  for _d in $(run $virsh_cmd list --all --name 2>/dev/null | sed '/^$/d' | head -n 60); do
    _hit=$(run $virsh_cmd domiflist "$_d" 2>/dev/null | awk -v n="$1" 'NR > 2 && NF >= 5 && $2 == "network" && $3 == n { print "1"; exit }')
    [ -n "$_hit" ] && _c=$(( _c + 1 ))
  done
  printf '%s' "$_c"
}

nl_xml() {
  # The network definition. Address, mask and DHCP range are only written for the modes that have a subnet.
  _addr=$(nc_cidr_address "$ipv4"); _mask=$(nc_cidr_netmask "$ipv4")
  printf '<network>\n  <name>%s</name>\n' "$name"
  case "$mode" in
    nat) printf "  <forward mode='nat'><nat><port start='1024' end='65535'/></nat></forward>\n" ;;
    routed) printf "  <forward mode='route'/>\n" ;;
    bridge) printf "  <forward mode='bridge'/>\n  <bridge name='%s'/>\n" "$bridge" ;;
    # A macvtap network: the interface belongs inside <forward>, not beside it.
    direct) printf "  <forward mode='bridge'><interface dev='%s'/></forward>\n" "$nic" ;;
    isolated) ;;
  esac
  case "$mode" in
    nat|routed|isolated)
      # An isolated network without an IPv4 address is a pure layer-2 switch and needs no dnsmasq.
      if [ -n "$ipv4" ]; then
        printf "  <ip address='%s' netmask='%s'>\n" "$_addr" "$_mask"
        [ -n "$dhcp_start" ] && [ -n "$dhcp_end" ] && printf "    <dhcp><range start='%s' end='%s'/></dhcp>\n" "$dhcp_start" "$dhcp_end"
        printf '  </ip>\n'
      fi ;;
  esac
  printf '</network>\n'
}

nl_defined_signature() {
  # The fields a repeated create compares, so an identical create is a no-op instead of a failure.
  _x=$(run $virsh_cmd net-dumpxml "$1" 2>/dev/null)
  _f=$(printf '%s\n' "$_x" | sed -n "s/.*<forward mode='\([^']*\)'.*/\1/p" | head -n 1)
  _b=$(printf '%s\n' "$_x" | sed -n "s/.*<bridge name='\([^']*\)'.*/\1/p" | head -n 1)
  _d=$(printf '%s\n' "$_x" | sed -n "s/.*<interface dev='\([^']*\)'.*/\1/p" | head -n 1)
  _i=$(printf '%s\n' "$_x" | sed -n "s/.*<ip address='\([^']*\)'.*/\1/p" | head -n 1)
  _s=$(printf '%s\n' "$_x" | sed -n "s/.*<range start='\([^']*\)'.*/\1/p" | head -n 1)
  _e=$(printf '%s\n' "$_x" | sed -n "s/.*<range [^>]*end='\([^']*\)'.*/\1/p" | head -n 1)
  _m=${_f:-isolated}; [ -n "$_d" ] && _m=direct
  case "$_m" in bridge) ;; *) _b='' ;; esac
  case "$_m" in direct) ;; *) _d='' ;; esac
  printf '%s|%s|%s|%s|%s|%s' "$_m" "$_b" "$_d" "$_i" "$_s" "$_e"
}
nl_desired_signature() { printf '%s|%s|%s|%s|%s|%s' "$mode" "$([ "$mode" = bridge ] && printf '%s' "$bridge")" "$([ "$mode" = direct ] && printf '%s' "$nic")" "$([ -n "$ipv4" ] && nc_cidr_address "$ipv4")" "$dhcp_start" "$dhcp_end"; }

case "$op" in
  net_create)
    case "$mode" in nat|routed|isolated|bridge|direct) ;; *) fail 'mode must be nat, routed, isolated, bridge or direct' ;; esac
    case "$mode" in
      nat|routed)
        [ -n "$ipv4" ] || fail 'give the IPv4 address and prefix for this network (for example 192.168.100.1/24)'
        nc_valid_cidr4 "$ipv4" || fail 'the IPv4 prefix is not valid (use address/prefix, for example 192.168.100.1/24)' ;;
      isolated)
        [ -z "$ipv4" ] || nc_valid_cidr4 "$ipv4" || fail 'the IPv4 prefix is not valid (use address/prefix, for example 192.168.100.1/24)' ;;
      bridge)
        [ -n "$bridge" ] || fail 'give the existing host bridge to forward to'
        nc_valid_ifname "$bridge" || fail 'invalid host bridge name'
        _own=$(nc_classify "$bridge")
        case "$_own" in docker|libvirt) fail "the bridge $bridge is owned by $_own; forward to a host bridge instead" ;; esac ;;
      direct)
        [ -n "$nic" ] || fail 'give the physical NIC to attach the network to'
        nc_valid_ifname "$nic" || fail 'invalid physical NIC name'
        _own=$(nc_classify "$nic")
        case "$_own" in docker|libvirt) fail "the NIC $nic is owned by $_own; choose a physical NIC" ;; esac
        [ -e "${VM_ROOT}/sys/class/net/$nic/device" ] || fail "$nic is not a physical NIC (no /sys/class/net/$nic/device); choose a physical NIC" ;;
    esac
    if [ -n "$dhcp_start" ] || [ -n "$dhcp_end" ]; then
      [ -n "$dhcp_start" ] && [ -n "$dhcp_end" ] || fail 'give both the first and the last address of the DHCP range'
      case "$mode" in nat|routed|isolated) ;; *) fail 'a DHCP range is only for nat, routed and isolated networks' ;; esac
      [ -n "$ipv4" ] || fail 'give an IPv4 address and prefix before a DHCP range; a network without an address is a pure layer-2 switch'
      nc_dhcp_ok "$dhcp_start" "$dhcp_end" "$ipv4" || fail 'the DHCP range must be inside the prefix, start before it ends, and avoid the network and broadcast addresses'
    fi
    _auto=true; [ "$autostart" = false ] && _auto=false
    _start_now=false; [ "$start" = true ] && _start_now=true
    if nl_exists "$name"; then
      want=$(nl_desired_signature)
      got=$(nl_defined_signature "$name")
      if [ "$want" = "$got" ]; then
        _did=''
        if [ "$_start_now" = true ] && ! nl_active "$name"; then
          if ! nl_run net-start "$name"; then
            fail "the network $name already exists but could not be started: ${NL_ERR:-no reason given}$(nl_dnsmasq_hint "$NL_ERR")"
          fi
          nl_active "$name" || fail "libvirt reported that $name started but it is not active; check 'virsh net-info $name'"
          _did=' started it'
        fi
        if [ "$_auto" = true ] && ! nl_autostart_on "$name"; then
          if nl_run net-autostart "$name"; then _did="$_did enabled autostart"; else printf 'NOTE: autostart could not be enabled for %s: %s\n' "$name" "${NL_ERR:-no reason given}"; fi
        fi
        printf 'DONE The network %s already exists with the same configuration;%s.\n' "$name" "${_did:- nothing changed}"
        exit 0
      fi
      fail "a network named $name already exists with a different configuration; delete it first or choose another name"
    fi
    _tmp=$(mktemp 2>/dev/null) || fail 'cannot create a temporary file'
    nl_xml > "$_tmp"
    if ! nl_run net-define "$_tmp"; then rm -f "$_tmp"; fail "libvirt refused the network definition: ${NL_ERR:-no reason given}"; fi
    rm -f "$_tmp"
    _auto_set=false
    if [ "$_auto" = true ]; then
      if nl_run net-autostart "$name"; then _auto_set=true; else printf 'NOTE: autostart could not be enabled for %s: %s\n' "$name" "${NL_ERR:-no reason given}"; fi
    fi
    _started=false
    if [ "$_start_now" = true ]; then
      if ! nl_run net-start "$name"; then
        fail "the network $name was defined but it could not start: ${NL_ERR:-no reason given}$(nl_dnsmasq_hint "$NL_ERR")"
      fi
      nl_active "$name" || fail "libvirt reported that $name started but it is not active; check 'virsh net-info $name'"
      _started=true
    fi
    _what=' defined'
    [ "$_auto_set" = true ] && _what="$_what, set to autostart"
    [ "$_started" = true ] && _what="$_what, started"
    printf 'DONE The %s network %s was%s.\n' "$mode" "$name" "$_what"
    case "$mode" in
      nat|routed) printf 'NAT and routed networks add firewall rules; on a host running Docker, check that the subnet does not overlap a Docker network.\n' ;;
    esac
    ;;
  net_start)
    nl_exists "$name" || fail "no network named $name was found"
    if nl_active "$name"; then printf 'DONE The network %s is already running; nothing changed.\n' "$name"; exit 0; fi
    if ! nl_run net-start "$name"; then fail "libvirt could not start the network $name: ${NL_ERR:-no reason given}$(nl_dnsmasq_hint "$NL_ERR")"; fi
    nl_active "$name" || fail "libvirt reported that $name started but it is not active; check 'virsh net-info $name'"
    printf 'DONE The network %s was started.\n' "$name"
    ;;
  net_stop)
    nl_exists "$name" || fail "no network named $name was found"
    if ! nl_active "$name"; then printf 'DONE The network %s is already stopped; nothing changed.\n' "$name"; exit 0; fi
    _v=$(nl_vms "$name")
    [ "$_v" -gt 0 ] && [ "$force" != true ] && fail "$_v VM(s) use the network $name; stop them first, or pass force"
    if ! nl_run net-destroy "$name"; then fail "libvirt could not stop the network $name: ${NL_ERR:-no reason given}"; fi
    printf 'DONE The network %s was stopped.\n' "$name"
    ;;
  net_autostart)
    nl_exists "$name" || fail "no network named $name was found"
    [ "$autostart" = true ] || [ "$autostart" = false ] || fail 'choose true or false for autostart'
    if [ "$autostart" = true ]; then
      nl_autostart_on "$name" && { printf 'DONE The network %s already starts at boot; nothing changed.\n' "$name"; exit 0; }
      nl_run net-autostart "$name" || fail "libvirt could not enable autostart for $name: ${NL_ERR:-no reason given}"
      printf 'DONE The network %s will start at boot.\n' "$name"
    else
      nl_autostart_on "$name" || { printf 'DONE The network %s already does not start at boot; nothing changed.\n' "$name"; exit 0; }
      nl_run net-autostart "$name" --disable || fail "libvirt could not disable autostart for $name: ${NL_ERR:-no reason given}"
      printf 'DONE The network %s will not start at boot.\n' "$name"
    fi
    ;;
  net_delete)
    nl_exists "$name" || { printf 'DONE No network named %s exists; nothing changed.\n' "$name"; exit 0; }
    _v=$(nl_vms "$name")
    [ "$_v" -gt 0 ] && [ "$force" != true ] && fail "$_v VM(s) use the network $name; delete them or move their adapters first, or pass force"
    nl_active "$name" && nl_run net-destroy "$name"
    if ! nl_run net-undefine "$name"; then fail "libvirt could not delete the network $name: ${NL_ERR:-no reason given}"; fi
    printf 'DONE The network %s was deleted.\n' "$name"
    ;;
  net_edit)
    nl_exists "$name" || fail "no network named $name was found"
    _changes=''
    if [ "$autostart" != "" ]; then
      if [ "$autostart" = true ] && ! nl_autostart_on "$name"; then
        nl_run net-autostart "$name" || fail "libvirt could not enable autostart for $name: ${NL_ERR:-no reason given}"
        _changes="$_changes autostart on;"
      fi
      if [ "$autostart" = false ] && nl_autostart_on "$name"; then
        nl_run net-autostart "$name" --disable || fail "libvirt could not disable autostart for $name: ${NL_ERR:-no reason given}"
        _changes="$_changes autostart off;"
      fi
    fi
    if [ -n "$dhcp_start" ] || [ -n "$dhcp_end" ]; then
      [ -n "$dhcp_start" ] && [ -n "$dhcp_end" ] || fail 'give both the first and the last address of the DHCP range'
      _cur=$(nl_defined_signature "$name")
      _i=$(printf '%s' "$_cur" | cut -d'|' -f4)
      [ -n "$_i" ] || fail 'this network has no IPv4 subnet to change the DHCP range of'
      _xml=$(run $virsh_cmd net-dumpxml "$name" 2>/dev/null)
      _mask=$(printf '%s\n' "$_xml" | sed -n "s/.*<ip [^>]*netmask='\([^']*\)'.*/\1/p" | head -n 1)
      _len=$(nc_mask_to_len "$_mask"); case "$_len" in ''|*[!0-9]*) _len=24 ;; esac
      nc_dhcp_ok "$dhcp_start" "$dhcp_end" "$_i/$_len" || fail 'the DHCP range must be inside the network prefix, start before it ends, and avoid the network and broadcast addresses'
      # net-update --live needs a running network; --config alone edits an inactive one.
      _flags='--config'; nl_active "$name" && _flags='--live --config'
      # Remove every existing range, not only the first one, so an edited network never ends up with two ranges.
      _ranges=$(printf '%s\n' "$_xml" | tr '<' '\n' | sed -n "s/^range start='\([^']*\)' end='\([^']*\)'.*/\1 \2/p")
      if [ -n "$_ranges" ]; then
        printf '%s\n' "$_ranges" | while read -r _rs _re; do
          [ -n "$_rs" ] || continue
          nl_run net-update "$name" delete ip-dhcp-range "<range start='$_rs' end='$_re'/>" $_flags \
            || nl_run net-update "$name" delete ip-dhcp-range "<range start='$_rs' end='$_re'/>" --config \
            || nl_run net-update "$name" delete ip-dhcp-range "<range start='$_rs' end='$_re'/>" --live \
            || true
        done
      fi
      if ! nl_run net-update "$name" add ip-dhcp-range "<range start='$dhcp_start' end='$dhcp_end'/>" $_flags; then
        fail "libvirt refused the new DHCP range: ${NL_ERR:-no reason given}"
      fi
      _changes="$_changes DHCP $dhcp_start-$dhcp_end;"
    fi
    [ -n "$_changes" ] || { printf 'DONE Nothing to change.\n'; exit 0; }
    printf 'DONE Changed %s %s\n' "$name" "${_changes# }"
    ;;
esac
exit 0
