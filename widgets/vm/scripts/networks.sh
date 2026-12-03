#!/bin/sh
# Virtual Machines (Linux): the host's networks, as the Networks page reads them. Read-only. It lists the physical
# NICs and bonds, Linux bridges, VLAN interfaces, libvirt networks and Open vSwitch bridges, says which manager owns each
# interface, and marks the ones Docker or libvirt own (and the ones that carry the default route or Bosun's SSH session)
# as protected. Every probe has a short timeout and rights are raised with `sudo -n` only.
# The fragments (common.sh, net_common.sh) are included above this comment by the package.
# One JSON object; see README "Host networks".
access=${BOSUN_PARAM_access:-}
[ "$access" = sudo ] || access=''
S=''
[ "$(id -u 2>/dev/null)" != 0 ] && have sudo && sudo -n true 2>/dev/null && S='sudo -n'
virsh_cmd='virsh -c qemu:///system'
[ "$access" = sudo ] && virsh_cmd='sudo -n virsh -c qemu:///system'

now=$(date +%s 2>/dev/null || printf 0)
have_ip=false; have ip && have_ip=true
addr_rows=''; link_rows=''; default_if=''; ssh_if=''
if [ "$have_ip" = true ]; then
  addr_rows=$(run_t ip -j addr 2>/dev/null | nc_ip_addr_rows 2>/dev/null)
  link_rows=$(run_t ip -j -d link 2>/dev/null | nc_ip_link_rows 2>/dev/null)
  default_if=$(run_t ip -j route 2>/dev/null | nc_default_route_iface 2>/dev/null)
  ssh_server=$(printf '%s' "${SSH_CONNECTION:-}" | awk '{ print $3 }')
  [ -n "$ssh_server" ] && ssh_if=$(nc_ssh_iface "$ssh_server" "$addr_rows")
fi
ssh_if=${ssh_if:-}
default_if=${default_if:-}

# Which manager owns the host's interfaces. NetworkManager wins when it is running; then netplan+systemd-networkd;
# then ifupdown. Anything else is reported as unmanaged, and the host actions refuse to persist on it.
manager=unmanaged; manager_source='unmanaged'
if have nmcli && { [ -e "${VM_ROOT}/run/NetworkManager" ] || { have systemctl && systemctl is-active --quiet NetworkManager 2>/dev/null; }; }; then
  manager=networkmanager; manager_source='NetworkManager'
elif [ -d "${VM_ROOT}/etc/netplan" ] && have netplan; then
  manager=netplan; manager_source='netplan + systemd-networkd'
elif [ -e "${VM_ROOT}/etc/network/interfaces" ]; then
  manager=ifupdown; manager_source='ifupdown (/etc/network/interfaces)'
fi

speed_of() {
  _s=$(cat "${VM_ROOT}/sys/class/net/$1/speed" 2>/dev/null | tr -d ' ')
  case "$_s" in ''|*[!0-9]*) printf '' ;; *) printf '%s' "$_s" ;; esac
}
members_of() {
  printf '%s\n' "$link_rows" | awk -F'|' -v b="$1" '$3 == b { print $1 }' | paste -sd, - 2>/dev/null || true
}
link_kind() { printf '%s\n' "$link_rows" | awk -F'|' -v n="$1" '$1 == n { print $2; exit }'; }
link_master() { printf '%s\n' "$link_rows" | awk -F'|' -v n="$1" '$1 == n { print $3; exit }'; }
link_vlan_id() { printf '%s\n' "$link_rows" | awk -F'|' -v n="$1" '$1 == n { print $4; exit }'; }
link_vlan_parent() { printf '%s\n' "$link_rows" | awk -F'|' -v n="$1" '$1 == n { print $5; exit }'; }
addr_v4() { printf '%s\n' "$addr_rows" | awk -F'|' -v n="$1" '$1 == n { print $4; exit }'; }
addr_v6() { printf '%s\n' "$addr_rows" | awk -F'|' -v n="$1" '$1 == n { print $5; exit }'; }
addr_mac() { printf '%s\n' "$addr_rows" | awk -F'|' -v n="$1" '$1 == n { print $2; exit }'; }
addr_state() { printf '%s\n' "$addr_rows" | awk -F'|' -v n="$1" '$1 == n { print $3; exit }'; }

iface_json() {
  # name kind -> one row object. `kind` is nic, bond, bridge or vlan; a vlan also carries parent/vlan_id.
  _n=$1; _kind=$2
  _owned=$(nc_classify "$_n")
  _def=false; [ "$_n" = "$default_if" ] && _def=true
  _ssh=false; [ "$_n" = "$ssh_if" ] && _ssh=true
  _reason=$(nc_protected_reason "$_n" "$_owned" "$_def" "$_ssh")
  _prot=false; [ -n "$_reason" ] && _prot=true
  _def_text=$([ "$_def" = true ] && printf Yes || printf No)
  _ssh_text=$([ "$_ssh" = true ] && printf Yes || printf No)
  _prot_text=$([ "$_prot" = true ] && printf Yes || printf No)
  _extra=''
  case "$_kind" in
    bridge) _members=$(members_of "$_n"); _extra=",\"members\":[$(printf '%s' "$_members" | awk -F, '{ for (i = 1; i <= NF; i++) if ($i != "") printf "%s\"%s\"", (i > 1 ? "," : ""), $i }')],\"stp\":false,\"stp_text\":\"No\",\"vlan_filtering\":false,\"vlan_filtering_text\":\"No\"" ;;
    vlan) _parent=$(link_vlan_parent "$_n"); _vid=$(link_vlan_id "$_n"); _extra=",\"parent\":\"$(esc "$_parent")\",\"vlan_id\":$(num "$_vid"),\"master\":\"$(esc "$(link_master "$_n")")\" " ;;
    bond) _members=$(members_of "$_n"); _extra=",\"members\":[$(printf '%s' "$_members" | awk -F, '{ for (i = 1; i <= NF; i++) if ($i != "") printf "%s\"%s\"", (i > 1 ? "," : ""), $i }')]" ;;
  esac
  _speed=$(speed_of "$_n")
  _v4=$(addr_v4 "$_n"); _v6=$(addr_v6 "$_n")
  printf '{"name":"%s","kind":"%s","mac":"%s","state":"%s","speed":%s,"ipv4":[%s],"ipv6":[%s],"ipv4_text":"%s","ipv6_text":"%s","default_route":%s,"default_route_text":"%s","ssh":%s,"ssh_text":"%s","owned_by":"%s","protected":%s,"protected_text":"%s","reason":"%s","manager":"%s"%s}' \
    "$(esc "$_n")" "$_kind" "$(esc "$(addr_mac "$_n")")" "$(esc "$(addr_state "$_n")")" "$(jnum "$_speed")" \
    "$(csv_json "$_v4")" "$(csv_json "$_v6")" "$(esc "$(printf '%s' "$_v4" | tr ',' ' ')")" "$(esc "$(printf '%s' "$_v6" | tr ',' ' ')")" \
    "$(bool "$_def")" "$_def_text" "$(bool "$_ssh")" "$_ssh_text" "$_owned" "$(bool "$_prot")" "$_prot_text" "$(esc "$_reason")" \
    "$([ "$_owned" = system ] || [ "$_owned" = bosun ] && printf '%s' "$manager" || printf 'unmanaged')" "$_extra"
}
csv_json() {
  printf '%s' "$1" | awk -F, '{ for (i = 1; i <= NF; i++) if ($i != "") printf "%s\"%s\"", (i > 1 ? "," : ""), $i }'
}

nics=''; virtual=''; bridges=''; vlans=''; bonds=''; direct_nics=''; host_bridges=''; vlan_parents=''
if [ -n "$addr_rows" ]; then
  while IFS='|' read -r _n _mac _state _v4 _v6; do
    [ -n "$_n" ] || continue
    [ "$_n" = lo ] && continue
    case "$_n" in
      vnet*|macvtap*|veth*|tap*|tun*) virtual="${virtual}${virtual:+,}$(iface_json "$_n" virtual)"; continue ;;
    esac
    _kind=$(link_kind "$_n")
    case "$_kind" in
      bridge) continue ;;
      vlan) vlans="${vlans}${vlans:+,}$(iface_json "$_n" vlan)"; continue ;;
      bond) bonds="${bonds}${bonds:+,}$(iface_json "$_n" bond)"; nics="${nics}${nics:+,}$(iface_json "$_n" bond)"; vlan_parents="${vlan_parents}${vlan_parents:+,}{\"name\":\"$(esc "$_n")\",\"label\":\"$(esc "$_n")\"}"; continue ;;
      tun|tap|veth|macvtap|ipvlan) virtual="${virtual}${virtual:+,}$(iface_json "$_n" virtual)"; continue ;;
      ''|ether|device)
        _label="$_n"; [ "$_n" = "$default_if" ] && _label="$_n (default route)"; [ "$_n" = "$ssh_if" ] && _label="$_n (Bosun SSH)"
        direct_nics="${direct_nics}${direct_nics:+,}{\"name\":\"$(esc "$_n")\",\"label\":\"$(esc "$_label")\"}"
        vlan_parents="${vlan_parents}${vlan_parents:+,}{\"name\":\"$(esc "$_n")\",\"label\":\"$(esc "$_label")\"}"
        ;;
    esac
    _owned=$(nc_classify "$_n")
    case "$_owned" in
      docker|libvirt) nics="${nics}${nics:+,}$(iface_json "$_n" nic)"; continue ;;
    esac
    nics="${nics}${nics:+,}$(iface_json "$_n" nic)"
  done <<EOF
$addr_rows
EOF
  # Bridges come from the link list even when they have no address (a bridge over a NIC keeps the NIC's address).
  while IFS='|' read -r _n _kind _master _vid _vparent; do
    [ "$_kind" = bridge ] || continue
    [ "$_n" = lo ] && continue
    bridges="${bridges}${bridges:+,}$(iface_json "$_n" bridge)"
    case "$(nc_classify "$_n")" in docker|libvirt) ;; *) host_bridges="${host_bridges}${host_bridges:+,}{\"name\":\"$(esc "$_n")\",\"label\":\"$(esc "$_n")\"}" ;; esac
  done <<EOF
$link_rows
EOF
fi

docker_interfaces=''
for _n in $(printf '%s\n' "$addr_rows" | cut -d'|' -f1); do
  [ -n "$_n" ] || continue
  [ "$(nc_classify "$_n")" = docker ] && docker_interfaces="${docker_interfaces}${docker_interfaces:+,}${_n}"
done
has_docker=false
[ -n "$docker_interfaces" ] && has_docker=true

# libvirt networks: forward mode, bridge or macvtap NIC, IP and DHCP range, state, autostart, persistent, attached VMs.
lv_usable=false
if have virsh && run $virsh_cmd list --all >/dev/null 2>&1; then lv_usable=true
elif [ "$access" != sudo ] && have sudo && run sudo -n virsh -c qemu:///system list --all >/dev/null 2>&1; then
  virsh_cmd='sudo -n virsh -c qemu:///system'; lv_usable=true
fi
libvirt_networks=''
if [ "$lv_usable" = true ]; then
  # Count the VMs attached to each network once, from one domiflist per domain.
  attached=''
  for _d in $(run $virsh_cmd list --all --name 2>/dev/null | sed '/^$/d' | head -n 60); do
    _srcs=$(run $virsh_cmd domiflist "$_d" 2>/dev/null | awk 'NR > 2 && NF >= 5 && $2 == "network" { print $3 }')
    for _s in $_srcs; do attached="${attached}${attached:+,}${_s}"; done
  done
  for _n in $(run $virsh_cmd net-list --all --name 2>/dev/null | sed '/^$/d'); do
    case "$_n" in ''|*[!A-Za-z0-9._-]*) continue ;; esac
    _xml=$(run $virsh_cmd net-dumpxml "$_n" 2>/dev/null)
    _info=$(run $virsh_cmd net-info "$_n" 2>/dev/null)
    _fwd=$(printf '%s\n' "$_xml" | sed -n "s/.*<forward mode='\([^']*\)'.*/\1/p" | head -n 1)
    _br=$(printf '%s\n' "$_xml" | sed -n "s/.*<bridge name='\([^']*\)'.*/\1/p" | head -n 1)
    _dev=$(printf '%s\n' "$_xml" | sed -n "s/.*<interface dev='\([^']*\)'.*/\1/p" | head -n 1)
    _ip=$(printf '%s\n' "$_xml" | sed -n "s/.*<ip address='\([^']*\)'.*/\1/p" | head -n 1)
    _mask=$(printf '%s\n' "$_xml" | sed -n "s/.*<ip [^>]*netmask='\([^']*\)'.*/\1/p" | head -n 1)
    _ds=$(printf '%s\n' "$_xml" | sed -n "s/.*<range start='\([^']*\)'.*/\1/p" | head -n 1)
    _de=$(printf '%s\n' "$_xml" | sed -n "s/.*<range [^>]*end='\([^']*\)'.*/\1/p" | head -n 1)
    _mode=${_fwd:-isolated}
    [ -n "$_dev" ] && _mode=direct
    _active=false; printf '%s\n' "$_info" | grep -Eq '^[[:space:]]*Active:[[:space:]]*yes' && _active=true
    _auto=false; printf '%s\n' "$_info" | grep -Eq '^[[:space:]]*Autostart:[[:space:]]*yes' && _auto=true
    _persist=false; printf '%s\n' "$_info" | grep -Eq '^[[:space:]]*Persistent:[[:space:]]*yes' && _persist=true
    _vms=0; [ -n "$attached" ] && _vms=$(printf '%s' ",$attached," | grep -o ",$_n," | wc -l | tr -d ' ')
    libvirt_networks="${libvirt_networks}${libvirt_networks:+,}{\"name\":\"$(esc "$_n")\",\"forward\":\"$(esc "$_mode")\",\"bridge\":\"$(esc "$_br")\",\"interface\":\"$(esc "$_dev")\",\"ip\":\"$(esc "$_ip")\",\"netmask\":\"$(esc "$_mask")\",\"dhcp_start\":\"$(esc "$_ds")\",\"dhcp_end\":\"$(esc "$_de")\",\"active\":$(bool "$_active"),\"active_text\":\"$([ "$_active" = true ] && printf Active || printf Inactive)\",\"autostart\":$(bool "$_auto"),\"autostart_text\":\"$([ "$_auto" = true ] && printf Yes || printf No)\",\"persistent\":$(bool "$_persist"),\"vms\":$(num "$_vms")}"
  done
fi

ovs=''
if have ovs-vsctl; then
  for _b in $(run ovs-vsctl list-br 2>/dev/null); do
    case "$_b" in ''|*[!A-Za-z0-9._-]*) continue ;; esac
    ovs="${ovs}${ovs:+,}{\"name\":\"$(esc "$_b")\"}"
  done
fi

# A network change waiting for its rollback timer: the state file the host action wrote.
pending=null
if [ -f "$NC_STATE_DIR/pending" ]; then
  _p=$(cat "$NC_STATE_DIR/pending" 2>/dev/null)
  _tok=${_p%%|*}; _rest=${_p#*|}; _desc=${_rest%%|*}; _deadline=${_rest##*|}
  case "$_tok" in ''|*[!A-Za-z0-9._-]*) ;; *)
    case "$_deadline" in ''|*[!0-9]*) _left=0 ;; *) _left=$(( _deadline - now )); [ "$_left" -lt 0 ] && _left=0 ;; esac
    pending="{\"token\":\"$(esc "$_tok")\",\"description\":\"$(esc "$_desc")\",\"seconds_left\":$(num "$_left")}" ;;
  esac
fi

note=''
[ "$have_ip" = false ] && note='ip (iproute2) is not installed, so host interfaces cannot be listed'
[ "$manager" = unmanaged ] && [ -z "$note" ] && note='No supported network manager was found (NetworkManager or netplan); host interface changes are unavailable'

printf '{"platform":"linux","platform_label":"libvirt","backend":"libvirt","usable":%s,"note":"%s","manager":"%s","manager_source":"%s","has_docker":%s,"docker_interfaces":[%s],"nics":[%s],"virtual":[%s],"bridges":[%s],"vlans":[%s],"bonds":[%s],"direct_nics":[%s],"host_bridges":[%s],"vlan_parents":[%s],"libvirt_networks":[%s],"ovs_bridges":[%s],"pending":%s,"checked_at":"%s"}\n' \
  "$(bool "$lv_usable")" "$(esc "$note")" "$manager" "$(esc "$manager_source")" "$(bool "$has_docker")" \
  "$(printf '%s' "$docker_interfaces" | awk -F, '{ for (i = 1; i <= NF; i++) if ($i != "") printf "%s\"%s\"", (i > 1 ? "," : ""), $i }')" \
  "$nics" "$virtual" "$bridges" "$vlans" "$bonds" "$direct_nics" "$host_bridges" "$vlan_parents" "$libvirt_networks" "$ovs" "$pending" "$(now_iso)"
exit 0
