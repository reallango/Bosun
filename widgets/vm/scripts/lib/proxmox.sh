# Proxmox VE (included by detect.sh, vms.sh and control.sh). `qm`/`pvesh` need root, so the scan records `access=sudo`
# when this account can only reach them through `sudo -n`. Only THIS node's VMs are listed: in a cluster every node would
# otherwise report every VM of the cluster.
proxmox_node() {
  node=${HOSTNAME:-}
  [ -n "$node" ] || node=$(cat /proc/sys/kernel/hostname 2>/dev/null)
  [ -n "$node" ] || node=$(hostname 2>/dev/null)
  printf '%s' "$node"
}

proxmox_detect() {
  if [ "$proxmox_present" = false ]; then
    add proxmox 'Proxmox VE' false false false '' 0 'Proxmox VE (qm) is not installed' absent
    return
  fi
  proxmox_running=false
  if have systemctl && systemctl is-active --quiet pvedaemon 2>/dev/null; then proxmox_running=true; fi
  proxmox_usable=false
  if have qm && run qm list >/dev/null 2>&1; then proxmox_usable=true; qm_prefix=qm;
  elif have qm && have sudo && run sudo -n qm list >/dev/null 2>&1; then proxmox_usable=true; qm_prefix='sudo -n qm'; access=sudo; fi
  version=$(run pveversion | head -n 1)
  vm_count=0; note=''
  if [ "$proxmox_usable" = true ]; then
    vm_count=$(run $qm_prefix list | sed '1d' | grep -c . 2>/dev/null || true)
  else
    note='Proxmox is installed but only root can list its VMs (no passwordless sudo for this account)'
  fi
  add proxmox 'Proxmox VE' true "$proxmox_running" "$proxmox_usable" "$version" "$vm_count" "$note" "$([ "$proxmox_usable" = true ] && echo usable || echo installed)"
}

proxmox_rows() {
  if ! have qm && ! have pvesh; then
    add_status proxmox false 0 'Proxmox VE (qm) is no longer installed; Rescan to look again'
    summary_add proxmox 'not answering'
    return
  fi
  pvesh_cmd=$(vm_cmd pvesh)
  list=$(mktemp 2>/dev/null) || list=/tmp/bosun-pve.$$
  json=''
  if have pvesh; then json=$(vm_run $pvesh_cmd get "/nodes/$(proxmox_node)/qemu" --output-format json); fi
  rows_before=$total
  running_before=$running
  if [ -n "$json" ]; then
    # `pvesh get /nodes/<node>/qemu` gives one flat object per VM of this node: vmid, name, status, cpus, maxmem
    # (bytes), maxdisk (bytes), uptime (seconds) and, when the VM is paused, status=running with qmpstatus=paused.
    printf '%s\n' "$json" | json_objects > "$list"
    budget=$(date +%s 2>/dev/null || printf 0)
    while IFS= read -r obj; do
      vmid=$(json_field "$obj" vmid)
      [ -n "$vmid" ] || continue
      vname=$(json_field "$obj" name)
      [ -n "$vname" ] || vname=$vmid
      pstate=$(json_field "$obj" status)
      [ "$(json_field "$obj" qmpstatus)" = paused ] && pstate=paused
      nstate=$(norm_state "$pstate")
      vcpu=$(json_field "$obj" cpus)
      mem=$(json_field "$obj" maxmem)
      disk=$(json_field "$obj" maxdisk)
      uptime=null
      if [ "$nstate" = running ]; then
        secs=$(json_field "$obj" uptime)
        case "$secs" in ''|*[!0-9]*) ;; *) uptime=$secs ;; esac
      fi
      mb=$(awk -v b="$mem" 'BEGIN { if (b == "") b = 0; printf "%d", b / 1048576 }')
      gb=$(awk -v b="$disk" 'BEGIN { if (b == "") b = 0; if (b == 0) print "0"; else printf "%.1f", b / 1073741824 }')
      case "$gb" in ''|*[!0-9.]*) gb=0 ;; esac
      # `onboot` lives in the VM's config, so it costs one more call per VM; after 35 s the rest is listed without it.
      autostart=null; os=''
      if [ "$budget" -eq 0 ] || [ $(( $(date +%s 2>/dev/null || printf 0) - budget )) -lt 35 ]; then
        cfg=$(vm_run $pvesh_cmd get "/nodes/$(proxmox_node)/qemu/$vmid/config" --output-format json)
        case "$(json_field "$cfg" onboot)" in 1) autostart=always ;; 0) autostart=never ;; esac
        os=$(json_field "$cfg" ostype)
      fi
      add_row proxmox "$vmid" "$vname" "$nstate" "$vcpu" "$mb" "$gb" "$uptime" "$autostart" "$os"
    done < "$list"
  else
    # `qm list` is the fallback when pvesh is missing or does not answer: VMID, NAME, STATUS, MEM(MB), BOOTDISK(GB).
    vm_run $(vm_cmd qm) list > "$list"
    if [ ! -s "$list" ]; then
      rm -f "$list"
      add_status proxmox false 0 'Proxmox VE no longer answers for this account; Rescan to look again'
      summary_add proxmox 'not answering'
      return
    fi
    # vm_run prints without a trailing newline, which would hide the last line from `while read`.
    sed '1d' "$list" > "$list.body"; printf '\n' >> "$list.body"
    while read -r vmid vname pstate mem rest; do
      case "$vmid" in ''|*[!0-9]*) continue ;; esac
      [ -n "$vname" ] || vname=$vmid
      add_row proxmox "$vmid" "$vname" "$(norm_state "$pstate")" 0 "$(num "$mem")" 0 null null ''
    done < "$list.body"
    rm -f "$list.body"
  fi
  rm -f "$list"
  add_status proxmox true "$((total - rows_before))" ''
  summary_add proxmox "$((running - running_before))/$((total - rows_before)) running"
}

proxmox_control() {
  # id op
  op=$2
  qm_cmd=$(vm_cmd qm)
  case "$op" in
    shutdown) set -- shutdown "$1" --timeout 60 ;;
    destroy) set -- stop "$1" ;;
    *) set -- "$2" "$1" ;;
  esac
  out=$(vm_run_err $qm_cmd "$@" 2>&1); rc=$?
  if [ "$rc" -ne 0 ] || printf '%s' "$out" | grep -q '^ERROR'; then
    printf 'ERROR: %s\n' "$(printf '%s' "$out" | tr -d '\000-\037' | sed -n '$p' | cut -c1-300)"
    exit 1
  fi
  case "$op" in
    start) printf 'DONE Start requested.\n' ;;
    shutdown) printf 'DONE Shutdown requested. The guest may take a moment to stop.\n' ;;
    reboot) printf 'DONE Reboot requested.\n' ;;
    suspend) printf 'DONE Suspend requested.\n' ;;
    resume) printf 'DONE Resume requested.\n' ;;
    destroy) printf 'DONE The VM was forced off.\n' ;;
    reset) printf 'DONE Reset requested.\n' ;;
  esac
}
