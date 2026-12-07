# libvirt / KVM (included by detect.sh, vms.sh and control.sh). Reached as this account directly, or through `sudo -n`
# when the scan recorded `access=sudo`; a domain is always named by its UUID.
libvirt_detect() {
  libvirt_note=''
  if ! have virsh && ! have libvirtd && ! have virtqemud; then
    add libvirt 'libvirt / KVM' false false false '' 0 'libvirt (virsh) is not installed' absent
    return
  fi
  libvirt_running=false
  if have systemctl && { systemctl is-active --quiet libvirtd 2>/dev/null || systemctl is-active --quiet virtqemud 2>/dev/null; }; then libvirt_running=true; fi
  if [ "$libvirt_running" = false ] && { pgrep -x libvirtd >/dev/null 2>&1 || pgrep -x virtqemud >/dev/null 2>&1; }; then libvirt_running=true; fi
  virsh_cmd='virsh -c qemu:///system'
  libvirt_usable=false
  if run $virsh_cmd list --all >/dev/null 2>&1; then libvirt_usable=true; virsh_prefix=$virsh_cmd;
  elif have sudo && run sudo -n $virsh_cmd list --all >/dev/null 2>&1; then
    libvirt_usable=true; virsh_prefix="sudo -n $virsh_cmd"; access=sudo
  fi
  version=$(run virsh --version | head -n 1)
  [ -n "$version" ] || version=$(run libvirtd --version | sed -n 's/.*libvirtd[^0-9]*\([0-9][0-9.]*\).*/\1/p' | head -n 1)
  vm_count=0; libvirt_note=''
  if [ "$libvirt_usable" = true ]; then
    vm_count=$(run $virsh_prefix list --all | sed '1d' | grep -v '^[[:space:]]*--' | grep -c . 2>/dev/null || true)
  elif [ "$libvirt_running" = false ]; then
    libvirt_note='libvirt is installed but its daemon is not running'
    [ -r "${VM_ROOT}/etc/unraid-version" ] && libvirt_note="Unraid's VM service is off; enable it in Settings > VM Manager"
  else
    libvirt_note='libvirt is installed but this account is not in the libvirt group and has no passwordless sudo'
  fi
  if [ "$proxmox_present" = true ]; then
    libvirt_note='Proxmox manages VMs here'
    add libvirt 'libvirt / KVM' true "$libvirt_running" false "$version" 0 "$libvirt_note" managed
  elif [ "$truenas_present" = true ]; then
    libvirt_note='TrueNAS manages VMs here'
    add libvirt 'libvirt / KVM' true "$libvirt_running" false "$version" 0 "$libvirt_note" managed
  else
    add libvirt 'libvirt / KVM' true "$libvirt_running" "$libvirt_usable" "$version" "$vm_count" "$libvirt_note" "$([ "$libvirt_usable" = true ] && echo usable || echo installed)"
  fi
}

lv_nic_info() {
  # id mac -> type|source|mac for one adapter, or nothing. `domiflist` prints Interface Type Source Model MAC.
  $virsh_cmd domiflist "$1" 2>/dev/null | awk -v m="$2" 'tolower($NF) == tolower(m) { print $2 "|" $3 "|" $NF; exit }'
}

lv_snapshot_counts() {
  # id -> count|current. One snapshot-list call per VM; snapshot-current only when there is at least one snapshot.
  _names=$(run $virsh_cmd snapshot-list --name "$1" 2>/dev/null | sed '/^[[:space:]]*$/d')
  _n=0
  [ -n "$_names" ] && _n=$(printf '%s\n' "$_names" | wc -l | tr -d ' ')
  _cur=''
  if [ "$_n" -gt 0 ]; then
    _cur=$(run $virsh_cmd snapshot-current --name "$1" 2>/dev/null | sed -n '1p' | tr -d '\r')
  fi
  printf '%s|%s' "$_n" "$_cur"
}

lv_json_nics() {
  # The domain's adapters as JSON: id is the MAC (what attach/detach take), name the host-side interface, and network
  # the same `network=`/`bridge=` value the inventory lists.
  _list=$($virsh_cmd domiflist "$1" 2>/dev/null | awk 'NR > 2 && NF >= 5 { print $1 "|" $2 "|" $3 "|" $5 }')
  _first=1
  printf '['
  while IFS='|' read -r _if _type _src _mac; do
    [ -n "$_mac" ] || continue
    _net=''
    case "$_type" in
      network) _net="network=$_src" ;;
      bridge) _net="bridge=$_src" ;;
    esac
    _label=$_if
    [ -n "$_net" ] && _label="$_label ($_net)"
    _label="$_label $_mac"
    [ "$_first" = 1 ] || printf ','
    _first=0
    printf '{"id":"%s","name":"%s","mac":"%s","network":"%s","label":"%s"}' \
      "$(esc "$_mac")" "$(esc "$_if")" "$(esc "$_mac")" "$(esc "$_net")" "$(esc "$_label")"
  done <<EOF
$_list
EOF
  printf ']'
}

libvirt_rows() {
  if ! have virsh; then
    add_status libvirt false 0 'libvirt (virsh) is no longer installed; Rescan to look again'
    summary_add libvirt 'not answering'
    return
  fi
  stats=$(mktemp 2>/dev/null) || stats=/tmp/bosun-vmstats.$$
  if ! run $virsh_cmd domstats --raw --state --vcpu --balloon --block > "$stats" 2>/dev/null; then
    rm -f "$stats"
    add_status libvirt false 0 'libvirt no longer answers for this account; Rescan to look again'
    summary_add libvirt 'not answering'
    return
  fi
  parsed="$stats.rows"
  # `domstats --raw` names each domain only in its `Domain: 'name'` header (no UUID); one `list --uuid --name` call maps
  # names (unique per host) to UUIDs, which the actions use.
  uuids="$stats.uuids"
  run $virsh_cmd list --all --uuid --name > "$uuids" 2>/dev/null || : > "$uuids"
  awk -v uuidfile="$uuids" '
    BEGIN {
      while ((getline l < uuidfile) > 0) { sub(/^[ \t]+/, "", l); sub(/[ \t]+$/, "", l); n = index(l, " "); if (n > 0) byname[substr(l, n + 1)] = substr(l, 1, n - 1) }
    }
    function flush() {
      if (name == "" && uuid == "") return
      if (uuid == "" && (name in byname)) uuid = byname[name]
      if (uuid == "") return
      cpu = (vmax != "" ? vmax : vcur)
      mem = (mmax != "" ? mmax : mact)
      printf "%s|%s|%s|%s|%s|%s\n", uuid, name, state, cpu, mem, disk
    }
    /^Domain:/ {
      flush(); uuid = ""; state = ""; vmax = ""; vcur = ""; mmax = ""; mact = ""; disk = 0
      name = $0; sub(/^Domain:[ \t]*/, "", name); gsub(/^'"'"'|'"'"'[ \t]*$/, "", name)
      next
    }
    {
      line = $0; sub(/^[ \t]+/, "", line); i = index(line, "=")
      if (i == 0) next
      k = substr(line, 1, i - 1); v = substr(line, i + 1)
      if (k == "state.state" || k == "domain.state") state = v
      else if (k == "domain.uuid") uuid = v
      else if (k == "domain.name") name = v
      else if (k == "vcpu.maximum") vmax = v
      else if (k == "vcpu.current") vcur = v
      else if (k == "balloon.maximum" || k == "memory.maximum") mmax = v
      else if (k == "balloon.current" || k == "memory.actual") mact = v
      else if (k ~ /^block\.[0-9]+\.capacity$/) disk += v
    }
    END { flush() }
  ' "$stats" > "$parsed" 2>/dev/null
  rm -f "$uuids"
  rm -f "$stats"
  # libvirt does not report a domain's uptime, but its qemu process start time is that uptime. One `ps` for all of them.
  psfile=$(mktemp 2>/dev/null) || psfile=/tmp/bosun-vmps.$$
  if have ps; then run ps -eo etimes=,args= > "$psfile" 2>/dev/null; else : > "$psfile"; fi
  count=0
  rows_before=$total
  running_before=$running
  budget=$(date +%s 2>/dev/null || printf 0)
  while IFS='|' read -r uuid dname state vcpu mem disk; do
    [ -n "$uuid" ] || continue
    [ -n "$dname" ] || dname=$uuid
    nstate=$(norm_state "$state")
    autostart=null; os=''
    # A graphical console is a row fact: whether a VNC display exists (the Console action) or not (Enable console), and
    # whether it listens on a non-local address. null means the XML could not be read in this run (no button offered).
    console_kind=''; console_available=null; console_note=''
    snap_count=null; current_snap=''
    # The per-domain calls stay inside the 60 s command limit: after 35 s the rest of the list is reported without
    # autostart, OS and snapshot counts instead of letting the whole command be killed.
    if [ "$budget" -eq 0 ] || [ $(( $(date +%s 2>/dev/null || printf 0) - budget )) -lt 35 ]; then
      info=$(run $virsh_cmd dominfo "$uuid")
      case "$info" in *"Autostart:"*enable*) autostart=always ;; *"Autostart:"*disable*) autostart=never ;; esac
      case "$info" in *"Managed save:"*yes*) [ "$nstate" = running ] || nstate=saved ;; esac
      # The guest OS, when the domain carries libosinfo metadata (virt-install --osinfo writes it).
      xml=$(run $virsh_cmd dumpxml --inactive "$uuid")
      case "$xml" in
        *libosinfo*) os=$(printf '%s' "$xml" | sed -n 's/.*libosinfo:os id="\([^"]*\)".*/\1/p' | head -n 1 | sed 's|^[a-z]*://[^/]*/[^/]*/||; s|/| |') ;;
      esac
      _sc=$(lv_snapshot_counts "$uuid")
      snap_count=${_sc%%|*}
      current_snap=${_sc#*|}
      case "$snap_count" in ''|*[!0-9]*) snap_count=null ;; esac
      if [ -n "$xml" ]; then
        console_available=false
        if printf '%s' "$xml" | sed 's/></>\n</g' | grep '<graphics' | grep -q "type='vnc'"; then
          console_kind=vnc; console_available=true
          gline=$(printf '%s' "$xml" | sed 's/></>\n</g' | grep '<graphics' | grep "type='vnc'" | head -n 1)
          listen=$(printf '%s' "$gline" | sed -n "s/.*listen='\([^']*\)'.*/\1/p" | head -n 1)
          case "$listen" in
            ''|127.0.0.1|localhost|::1) ;;
            *) console_note="Console listens on $listen (reachable from the network)" ;;
          esac
        elif printf '%s' "$xml" | sed 's/></>\n</g' | grep '<graphics' | grep -q "type='spice'"; then
          console_kind=spice; console_note='SPICE console; Enable console adds a local VNC console'
        fi
      fi
    fi
    uptime=null
    if [ "$nstate" = running ]; then
      secs=$(grep -F -- "-uuid $uuid" "$psfile" 2>/dev/null | head -n 1 | sed 's/^[[:space:]]*//; s/[[:space:]].*//')
      case "$secs" in ''|*[!0-9]*) ;; *) uptime=$secs ;; esac
    fi
    mb=$(awk -v k="$mem" 'BEGIN { if (k == "") k = 0; printf "%d", k / 1024 }')
    gb=$(awk -v b="$disk" 'BEGIN { if (b == "") b = 0; if (b == 0) print "0"; else printf "%.1f", b / 1073741824 }')
    case "$gb" in ''|*[!0-9.]*) gb=0 ;; esac
    nics=$(lv_json_nics "$uuid")
    add_row libvirt "$uuid" "$dname" "$nstate" "$vcpu" "$mb" "$gb" "$uptime" "$autostart" "$os" vm null "$nics" "$snap_count" "$current_snap"
    count=$((count + 1))
  done < "$parsed"
  rm -f "$parsed" "$psfile"
  add_status libvirt true "$count" ''
  summary_add libvirt "$((running - running_before))/$((total - rows_before)) running"
}

libvirt_control() {
  # id op
  if command -v timeout >/dev/null 2>&1; then
    out=$(timeout 30 $virsh_cmd "$2" "$1" 2>&1); rc=$?
  else
    out=$($virsh_cmd "$2" "$1" 2>&1); rc=$?
  fi
  if [ "$rc" -ne 0 ]; then
    printf 'ERROR: %s\n' "$(printf '%s' "$out" | tr -d '\000-\037' | sed -n '$p' | cut -c1-300)"
    exit 1
  fi
  case "$2" in
    start) printf 'DONE Start requested.\n' ;;
    shutdown) printf 'DONE Shutdown requested. The guest may take a moment to stop.\n' ;;
    reboot) printf 'DONE Reboot requested.\n' ;;
    suspend) printf 'DONE Suspend requested.\n' ;;
    resume) printf 'DONE Resume requested.\n' ;;
    destroy) printf 'DONE The VM was forced off.\n' ;;
    reset) printf 'DONE Reset requested.\n' ;;
  esac
}
