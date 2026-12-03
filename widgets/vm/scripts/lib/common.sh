# Virtual Machines: the helpers the Linux scripts share. detect.sh, vms.sh and control.sh include this file first and
# then the libvirt fragment (libvirt.sh); nothing here knows a backend.
esc() { printf '%s' "$1" | tr -d '\000-\037' | sed 's/\\/\\\\/g; s/"/\\"/g' | cut -c1-200; }
# Longer ones for a sentence the widget shows in full (the install offer and its warning).
esc400() { printf '%s' "$1" | tr -d '\000-\037' | sed 's/\\/\\\\/g; s/"/\\"/g' | cut -c1-400; }
esc1000() { printf '%s' "$1" | tr -d '\000-\037' | sed 's/\\/\\\\/g; s/"/\\"/g' | cut -c1-1000; }
have() { command -v "$1" >/dev/null 2>&1; }
bool() { [ "$1" = true ] && printf true || printf false; }
num() { case "$1" in ''|*[!0-9]*) printf 0 ;; *) printf '%s' "$1" ;; esac; }
# A nullable number: null stays null (the backend does not know it), anything else becomes a number.
jnum() { case "$1" in ''|null) printf null ;; *[!0-9.]*|*.*.*) printf 0 ;; *) printf '%s' "$1" ;; esac; }
run_t() { if have timeout; then timeout "${VM_TIMEOUT:-10}" "$@"; else "$@"; fi; }
run() { run_t "$@" 2>/dev/null; }
# Tests point BOSUN_TEST_ROOT at a fake root so /etc/os-release, /dev/kvm and /proc/cpuinfo come from the test, not the
# machine running it. Production leaves it unset, so every path is absolute.
VM_ROOT=${BOSUN_TEST_ROOT:-}
# The two host checks the Stage 2 install makes; named so a test can stand in for a host that has them.
host_has_kvm() { [ -e "${VM_ROOT}/dev/kvm" ]; }
host_has_cpu_virt() { [ -r "${VM_ROOT}/proc/cpuinfo" ] && grep -m1 '^flags' "${VM_ROOT}/proc/cpuinfo" 2>/dev/null | grep -Eq ' (vmx|svm)( |$)'; }
now_iso() { date -u +%Y-%m-%dT%H:%M:%SZ 2>/dev/null || date +%Y-%m-%dT%H:%M:%SZ; }

backend_name() {
  case "$1" in
    libvirt) printf 'libvirt / KVM' ;;
    proxmox) printf 'Proxmox VE' ;;
    incus) printf 'Incus' ;;
    lxd) printf 'LXD' ;;
    virtualbox) printf 'VirtualBox' ;;
    hyperv) printf 'Hyper-V' ;;
    vmware) printf 'VMware (vmrun)' ;;
    xen) printf 'Xen' ;;
    truenas) printf 'TrueNAS' ;;
    *) printf '%s' "$1" ;;
  esac
}

# Every backend normalises its own state words (and libvirt's numbers) to these five.
norm_state() {
  case "$1" in
    running|blocked|shutdown|1|2|4) printf 'running' ;;
    paused|pmsuspended|frozen|3|7) printf 'paused' ;;
    "shut off"|shutoff|stopped|poweroff|off|5) printf 'shut off' ;;
    saved|suspended) printf 'saved' ;;
    *) printf 'other' ;;
  esac
}

# Seconds as a short text for the row subtitle ("3 d 4 h", "12 min", "45 s").
fmt_uptime() {
  case "$1" in ''|*[!0-9]*) return ;; esac
  if [ "$1" -ge 86400 ]; then printf '%s d %s h' "$(( $1 / 86400 ))" "$(( $1 % 86400 / 3600 ))";
  elif [ "$1" -ge 3600 ]; then printf '%s h %s min' "$(( $1 / 3600 ))" "$(( $1 % 3600 / 60 ))";
  elif [ "$1" -ge 60 ]; then printf '%s min' "$(( $1 / 60 ))";
  else printf '%s s' "$1"; fi
}

# ---- what vms.sh collects: the per-backend status, the summary line and the rows ---------------------------------
add_status() {
  # id ok vm_count note [count_as_missing]
  backends="${backends}${backends:+,}{\"id\":\"$(esc "$1")\",\"name\":\"$(esc "$(backend_name "$1")")\",\"ok\":$(bool "$2"),\"vm_count\":$(num "$3"),\"note\":\"$(esc "$4")\"}"
  [ "$2" = true ] && return 0
  [ "${5:-yes}" = yes ] || return 0
  missing="${missing}${missing:+,}\"$(esc "$1")\""
  missing_text="${missing_text}${missing_text:+, }$(backend_name "$1")"
}

summary_add() { summary="${summary}${summary:+; }$(backend_name "$1") $2"; }

# add_row backend id name state vcpus memory_mb disk_gb uptime autostart os [kind] [dynamic_memory] [nics_json]
#         [snapshot_count] [current_snapshot].
# vcpus, memory_mb, disk_gb and uptime may be `null` when the backend does not know them; `detail_text` is the one-line
# summary the list shows. `nics_json` is a JSON array built by the backend, not escaped again. `snapshot_count` is a
# number or null, `current_snapshot` a name or empty.
# Print a domain XML with a local VNC console added before </devices>, plus a video device and a USB tablet when the
# definition has none. Absolute pointer input (the tablet) is what makes clicks land on the right spot over VNC.
vm_enable_console_xml() {
  awk "
    /<\/devices>/ && !done {
      print \"    <graphics type='vnc' listen='127.0.0.1' autoport='yes'/>\"
      if (!video) print \"    <video><model type='virtio'/></video>\"
      if (!tablet) print \"    <input type='tablet' bus='usb'/>\"
      done=1
    }
    /<video/ { video=1 }
    /<input[^>]*type='tablet'/ { tablet=1 }
    { print }
  "
}

add_row() {
  _vcpus=$(jnum "$5")
  _mem=$(jnum "$6")
  _disk=$(jnum "$7")
  _up=$8
  case "$_up" in ''|*[!0-9]*) _up=null ;; esac
  _detail="$(backend_name "$1")"
  [ "$_vcpus" != null ] && _detail="$_detail · $_vcpus vCPU"
  [ "$_mem" != null ] && _detail="$_detail · $_mem MiB"
  [ "$_disk" != null ] && _detail="$_detail · $_disk GB"
  [ "$_up" != null ] && _detail="$_detail · up $(fmt_uptime "$_up")"
  [ "$9" != null ] && _detail="$_detail · autostart $9"
  [ -n "${10}" ] && _detail="$_detail · ${10}"
  _auto=null
  [ "$9" != null ] && _auto="\"$(esc "$9")\""
  _dyn=${12:-null}
  case "$_dyn" in true|false) ;; *) _dyn=null ;; esac
  _nics=${13:-[]}
  case "$_nics" in \[*\]) ;; *) _nics='[]' ;; esac
  _nic_count=$(printf '%s' "$_nics" | grep -o '"id":' | wc -l | tr -d ' ')
  _nics_text=''
  case "$_nic_count" in
    ''|0) ;;
    1) _nics_text='1 adapter' ;;
    *) _nics_text="$_nic_count adapters" ;;
  esac
  _snaps=$(jnum "${14:-}")
  _cur=${15:-}
  _cur_json=null
  [ -n "$_cur" ] && _cur_json="\"$(esc "$_cur")\""
  _mem_text='—'
  [ "$_mem" != null ] && _mem_text="${_mem} MiB"
  _disk_text='—'
  case "$_disk" in null|0|0.0|'') ;; *) _disk_text="${_disk} GB" ;; esac
  row="{\"backend\":\"$(esc "$1")\",\"backend_name\":\"$(esc "$(backend_name "$1")")\",\"id\":\"$(esc "$2")\",\"name\":\"$(esc "$3")\",\"state\":\"$(esc "$4")\",\"vcpus\":$_vcpus,\"memory_mb\":$_mem,\"memory_text\":\"$_mem_text\",\"disk_gb\":$_disk,\"disk_text\":\"$_disk_text\",\"uptime\":$_up,\"uptime_text\":\"$(esc "$(fmt_uptime "$_up")")\",\"detail_text\":\"$(esc "$_detail")\",\"autostart\":$_auto,\"os\":\"$(esc "${10}")\",\"kind\":\"$(esc "${11:-vm}")\",\"access\":\"$(esc "$access")\",\"console\":\"$(esc "${console_kind:-}")\",\"console_available\":${console_available:-null},\"console_note\":\"$(esc "${console_note:-}")\",\"dynamic_memory\":$_dyn,\"nics\":$_nics,\"nics_text\":\"$_nics_text\",\"snapshot_count\":$_snaps,\"current_snapshot\":$_cur_json}"
  rows="${rows}${rows:+,}$row"
  total=$((total + 1))
  if [ "$4" = running ]; then
    running=$((running + 1))
    running_vms="${running_vms}${running_vms:+,}$row"
  fi
}
