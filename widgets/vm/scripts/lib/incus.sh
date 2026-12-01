# Incus and LXD (included by detect.sh, vms.sh and control.sh). The instance name is the id: instances are unique per
# project, and only the default project is listed. VMs and system containers are both shown (`show_containers` hides the
# containers); `incus` wins over `lxc`, and Ubuntu's `/usr/sbin/lxc` installer stub is never executed.
incus_usable_cmd() {
  # id cmd → prints the command to use (with `sudo -n` when needed), or nothing when this account cannot list.
  _cmd=$1
  if run "$_cmd" list --format json >/dev/null 2>&1; then printf '%s' "$_cmd"
  elif have sudo && run sudo -n "$_cmd" list --format json >/dev/null 2>&1; then access=sudo; printf 'sudo -n %s' "$_cmd"
  fi
}

incus_detect() {
  # id name command
  _id=$1; _name=$2; _cmd=$3
  if ! have "$_cmd"; then add "$_id" "$_name" false false false '' 0 "$_name ($_cmd) is not installed" absent; return; fi
  # Ubuntu ships installer stubs (lxd-installer: /usr/sbin/lxc) that install the snap the first time they run (through
  # /run/lxd-installer.socket). A scan must never install anything, so a command that is a script pointing at an
  # installer or at a /snap/bin binary that does not exist yet is never executed.
  cmd_path=$(command -v "$_cmd")
  if [ -f "$cmd_path" ] && [ "$(head -c 2 "$cmd_path" 2>/dev/null)" = '#!' ] \
     && grep -Eq 'lxd-installer|incus-installer|snap install|/snap/bin/' "$cmd_path" 2>/dev/null \
     && [ ! -x "/snap/bin/$_cmd" ]; then
    add "$_id" "$_name" false false false '' 0 "$_name is not installed (only Ubuntu's installer stub $cmd_path, which installs the snap when run)" absent
    return
  fi
  usable_cmd=$(incus_usable_cmd "$_cmd")
  version=$(run "$_cmd" --version | head -n 1)
  vm_count=0; note=''
  if [ -n "$usable_cmd" ]; then
    # One instance per top-level JSON object (a plain `"name"` count would also count the names inside devices).
    vm_count=$(run $usable_cmd list --format json | json_objects | grep -c .)
  else
    note="$_name is installed but this account cannot list its instances (no socket access and no passwordless sudo; the incus-admin group gives direct access)"
  fi
  if [ "$truenas_present" = true ]; then
    add "$_id" "$_name" true false false "$version" 0 'TrueNAS manages VMs here' managed
  else
    add "$_id" "$_name" true "$([ "$vm_count" -gt 0 ] && echo true || echo false)" "$([ -n "$usable_cmd" ] && echo true || echo false)" "$version" "$vm_count" "$note" "$([ -n "$usable_cmd" ] && echo usable || echo installed)"
  fi
}

# A config value of an instance: the expanded config (which includes what the profiles set) first, then its own config.
incus_cfg() {
  _v=$(json_inner "$1" expanded_config "$2")
  [ -n "$_v" ] || _v=$(json_inner "$1" config "$2")
  printf '%s' "$_v"
}

# A CPU limit from Incus: "2", a range "0-3", a list "1,3", or nothing (unlimited).
incus_cpus() {
  case "$1" in
    '') printf null ;;
    *-*) printf '%s' "$(( ${1#*-} - ${1%%-*} + 1 ))" ;;
    *,*) printf '%s' "$(printf '%s' "$1" | tr ',' '\n' | grep -c .)" ;;
    *[!0-9]*) printf null ;;
    *) printf '%s' "$1" ;;
  esac
}

# Uptime from `last_used_at` while the instance runs; never from the 1970 timestamp of an instance that never started.
incus_uptime() {
  # status last_used_at
  [ "$1" = running ] || { printf null; return; }
  case "$2" in ''|1970*) printf null; return ;; esac
  _when=$(printf '%s' "$2" | sed 's/\..*//; s/T/ /; s/Z$//')
  _then=$(date -u -d "$_when" +%s 2>/dev/null)
  [ -n "$_then" ] || { printf null; return; }
  _now=$(date -u +%s 2>/dev/null)
  [ -n "$_now" ] && [ "$_now" -ge "$_then" ] && printf '%s' "$(( _now - _then ))" || printf null
}

incus_rows() {
  # id command
  _id=$1; _cmd=$2
  usable_cmd=$(incus_usable_cmd "$_cmd")
  if [ -z "$usable_cmd" ]; then
    add_status "$_id" false 0 "$(backend_name "$_id") no longer answers for this account; Rescan to look again"
    summary_add "$_id" 'not answering'
    return
  fi
  list=$(mktemp 2>/dev/null) || list=/tmp/bosun-incus.$$
  run $usable_cmd list --format json | json_objects > "$list"
  rows_before=$total
  running_before=$running
  hidden=0
  while IFS= read -r obj; do
    iname=$(json_field "$obj" name)
    [ -n "$iname" ] || continue
    itype=$(json_field "$obj" type)
    kind=vm
    [ "$itype" = container ] && kind=container
    if [ "$kind" = container ] && [ "$show_containers" != true ]; then hidden=$((hidden + 1)); continue; fi
    # Incus and LXD capitalise their status words (Running, Stopped, Frozen).
    status=$(json_field "$obj" status | tr 'A-Z' 'a-z')
    nstate=$(norm_state "$status")
    vcpu=$(incus_cpus "$(incus_cfg "$obj" limits.cpu)")
    # Memory: the limit from the (expanded) config; without one a container would report the HOST total, so it stays
    # unknown, while a VM reports its own guest RAM in state.memory.total.
    memory=null
    limit=$(incus_cfg "$obj" limits.memory)
    if [ -n "$limit" ]; then memory=$(size_mib "$limit")
    elif [ "$kind" = vm ]; then
      total_mem=$(json_inner "$obj" memory total)
      case "$total_mem" in ''|*[!0-9]*|0) ;; *) memory=$(awk -v b="$total_mem" 'BEGIN { printf "%d", b / 1048576 }') ;; esac
    fi
    # The root disk usually has no size of its own (state.disk is {} or null): the row shows it as unknown.
    disk=null
    autostart=$(autostart_value "$(incus_cfg "$obj" boot.autostart)")
    uptime=$(incus_uptime "$status" "$(json_field "$obj" last_used_at)")
    os=''
    image_os=$(incus_cfg "$obj" image.os)
    image_release=$(incus_cfg "$obj" image.release)
    [ -n "$image_os" ] && os="$image_os $image_release"
    add_row "$_id" "$iname" "$iname" "$nstate" "$vcpu" "$memory" "$disk" "$uptime" "$autostart" "$(printf '%s' "$os" | sed 's/ *$//')" "$kind"
  done < "$list"
  rm -f "$list"
  note=''
  [ "$hidden" -gt 0 ] && note="$hidden container(s) hidden: turn on \"Show containers\" in the widget settings"
  add_status "$_id" true "$((total - rows_before))" "$note"
  summary_add "$_id" "$((running - running_before))/$((total - rows_before)) running"
}

incus_control() {
  # backend id op
  backend=$1; iname=$2; op=$3
  # LXD's command is `lxc`; the backend id stays `lxd` everywhere else.
  [ "$backend" = lxd ] && cmd=$(vm_cmd lxc) || cmd=$(vm_cmd "$backend")
  case "$op" in
    start) set -- start "$iname" ;;
    shutdown) set -- stop "$iname" ;;
    reboot) set -- restart "$iname" ;;
    suspend) set -- pause "$iname" ;;
    resume) set -- resume "$iname" ;;
    destroy) set -- stop "$iname" --force ;;
    reset) set -- restart "$iname" --force ;;
  esac
  out=$(vm_run_err $cmd "$@" 2>&1); rc=$?
  if [ "$rc" -ne 0 ] || printf '%s' "$out" | grep -q '^Error'; then
    printf 'ERROR: %s\n' "$(printf '%s' "$out" | tr -d '\000-\037' | sed -n '$p' | cut -c1-300)"
    exit 1
  fi
  case "$op" in
    start) printf 'DONE Start requested.\n' ;;
    shutdown) printf 'DONE Shutdown requested. The instance may take a moment to stop.\n' ;;
    reboot) printf 'DONE Reboot requested.\n' ;;
    suspend) printf 'DONE Suspend requested.\n' ;;
    resume) printf 'DONE Resume requested.\n' ;;
    destroy) printf 'DONE The instance was forced off.\n' ;;
    reset) printf 'DONE Reset requested.\n' ;;
  esac
}
