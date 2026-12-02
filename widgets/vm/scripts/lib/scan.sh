# Virtual Machines: the host scan and the Stage 2 install offer. Included by detect.sh (the Scan/Rescan action) and by
# install.sh, which runs it again at the end so a successful install stores a fresh result. The backend fragment
# (libvirt.sh) and the apt warning fragment (apt_install.sh) are included next to this file.
VM_TIMEOUT=8

# The one-line message the widget shows for a host where no usable backend was found. It never suggests an install
# Bosun cannot do: the target list is deliberately short (libvirt on Debian/Ubuntu, Hyper-V on Windows Pro/Server).
install_plan_linux() {
  # usable_count libvirt_installed package_manager distro_id distro_like kvm cpu_virt os [libvirt_note] [warning] [bosun_host]
  _uc=$1; _li=$2; _pm=$3; _id=$4; _like=$5; _kvm=$6; _cpu=$7; _os=$8; _note=${9:-}; _warning=${10:-}; _bosun=${11:-false}
  _offer=false; _target=''; _reason=''; _blocker=''; _summary=''
  if [ "$_uc" -gt 0 ]; then
    _reason=''
  elif [ "$_li" = true ]; then
    if [ -n "$_note" ]; then
      _reason="Bosun will not install libvirt again: $_note."
    else
      _reason='libvirt is already installed on this host but is not usable yet; fix the reason the scan gives instead of installing it again.'
    fi
  else
    case " $_id $_like " in
      *' ubuntu '*|*' debian '*|*' raspbian '*) _apt=true ;;
      *) _apt=false ;;
    esac
    if [ "$_pm" != apt-get ] || [ "$_apt" = false ]; then
      _reason="Bosun can install libvirt on Debian/Ubuntu and Hyper-V on Windows Pro/Server; this host is ${_os:-this Linux}."
    elif [ "$_kvm" != true ] || [ "$_cpu" != true ]; then
      _blocker='Virtualization is off in the BIOS, or this host is a VM without nested virtualization: there is no /dev/kvm or no vmx/svm CPU flag.'
      _reason="Bosun cannot install libvirt here: $_blocker"
    else
      _offer=true; _target=libvirt
      _reason="This is ${_os:-Debian/Ubuntu} with hardware virtualization; libvirt/KVM is the supported choice."
      _summary='Installs qemu-system-x86, qemu-utils, libvirt-daemon-system, libvirt-clients, virtinst and ovmf with apt-get --no-install-recommends; adds the Bosun SSH account to the libvirt and kvm groups; starts libvirtd; leaves the libvirt default NAT network off.'
    fi
  fi
  _message=$_reason
  printf '{"offer":%s,"target":"%s","reason":"%s","blocker":"%s","summary":"%s","message":"%s","warning":"%s","bosun_host":%s}' \
    "$(bool "$_offer")" "$(esc "$_target")" "$(esc400 "$_reason")" "$(esc400 "$_blocker")" "$(esc400 "$_summary")" "$(esc400 "$_message")" \
    "$(esc1000 "$_warning")" "$(bool "$_bosun")"
}

scan_host() {
  backends=''; usable=''; usable_csv=''; usable_count=0; access=''; creatable=false
  add() {
    # id name installed running usable version vm_count note state
    backends="${backends}${backends:+,}{\"id\":\"$(esc "$1")\",\"name\":\"$(esc "$2")\",\"installed\":$(bool "$3"),\"running\":$(bool "$4"),\"usable\":$(bool "$5"),\"version\":\"$(esc "$6")\",\"vm_count\":$(num "$7"),\"note\":\"$(esc "$8")\",\"state\":\"$(esc "$9")\"}"
    if [ "$5" = true ]; then
      usable="${usable}${usable:+,}\"$(esc "$1")\""
      usable_csv="${usable_csv}${usable_csv:+,}$(printf '%s' "$1" | tr -cd 'a-z0-9_')"
      usable_count=$((usable_count + 1))
      case "$1" in libvirt|hyperv) creatable=true ;; esac
    fi
  }
  count_lines() { sed '1d' | grep -v '^[[:space:]]*--' | grep -c . 2>/dev/null || true; }

  # ---- host capabilities ---------------------------------------------------------------------------------------
  os=''; id_like=''; package_manager=''; distro_id=''
  if [ -r "${VM_ROOT}/etc/os-release" ]; then
    # shellcheck disable=SC1091
    . "${VM_ROOT}/etc/os-release"
    os=${PRETTY_NAME:-${NAME:-${ID:-}}}
    id_like=${ID_LIKE:-}
    distro_id=${ID:-}
  fi
  for pm in apt-get dnf yum zypper pacman apk; do
    if have "$pm"; then package_manager=$pm; break; fi
  done
  kvm=false; host_has_kvm && kvm=true
  cpu_virt=false
  if host_has_cpu_virt; then cpu_virt=true; fi
  is_vm=false; virt=''
  if have systemd-detect-virt; then
    virt=$(systemd-detect-virt --vm 2>/dev/null)
    [ -n "$virt" ] && [ "$virt" != none ] && is_vm=true
  fi
  nested=false
  if [ "$is_vm" = true ] && [ "$cpu_virt" = true ]; then nested=true; fi

  # ---- precedence: a Proxmox or TrueNAS host owns its VMs ----------------------------------------------------
  proxmox_present=false
  if have qm || [ -x "${VM_ROOT}/usr/sbin/qm" ] || have pvesh || have pveversion || [ -e "${VM_ROOT}/etc/pve" ]; then proxmox_present=true; fi
  truenas_present=false
  if have midclt; then truenas_present=true; fi

  # ---- the backend this widget manages (one fragment) ---------------------------------------------------------
  libvirt_detect

  # ---- backends that are only detected: a later phase manages them -------------------------------------------
  parked() {
    # id name command
    _id=$1; _name=$2; _cmd=$3
    if ! have "$_cmd"; then add "$_id" "$_name" false false false '' 0 "$_name ($_cmd) is not installed" absent; return; fi
    _path=$(command -v "$_cmd")
    if [ -f "$_path" ] && [ "$(head -c 2 "$_path" 2>/dev/null)" = '#!' ] \
       && grep -Eq 'lxd-installer|incus-installer|snap install|/snap/bin/' "$_path" 2>/dev/null \
       && [ ! -x "${VM_ROOT}/snap/bin/$_cmd" ]; then
      add "$_id" "$_name" false false false '' 0 "$_name is not installed (only Ubuntu's installer stub $_path, which installs the snap when run)" absent
      return
    fi
    add "$_id" "$_name" true false false '' 0 "$_name was detected, not supported yet" unsupported
  }
  if [ "$proxmox_present" = true ]; then
    add proxmox 'Proxmox VE' true false false '' 0 'Proxmox VE was detected, not supported yet' unsupported
  else
    add proxmox 'Proxmox VE' false false false '' 0 'Proxmox VE (qm) is not installed' absent
  fi
  parked incus 'Incus' incus
  parked lxd 'LXD' lxc
  if have VBoxManage || [ -x "${VM_ROOT}/usr/bin/VBoxManage" ]; then
    add virtualbox 'VirtualBox' true false false '' 0 'VirtualBox was detected, not supported yet' unsupported
  else
    add virtualbox 'VirtualBox' false false false '' 0 'VirtualBox (VBoxManage) is not installed' absent
  fi

  # ---- VMware Workstation / Player (vmrun), also detected only ------------------------------------------------
  if have vmrun || [ -x "${VM_ROOT}/usr/bin/vmrun" ]; then
    vmrun=vmrun; have vmrun || vmrun="${VM_ROOT}/usr/bin/vmrun"
    running_list=$(run $vmrun list)
    if [ $? -eq 0 ]; then
      vm_count=$(printf '%s\n' "$running_list" | sed '1d' | grep -c .)
      add vmware 'VMware (vmrun)' true "$([ "$vm_count" -gt 0 ] && echo true || echo false)" true '' "$vm_count" '' usable
    else
      add vmware 'VMware (vmrun)' true false false '' 0 'vmrun is installed but this account cannot list its VMs' installed
    fi
  else
    add vmware 'VMware (vmrun)' false false false '' 0 'VMware (vmrun) is not installed' absent
  fi

  # ---- Xen ----------------------------------------------------------------------------------------------------
  if have xl || have xe; then
    version=''
    if have xl; then version=$(run xl info | sed -n 's/^xen_version[[:space:]]*:[[:space:]]*//p' | head -n 1); fi
    xen_usable=false; vm_count=0
    if have xl && { run xl list >/dev/null 2>&1 || { have sudo && run sudo -n xl list >/dev/null 2>&1; }; }; then
      xen_usable=true
      if run xl list >/dev/null 2>&1; then vm_count=$(run xl list | count_lines); else vm_count=$(run sudo -n xl list | count_lines); fi
    fi
    note=''
    [ "$xen_usable" = false ] && note='Xen is installed but this account cannot list its domains (no passwordless sudo)'
    add xen 'Xen' true "$xen_usable" "$xen_usable" "$version" "$vm_count" "$note" "$([ "$xen_usable" = true ] && echo usable || echo installed)"
  else
    add xen 'Xen' false false false '' 0 'Xen (xl/xe) is not installed' absent
  fi

  # ---- TrueNAS (SCALE) ----------------------------------------------------------------------------------------
  if [ "$truenas_present" = true ]; then
    truenas_usable=false; vm_count=0; version=''
    if run midclt call vm.query >/dev/null 2>&1; then
      truenas_usable=true
      vm_count=$(run midclt call vm.query | grep -o '"id"[[:space:]]*:' | wc -l | tr -d ' ')
    elif have sudo && run sudo -n midclt call vm.query >/dev/null 2>&1; then
      truenas_usable=true
      vm_count=$(run sudo -n midclt call vm.query | grep -o '"id"[[:space:]]*:' | wc -l | tr -d ' ')
    fi
    version=$(run midclt call system.info | tr ',' '\n' | sed -n 's/.*"version"[[:space:]]*:[[:space:]]*"\([^"]*\)".*/\1/p' | head -n 1)
    note=''
    [ "$truenas_usable" = false ] && note='TrueNAS is installed but this account cannot query its VMs (no passwordless sudo)'
    add truenas 'TrueNAS' true "$truenas_usable" "$truenas_usable" "$version" "$vm_count" "$note" "$([ "$truenas_usable" = true ] && echo usable || echo installed)"
  else
    add truenas 'TrueNAS' false false false '' 0 'TrueNAS (midclt) is not installed' absent
  fi

  # ---- QEMU processes no manager owns -------------------------------------------------------------------------
  unmanaged=0
  if have ps; then
    managers=$(ps -eo pid=,comm= 2>/dev/null | awk '$2 ~ /^(incusd|lxd|forkexec|forkuevent|libvirtd|virtqemud)$/ { printf " %s ", $1 }' || true)
    unmanaged=$(ps -eo pid=,ppid=,args= 2>/dev/null | awk -v managers=" $managers " '
      {
        ppid = $2
        args = $0
        sub(/^[ \t]*[0-9]+[ \t]+[0-9]+[ \t]*/, "", args)
        if (args !~ /^[^ ]*qemu-system-/) next
        if (args ~ /-name guest=/) next
        if (args ~ /\/var\/lib\/incus|\/run\/incus|\/var\/lib\/lxd|\/var\/snap\/lxd/) next
        if (index(managers, " " ppid " ")) next
        n++
      }
      END { print n + 0 }' || true)
  fi
  if [ "$unmanaged" -gt 0 ]; then
    add qemu_unmanaged 'Unmanaged QEMU' true true false '' "$unmanaged" 'QEMU processes are running outside a manager; Bosun cannot control them' unmanaged
  else
    add qemu_unmanaged 'Unmanaged QEMU' false false false '' 0 'No unmanaged QEMU processes are running' absent
  fi

  libvirt_installed=false
  case "$backends" in *'"id":"libvirt","name":"libvirt / KVM","installed":true'*) libvirt_installed=true ;; esac
  install_warning=''; install_bosun=false
  if [ "$usable_count" -eq 0 ] && [ "$libvirt_installed" = false ] && [ "$package_manager" = apt-get ] && [ "$kvm" = true ] && [ "$cpu_virt" = true ]; then
    case " $distro_id $id_like " in
      *' ubuntu '*|*' debian '*|*' raspbian '*)
        install_warning=$(apt_install_warning)
        if [ -n "$install_warning" ] && apt_bosun_host; then
          install_bosun=true
          install_warning="$install_warning This host runs Bosun itself: installing can restart Bosun and this page can drop out until it is back."
        fi
        ;;
    esac
  fi
  install=$(install_plan_linux "$usable_count" "$libvirt_installed" "$package_manager" "$distro_id" "$id_like" "$kvm" "$cpu_virt" "$os" "$libvirt_note" "$install_warning" "$install_bosun")
  printf '{"scanned_at":"%s","backends":[%s],"usable":[%s],"usable_count":%s,"usable_csv":"%s","creatable":%s,"access":"%s","host":{"os":"%s","id_like":"%s","kvm":%s,"cpu_virt":%s,"nested":%s,"is_vm":%s,"virt":"%s","package_manager":"%s"},"install":%s,"restart_required":false,"install_result":%s}\n' \
    "$(esc "$(now_iso)")" "$backends" "$usable" "$usable_count" "$(esc "$usable_csv")" "$(bool "$creatable")" "$(esc "$access")" \
    "$(esc "$os")" "$(esc "$id_like")" "$(bool "$kvm")" "$(bool "$cpu_virt")" "$(bool "$nested")" "$(bool "$is_vm")" "$(esc "$virt")" "$(esc "$package_manager")" \
    "$install" "${install_result_json:-null}"
}
