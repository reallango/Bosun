#!/bin/sh
# Virtual Machines (Linux): change an existing libvirt domain's CPUs, memory or network adapters. Every input is
# validated before anything changes. CPU and memory use --config and take effect at the next boot; NIC changes also
# use --live while the domain is running. The fragments (common.sh, libvirt.sh, libvirt_manage.sh) are included above.
fail() { printf 'ERROR: %s\n' "$*"; exit 1; }
id=${BOSUN_PARAM_id:-}
backend=${BOSUN_PARAM_backend:-}
cpus=${BOSUN_PARAM_cpus:-}
memory_mb=${BOSUN_PARAM_memory_mb:-}
dynamic_memory=${BOSUN_PARAM_dynamic_memory:-}
nic_action=${BOSUN_PARAM_nic_action:-}
network=${BOSUN_PARAM_network:-none}
nic=${BOSUN_PARAM_nic:-}
vlan=${BOSUN_PARAM_vlan:-}
access=${BOSUN_PARAM_access:-}
[ "$access" = sudo ] || access=''

case "$id" in [0-9a-fA-F]*-[0-9a-fA-F]*-[0-9a-fA-F]*-[0-9a-fA-F]*-[0-9a-fA-F]*) ;; *) fail 'invalid VM id' ;; esac
[ "$backend" = libvirt ] || fail 'this VM is not managed by libvirt'
case "$cpus" in ''|*[!0-9]*) [ -z "$cpus" ] || fail 'CPUs must be a whole number' ;; esac
case "$memory_mb" in ''|*[!0-9]*) [ -z "$memory_mb" ] || fail 'memory must be a whole number of MiB' ;; esac
case "$dynamic_memory" in '') ;; *) fail 'dynamic memory is a Hyper-V setting' ;; esac
case "$nic_action" in ''|add|connect|disconnect|remove) ;; *) fail 'unknown network action' ;; esac
case "$network" in none|network=?*|bridge=?*|direct=?*) ;; *) fail 'invalid network choice' ;; esac
lv_vlan_valid() {
  case "$1" in
    ''|untagged) return 0 ;;
    access:*) _v=${1#access:}; case "$_v" in ''|*[!0-9]*) return 1 ;; esac; [ "$_v" -ge 1 ] && [ "$_v" -le 4094 ] ;;
    trunk:*)
      _rest=${1#trunk:}; _list=${_rest%%:*}; _native=''
      case "$_rest" in *:*) _native=${_rest##*:} ;; esac
      [ -n "$_list" ] || return 1
      case "$_list" in *[!0-9,]*) return 1 ;; esac
      for _x in $(printf '%s' "$_list" | tr ',' ' '); do { [ "$_x" -ge 1 ] && [ "$_x" -le 4094 ]; } || return 1; done
      if [ -n "$_native" ]; then case "$_native" in *[!0-9]*) return 1 ;; esac; { [ "$_native" -ge 1 ] && [ "$_native" -le 4094 ]; } || return 1; fi
      ;;
    *) return 1 ;;
  esac
}
lv_vlan_valid "$vlan" || fail 'invalid VLAN setting (untagged, access:<id> or trunk:<list>[:<native>])'
[ -z "$vlan" ] || [ "$vlan" = untagged ] || [ -n "$nic_action" ] || fail 'a VLAN tag needs a network adapter action (add or connect)' 
case "$nic" in
  '') ;;
  [0-9A-Fa-f][0-9A-Fa-f]:[0-9A-Fa-f][0-9A-Fa-f]:[0-9A-Fa-f][0-9A-Fa-f]:[0-9A-Fa-f][0-9A-Fa-f]:[0-9A-Fa-f][0-9A-Fa-f]:[0-9A-Fa-f][0-9A-Fa-f]) ;;
  *) fail 'choose an adapter by its MAC address' ;;
esac
[ -n "$cpus" ] || [ -n "$memory_mb" ] || [ -n "$nic_action" ] || fail 'choose a change to make'
if [ -n "$cpus" ]; then
  max_cpus=$(nproc 2>/dev/null || printf 64)
  case "$max_cpus" in ''|*[!0-9]*) max_cpus=64 ;; esac
  [ "$max_cpus" -gt 64 ] && max_cpus=64
  [ "$max_cpus" -lt 1 ] && max_cpus=64
  [ "$cpus" -ge 1 ] && [ "$cpus" -le "$max_cpus" ] || fail "CPUs must be between 1 and $max_cpus"
fi
if [ -n "$memory_mb" ]; then
  [ "$memory_mb" -ge 512 ] && [ "$memory_mb" -le 1048576 ] && [ $((memory_mb % 256)) -eq 0 ] \
    || fail 'memory must be 512-1048576 MiB in 256 MiB steps'
fi
lv_ready || exit 1
state=$(lv_state "$id")
[ -n "$state" ] || fail 'this VM was not found; refresh the list'
running=false
case "$(norm_state "$state")" in running) running=true ;; esac

if [ "$nic_action" = add ] || [ "$nic_action" = connect ]; then
  [ "$network" != none ] || fail 'choose a network for this adapter'
  _net=${network#*=}
  _found=false
  case "$network" in
    network=*) for _n in $($virsh_cmd net-list --all --name 2>/dev/null); do [ "$_n" = "$_net" ] && _found=true; done ;;
    bridge=*) if have ip; then for _n in $(ip -o link show type bridge 2>/dev/null | sed -n 's/^[0-9]*: \([^:@]*\).*/\1/p'); do [ "$_n" = "$_net" ] && _found=true; done; fi ;;
    direct=*) if have ip && ip link show "$_net" >/dev/null 2>&1; then _found=true; fi ;;
  esac
  [ "$_found" = true ] || fail "the network or bridge $_net was not found on this host"
fi
if [ "$nic_action" = connect ] || [ "$nic_action" = disconnect ] || [ "$nic_action" = remove ]; then
  [ -n "$nic" ] || fail 'choose a network adapter'
  _info=$(lv_nic_info "$id" "$nic")
  [ -n "$_info" ] || fail "the adapter $nic was not found on this VM"
  _old_ifs=$IFS; IFS='|'; set -- $_info; IFS=$_old_ifs
  _nic_type=$1; _nic_source=$2
fi

change() {
  _err=$(mktemp 2>/dev/null) || fail 'cannot create a temporary file'
  if ! $virsh_cmd "$@" >/dev/null 2>"$_err"; then
    _why=$(lv_error_reason "$_err")
    rm -f "$_err"
    fail "libvirt refused the change: ${_why:-no reason given}"
  fi
  rm -f "$_err"
}

lv_nic_xml() {
  # id mac -> the domain's current <interface> block for that MAC, one element per line.
  $virsh_cmd dumpxml "$1" 2>/dev/null | sed 's/></>\n</g' | awk -v m="$2" '
    /<interface[ >]/ { block=$0; inif=1; next }
    inif { block=block "\n" $0 }
    inif && /<\/interface>/ { if (index(tolower(block), tolower(m)) > 0) { print block; exit } inif=0 }
  '
}

update_nic() {
  # new_type new_source: rewrite the current adapter XML with only type/source/link changed, then update-device.
  _newtype=$1
  _newsrc=$2
  _xml=$(mktemp 2>/dev/null) || fail 'cannot create a temporary file'
  _block=$(lv_nic_xml "$id" "$nic")
  if [ -z "$_block" ]; then
    rm -f "$_xml"
    fail "the adapter $nic was not found on this VM"
  fi
  printf '%s\n' "$_block" | awk -v t="$_newtype" -v s="$_newsrc" '
    /<interface[ >]/ { sub(/type=[^ >]+/, "type=\047" t "\047"); print; next }
    /<source[ >]/ { next }
    /<link[ >]/ { next }
    /<\/interface>/ {
      if (t == "direct") print "  <source dev=\047" s "\047 mode=\047bridge\047/>";
      else print "  <source " (t == "network" ? "network" : "bridge") "=\047" s "\047/>";
      print "  <link state=\047up\047/>"; print; next
    }
    { print }
  ' > "$_xml" || { rm -f "$_xml"; fail 'cannot build the adapter XML'; }
  _err=$(mktemp 2>/dev/null) || { rm -f "$_xml"; fail 'cannot create a temporary file'; }
  if ! $virsh_cmd update-device "$id" "$_xml" --config $_live >/dev/null 2>"$_err"; then
    _why=$(lv_error_reason "$_err")
    rm -f "$_err" "$_xml"
    if [ "$running" = true ] && [ "$_newtype" != "$_nic_type" ]; then
      fail 'Power the VM off to move this adapter between a network and a bridge'
    fi
    fail "libvirt refused the change: ${_why:-no reason given}"
  fi
  rm -f "$_err" "$_xml"
}

vlan_element() {
  # Print the <vlan> element for the chosen tag, indented for an <interface> block.
  case "$vlan" in
    access:*) printf "  <vlan>\n    <tag id='%s'/>\n  </vlan>\n" "${vlan#access:}" ;;
    trunk:*)
      _rest=${vlan#trunk:}; _list=${_rest%%:*}; _native=''
      case "$_rest" in *:*) _native=${_rest##*:} ;; esac
      printf "  <vlan trunk='yes'>\n"
      [ -n "$_native" ] && printf "    <tag id='%s'/>\n" "$_native"
      for _x in $(printf '%s' "$_list" | tr ',' ' '); do [ "$_x" = "$_native" ] && continue; printf "    <tag id='%s'/>\n" "$_x"; done
      printf "  </vlan>\n" ;;
  esac
}
vlan_requires_ovs() {
  # libvirt only supports <vlan><tag> on an Open vSwitch bridge (or SR-IOV). A plain Linux bridge cannot carry a tag.
  case "$network" in
    bridge=*) ;;
    *) fail 'VLAN tagging on libvirt needs an Open vSwitch bridge (network=bridge=<ovs>); for a plain Linux bridge attach the VM to that VLAN bridge instead (bridge=br-vlan<id>)' ;;
  esac
  if ! have ovs-vsctl || ! ovs-vsctl br-exists "$_net" 2>/dev/null; then
    fail "the bridge $_net is not Open vSwitch; libvirt cannot tag a VM on a plain Linux bridge. Create a VLAN bridge (for example br-vlan100) on the Networks page and connect the VM to bridge=br-vlan100 instead"
  fi
}
attach_vlan() {
  _xml=$(mktemp 2>/dev/null) || fail 'cannot create a temporary file'
  { printf "<interface type='bridge'>\n"; printf "  <source bridge='%s'/>\n" "$_net"; vlan_element; printf "  <model type='virtio'/>\n</interface>\n"; } > "$_xml" || { rm -f "$_xml"; fail 'cannot build the adapter XML'; }
  _err=$(mktemp 2>/dev/null) || { rm -f "$_xml"; fail 'cannot create a temporary file'; }
  if ! $virsh_cmd attach-device "$id" "$_xml" --config $_live >/dev/null 2>"$_err"; then
    _why=$(lv_error_reason "$_err"); rm -f "$_err" "$_xml"
    fail "libvirt refused the VLAN adapter: ${_why:-no reason given}"
  fi
  rm -f "$_err" "$_xml"
}
update_vlan() {
  _blockf=$(mktemp 2>/dev/null) || fail 'cannot create a temporary file'
  _vlanf=$(mktemp 2>/dev/null) || { rm -f "$_blockf"; fail 'cannot create a temporary file'; }
  _xml=$(mktemp 2>/dev/null) || { rm -f "$_blockf" "$_vlanf"; fail 'cannot create a temporary file'; }
  lv_nic_xml "$id" "$nic" > "$_blockf"
  [ -s "$_blockf" ] || { rm -f "$_blockf" "$_vlanf" "$_xml"; fail "the adapter $nic was not found on this VM"; }
  vlan_element > "$_vlanf"
  awk -v vf="$_vlanf" 'BEGIN { while ((getline l < vf) > 0) v = v l "\n" } /<vlan/ { inv=1; next } inv { if (/<\/vlan>/) inv=0; next } /<\/interface>/ { printf "%s", v; print; next } { print }' "$_blockf" > "$_xml"
  _err=$(mktemp 2>/dev/null) || { rm -f "$_blockf" "$_vlanf" "$_xml"; fail 'cannot create a temporary file'; }
  if ! $virsh_cmd update-device "$id" "$_xml" --config $_live >/dev/null 2>"$_err"; then
    _why=$(lv_error_reason "$_err"); rm -f "$_blockf" "$_vlanf" "$_xml" "$_err"
    fail "libvirt refused the VLAN tag: ${_why:-no reason given}"
  fi
  rm -f "$_blockf" "$_vlanf" "$_xml" "$_err"
}
_live=''
[ "$running" = true ] && _live='--live'
changes=''
if [ -n "$cpus" ]; then
  change setvcpus "$id" "$cpus" --config --maximum
  change setvcpus "$id" "$cpus" --config
  changes="$changes; CPUs $cpus"
fi
if [ -n "$memory_mb" ]; then
  _want=$((memory_mb * 1024))
  _current_max=$($virsh_cmd dominfo "$id" 2>/dev/null | awk -F: '/Max memory/ { gsub(/[^0-9]/, "", $2); print $2; exit }')
  # A lower maximum has to follow the current allocation; a higher one has to come first.
  if [ -n "$_current_max" ] && [ "$_want" -lt "$_current_max" ]; then
    change setmem "$id" "$_want" --config
    change setmaxmem "$id" "$_want" --config
  else
    change setmaxmem "$id" "$_want" --config
    change setmem "$id" "$_want" --config
  fi
  changes="$changes; memory $memory_mb MiB"
fi
case "$nic_action" in
  add)
    if [ -n "$vlan" ] && [ "$vlan" != untagged ]; then
      vlan_requires_ovs
      attach_vlan
      changes="$changes; added an adapter on $network with VLAN $vlan"
    elif [ "${network%%=*}" = direct ]; then
      change attach-interface "$id" --type direct --source "$_net" --mode bridge --model virtio --config $_live
      changes="$changes; added an adapter on $network"
    else
      change attach-interface "$id" --type "${network%%=*}" --source "$_net" --model virtio --config $_live
      changes="$changes; added an adapter on $network"
    fi ;;
  connect)
    _newtype=${network%%=*}
    if [ -n "$vlan" ] && [ "$vlan" != untagged ]; then
      vlan_requires_ovs
      update_vlan
      changes="$changes; connected $nic to $network with VLAN $vlan"
    elif [ "$_nic_type" = "$_newtype" ] && [ "$_nic_source" = "$_net" ]; then
      [ "$running" = true ] && change domif-setlink "$id" "$nic" up
      change domif-setlink "$id" "$nic" up --config
      changes="$changes; connected $nic to $network"
    else
      update_nic "$_newtype" "$_net"
      changes="$changes; connected $nic to $network"
    fi ;;
  disconnect)
    [ "$running" = true ] && change domif-setlink "$id" "$nic" down
    change domif-setlink "$id" "$nic" down --config
    changes="$changes; disconnected $nic" ;;
  remove)
    change detach-interface "$id" --type "$_nic_type" --mac "$nic" --config $_live
    changes="$changes; removed $nic" ;;
esac
suffix=''
if [ "$running" = true ] && { [ -n "$cpus" ] || [ -n "$memory_mb" ]; }; then
  suffix=' CPU and memory changes take effect at the next boot.'
fi
printf 'DONE %s.%s\n' "${changes#; }" "$suffix"
