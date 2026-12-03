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
access=${BOSUN_PARAM_access:-}
[ "$access" = sudo ] || access=''

case "$id" in [0-9a-fA-F]*-[0-9a-fA-F]*-[0-9a-fA-F]*-[0-9a-fA-F]*-[0-9a-fA-F]*) ;; *) fail 'invalid VM id' ;; esac
[ "$backend" = libvirt ] || fail 'this VM is not managed by libvirt'
case "$cpus" in ''|*[!0-9]*) [ -z "$cpus" ] || fail 'CPUs must be a whole number' ;; esac
case "$memory_mb" in ''|*[!0-9]*) [ -z "$memory_mb" ] || fail 'memory must be a whole number of MiB' ;; esac
case "$dynamic_memory" in '') ;; *) fail 'dynamic memory is a Hyper-V setting' ;; esac
case "$nic_action" in ''|add|connect|disconnect|remove) ;; *) fail 'unknown network action' ;; esac
case "$network" in none|network=?*|bridge=?*) ;; *) fail 'invalid network choice' ;; esac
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
    change attach-interface "$id" --type "${network%%=*}" --source "$_net" --model virtio --config $_live
    changes="$changes; added an adapter on $network" ;;
  connect)
    change domif-setlink "$id" "$nic" up --config $_live
    changes="$changes; connected $nic to $network" ;;
  disconnect)
    change domif-setlink "$id" "$nic" down --config $_live
    changes="$changes; disconnected $nic" ;;
  remove)
    change detach-interface "$id" --type "$_nic_type" --mac "$nic" --config $_live
    changes="$changes; removed $nic" ;;
esac
suffix=''
if [ "$running" = true ] && { [ -n "$cpus" ] || [ -n "$memory_mb" ]; }; then
  suffix=' CPU and memory changes take effect at the next boot.'
fi
printf 'DONE %s%s\n' "${changes#; }" "$suffix"
