# VirtualBox (included by detect.sh, vms.sh and control.sh). VBoxManage only ever sees the VMs of the account that runs
# it, so Bosun lists and controls the SSH user's VMs and nobody else's. A VM is named by its UUID, never by its name.
vbox_bin() {
  if have VBoxManage; then printf VBoxManage
  elif [ -x /usr/bin/VBoxManage ]; then printf /usr/bin/VBoxManage
  fi
}

vbox_detect() {
  vb=$(vbox_bin)
  if [ -z "$vb" ]; then
    add virtualbox 'VirtualBox' false false false '' 0 'VirtualBox (VBoxManage) is not installed' absent
    return
  fi
  version=$(run $vb --version | head -n 1)
  vm_count=0; usable=false
  if run $vb list vms >/dev/null 2>&1; then
    usable=true
    vm_count=$(run $vb list vms | grep -c . 2>/dev/null || true)
  fi
  running=false; [ "$vm_count" -gt 0 ] && running=true
  if [ "$usable" = true ]; then
    add virtualbox 'VirtualBox' true "$running" true "$version" "$vm_count" 'VirtualBox VMs belong to the account Bosun logs in as' usable
  else
    add virtualbox 'VirtualBox' true false false "$version" 0 'VirtualBox is installed but this account cannot list its VMs (not in the vboxusers group)' installed
  fi
}

# One field of `VBoxManage showvminfo --machinereadable` output: `key=value`, with or without the quotes.
vbox_field() {
  _value=$(printf '%s' "$1" | sed -n 's/^'"$2"'=//p' | head -n 1)
  _value=${_value#\"}
  _value=${_value%\"}
  printf '%s' "$_value"
}

# The VM's disks (SATA-0-0, IDE-0-0, NVMe-0-0, ...) as whole MiB, from one `showhdinfo` per disk.
vbox_disk_mib() {
  # vb uuid showvminfo budget_start
  _total=0
  for _key in $(printf '%s\n' "$3" | sed -n 's/^\([A-Za-z0-9]*-[0-9][0-9]*-[0-9][0-9]*\)=".*/\1/p'); do
    [ "$4" -eq 0 ] || [ $(( $(date +%s 2>/dev/null || printf 0) - $4 )) -lt 35 ] || break
    _path=$(vbox_field "$3" "$_key")
    [ -n "$_path" ] || continue
    _cap=$(run $1 showhdinfo "$_path" | sed -n 's/^Capacity:[[:space:]]*\([0-9][0-9]*\)[[:space:]]*MBytes.*/\1/p' | head -n 1)
    case "$_cap" in ''|*[!0-9]*) ;; *) _total=$((_total + _cap)) ;; esac
  done
  printf '%s' "$_total"
}

vbox_rows() {
  vb=$(vbox_bin)
  if [ -z "$vb" ]; then
    add_status virtualbox false 0 'VirtualBox (VBoxManage) is no longer installed; Rescan to look again'
    summary_add virtualbox 'not answering'
    return
  fi
  defs=$(mktemp 2>/dev/null) || defs=/tmp/bosun-vbox.$$
  if ! run $vb list vms > "$defs" 2>/dev/null; then
    rm -f "$defs"
    add_status virtualbox false 0 'VirtualBox no longer answers for this account; Rescan to look again'
    summary_add virtualbox 'not answering'
    return
  fi
  running_ids=$(run $vb list runningvms)
  rows_before=$total
  running_before=$running
  saved_any=''
  budget=$(date +%s 2>/dev/null || printf 0)
  while IFS= read -r line; do
    uuid=$(printf '%s' "$line" | sed -n 's/^".*"[[:space:]]*{\([0-9a-fA-F-]*\)}.*$/\1/p')
    [ -n "$uuid" ] || continue
    vname=$(printf '%s' "$line" | sed -n 's/^"\(.*\)"[[:space:]]*{.*$/\1/p')
    [ -n "$vname" ] || vname=$uuid
    info=$(run $vb showvminfo "$uuid" --machinereadable)
    vstate=$(vbox_field "$info" VMState)
    [ -n "$vstate" ] || { case "$running_ids" in *"$uuid"*) vstate=running ;; *) vstate=poweroff ;; esac; }
    nstate=$(norm_state "$vstate")
    # A saved VM is shut off from the host's point of view but keeps its memory image; the list says so.
    [ "$nstate" = saved ] && saved_any=yes
    vcpu=$(vbox_field "$info" cpus)
    mem=$(vbox_field "$info" memory)
    uptime=null
    if [ "$nstate" = running ]; then
      when=$(vbox_field "$info" VMStateChangeTime | sed 's/\..*//; s/T/ /')
      started=$(date -d "$when" +%s 2>/dev/null)
      now_s=$(date +%s 2>/dev/null)
      [ -n "$started" ] && [ -n "$now_s" ] && [ "$now_s" -ge "$started" ] && uptime=$((now_s - started))
    fi
    disk_mib=$(vbox_disk_mib "$vb" "$uuid" "$info" "$budget")
    disk=null
    case "$disk_mib" in ''|*[!0-9]*|0) ;; *) disk=$(awk -v m="$disk_mib" 'BEGIN { printf "%.1f", m / 1024 }') ;; esac
    autostart=$(autostart_value "$(vbox_field "$info" autostart-enabled)")
    os=$(vbox_field "$info" ostype | sed 's/_/ /g')
    add_row virtualbox "$uuid" "$vname" "$nstate" "$vcpu" "$mem" "$disk" "$uptime" "$autostart" "$os"
  done < "$defs"
  rm -f "$defs"
  note=''
  [ -n "$saved_any" ] && note='a saved VM keeps its memory image: Start continues where it stopped'
  add_status virtualbox true "$((total - rows_before))" "$note"
  summary_add virtualbox "$((running - running_before))/$((total - rows_before)) running"
}

vbox_control() {
  # id op
  op=$2
  vb=$(vbox_bin)
  if [ -z "$vb" ]; then printf 'ERROR: VirtualBox (VBoxManage) is not installed\n'; exit 1; fi
  case "$op" in
    start) set -- startvm "$1" --type headless ;;
    shutdown) set -- controlvm "$1" acpipowerbutton ;;
    reboot)
      printf 'ERROR: a graceful reboot is not supported by VirtualBox, use Reset\n'
      exit 1 ;;
    suspend) set -- controlvm "$1" pause ;;
    resume) set -- controlvm "$1" resume ;;
    destroy) set -- controlvm "$1" poweroff ;;
    reset) set -- controlvm "$1" reset ;;
  esac
  out=$(vm_run_err $vb "$@"); rc=$?
  if [ "$rc" -ne 0 ]; then
    printf 'ERROR: %s\n' "$(printf '%s' "$out" | tr -d '\000-\037' | sed -n '$p' | cut -c1-300)"
    exit 1
  fi
  case "$op" in
    start) printf 'DONE Start requested.\n' ;;
    shutdown) printf 'DONE Shutdown requested. The guest may take a moment to stop.\n' ;;
    suspend) printf 'DONE Suspend requested.\n' ;;
    resume) printf 'DONE Resume requested.\n' ;;
    destroy) printf 'DONE The VM was forced off.\n' ;;
    reset) printf 'DONE Reset requested.\n' ;;
  esac
}
