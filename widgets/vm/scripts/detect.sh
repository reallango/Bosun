#!/bin/sh
# Virtual Machines (Linux): which VM software this host has, whether Bosun can use it as this account, and the host
# capabilities later stages need (KVM, CPU virtualisation, whether this is itself a VM, the package manager). Read-only:
# every probe has a short timeout and `sudo -n` is the only way to raise rights (never a password prompt). One JSON object:
#   {"scanned_at":ISO,"backends":[{...}],"usable":[ids],"usable_count":n,"usable_csv":"...","access":"...","host":{...}}
# `access` records how libvirt is reached: `sudo` means every later libvirt script must run `sudo -n virsh ...`.
# Every value is JSON-escaped; nothing here is a secret.
esc() { printf '%s' "$1" | tr -d '\000-\037' | sed 's/\\/\\\\/g; s/"/\\"/g' | cut -c1-200; }
have() { command -v "$1" >/dev/null 2>&1; }
bool() { [ "$1" = true ] && printf true || printf false; }
num() { case "$1" in ''|*[!0-9]*) printf 0 ;; *) printf '%s' "$1" ;; esac; }
run() { if have timeout; then timeout 8 "$@" 2>/dev/null; else "$@" 2>/dev/null; fi; }
# A command that needs root: try it as this account, then with passwordless sudo only.
now=$(date -u +%Y-%m-%dT%H:%M:%SZ 2>/dev/null || date +%Y-%m-%dT%H:%M:%SZ)

backends=''
usable=''
usable_csv=''
usable_count=0
libvirt_access=''
add() {
  # id name installed running usable version vm_count note state
  backends="${backends}${backends:+,}{\"id\":\"$(esc "$1")\",\"name\":\"$(esc "$2")\",\"installed\":$(bool "$3"),\"running\":$(bool "$4"),\"usable\":$(bool "$5"),\"version\":\"$(esc "$6")\",\"vm_count\":$(num "$7"),\"note\":\"$(esc "$8")\",\"state\":\"$(esc "$9")\"}"
  if [ "$5" = true ]; then
    usable="${usable}${usable:+,}\"$(esc "$1")\""
    usable_csv="${usable_csv}${usable_csv:+,}$(printf '%s' "$1" | tr -cd 'a-z0-9_')"
    usable_count=$((usable_count + 1))
  fi
}
count_lines() { sed '1d' | grep -v '^[[:space:]]*--' | grep -c . 2>/dev/null || true; }

# ---- host capabilities -------------------------------------------------------------------------------------------
os=''; id_like=''; package_manager=''
if [ -r /etc/os-release ]; then
  # shellcheck disable=SC1091
  . /etc/os-release
  os=${PRETTY_NAME:-${NAME:-${ID:-}}}
  id_like=${ID_LIKE:-}
fi
for pm in apt-get dnf yum zypper pacman apk; do
  if have "$pm"; then package_manager=$pm; break; fi
done
kvm=false; [ -e /dev/kvm ] && kvm=true
cpu_virt=false
if [ -r /proc/cpuinfo ] && grep -m1 '^flags' /proc/cpuinfo 2>/dev/null | grep -Eq ' (vmx|svm)( |$)'; then cpu_virt=true; fi
is_vm=false; virt=''
if have systemd-detect-virt; then
  virt=$(systemd-detect-virt --vm 2>/dev/null)
  [ -n "$virt" ] && [ "$virt" != none ] && is_vm=true
fi
nested=false
if [ "$is_vm" = true ] && [ "$cpu_virt" = true ]; then nested=true; fi

# ---- precedence: a Proxmox or TrueNAS host owns its VMs ---------------------------------------------------------
proxmox_present=false
if have qm || have pveversion || [ -e /etc/pve ]; then proxmox_present=true; fi
truenas_present=false
if have midclt; then truenas_present=true; fi

# ---- libvirt -----------------------------------------------------------------------------------------------------
libvirt_installed=false
if have virsh || have libvirtd || have virtqemud; then libvirt_installed=true; fi
if [ "$libvirt_installed" = true ]; then
  libvirt_running=false
  if have systemctl && { systemctl is-active --quiet libvirtd 2>/dev/null || systemctl is-active --quiet virtqemud 2>/dev/null; }; then libvirt_running=true; fi
  if [ "$libvirt_running" = false ] && { pgrep -x libvirtd >/dev/null 2>&1 || pgrep -x virtqemud >/dev/null 2>&1; }; then libvirt_running=true; fi
  virsh_cmd='virsh -c qemu:///system'
  libvirt_usable=false
  libvirt_access=''
  if run $virsh_cmd list --all >/dev/null 2>&1; then libvirt_usable=true; virsh_prefix=$virsh_cmd;
  elif have sudo && run sudo -n $virsh_cmd list --all >/dev/null 2>&1; then
    libvirt_usable=true; virsh_prefix="sudo -n $virsh_cmd"; libvirt_access=sudo
  fi
  version=$(run virsh --version | head -n 1)
  [ -n "$version" ] || version=$(run libvirtd --version | sed -n 's/.*libvirtd[^0-9]*\([0-9][0-9.]*\).*/\1/p' | head -n 1)
  vm_count=0; libvirt_note=''
  if [ "$libvirt_usable" = true ]; then
    vm_count=$(run $virsh_prefix list --all | count_lines)
    libvirt_note=''
  elif [ "$libvirt_running" = false ]; then
    libvirt_note='libvirt is installed but its daemon is not running'
  else
    libvirt_note='libvirt is installed but this account is not in the libvirt group and has no passwordless sudo'
  fi
  if [ "$proxmox_present" = true ]; then
    add libvirt 'libvirt / KVM' true "$libvirt_running" false "$version" 0 'Proxmox manages VMs here' managed
  elif [ "$truenas_present" = true ]; then
    add libvirt 'libvirt / KVM' true "$libvirt_running" false "$version" 0 'TrueNAS manages VMs here' managed
  else
    add libvirt 'libvirt / KVM' true "$libvirt_running" "$libvirt_usable" "$version" "$vm_count" "$libvirt_note" "$([ "$libvirt_usable" = true ] && echo usable || echo installed)"
  fi
else
  add libvirt 'libvirt / KVM' false false false '' 0 'libvirt (virsh) is not installed' absent
fi

# ---- Proxmox VE --------------------------------------------------------------------------------------------------
if [ "$proxmox_present" = true ]; then
  proxmox_running=false
  if have systemctl && systemctl is-active --quiet pvedaemon 2>/dev/null; then proxmox_running=true; fi
  proxmox_usable=false
  if have qm && run qm list >/dev/null 2>&1; then proxmox_usable=true; qm_prefix=qm;
  elif have qm && have sudo && run sudo -n qm list >/dev/null 2>&1; then proxmox_usable=true; qm_prefix='sudo -n qm'; fi
  version=$(run pveversion | head -n 1)
  vm_count=0; note=''
  if [ "$proxmox_usable" = true ]; then vm_count=$(run $qm_prefix list | count_lines);
  else note='Proxmox is installed but only root can list its VMs (no passwordless sudo for this account)'; fi
  add proxmox 'Proxmox VE' true "$proxmox_running" "$proxmox_usable" "$version" "$vm_count" "$note" "$([ "$proxmox_usable" = true ] && echo usable || echo installed)"
else
  add proxmox 'Proxmox VE' false false false '' 0 'Proxmox VE (qm) is not installed' absent
fi

# ---- Incus / LXD -------------------------------------------------------------------------------------------------
container_backend() {
  # id name command
  id=$1; name=$2; cmd=$3
  if ! have "$cmd"; then add "$id" "$name" false false false '' 0 "$name ($cmd) is not installed" absent; return; fi
  # Ubuntu ships installer stubs (lxd-installer: /usr/sbin/lxc) that install the snap the first time they run (through
  # /run/lxd-installer.socket). A scan must never install anything, so a command that is a script pointing at an
  # installer or at a /snap/bin binary that does not exist yet is never executed.
  cmd_path=$(command -v "$cmd")
  if [ -f "$cmd_path" ] && [ "$(head -c 2 "$cmd_path" 2>/dev/null)" = '#!' ] \
     && grep -Eq 'lxd-installer|incus-installer|snap install|/snap/bin/' "$cmd_path" 2>/dev/null \
     && [ ! -x "/snap/bin/$cmd" ]; then
    add "$id" "$name" false false false '' 0 "$name is not installed (only Ubuntu's installer stub $cmd_path, which installs the snap when run)" absent
    return
  fi
  usable_backend=false; prefix=$cmd
  if run $cmd list --format json >/dev/null 2>&1; then usable_backend=true;
  elif have sudo && run sudo -n $cmd list --format json >/dev/null 2>&1; then usable_backend=true; prefix="sudo -n $cmd"; fi
  version=$(run $cmd --version | head -n 1)
  vm_count=0; note=''
  if [ "$usable_backend" = true ]; then
    vm_count=$(run $prefix list --format json | grep -o '"name"[[:space:]]*:' | wc -l | tr -d ' ')
  else
    note="$name is installed but this account cannot list its instances (no socket access and no passwordless sudo)"
  fi
  if [ "$truenas_present" = true ]; then
    add "$id" "$name" true false false "$version" 0 'TrueNAS manages VMs here' managed
  else
    add "$id" "$name" true "$([ "$vm_count" -gt 0 ] && echo true || echo false)" "$usable_backend" "$version" "$vm_count" "$note" "$([ "$usable_backend" = true ] && echo usable || echo installed)"
  fi
}
container_backend incus 'Incus' incus
container_backend lxd 'LXD' lxc

# ---- VirtualBox --------------------------------------------------------------------------------------------------
if have VBoxManage || [ -x /usr/bin/VBoxManage ]; then
  vbox=VBoxManage; have VBoxManage || vbox=/usr/bin/VBoxManage
  version=$(run $vbox --version | head -n 1)
  vbox_usable=false; vm_count=0
  if run $vbox list vms >/dev/null 2>&1; then
    vbox_usable=true
    vm_count=$(run $vbox list vms | grep -c .)
  fi
  running=false; [ "$vm_count" -gt 0 ] && running=true
  if [ "$vbox_usable" = true ]; then
    add virtualbox 'VirtualBox' true "$running" true "$version" "$vm_count" '' usable
  else
    add virtualbox 'VirtualBox' true false false "$version" 0 'VirtualBox is installed but this account cannot list its VMs (not in the vboxusers group)' installed
  fi
else
  add virtualbox 'VirtualBox' false false false '' 0 'VirtualBox (VBoxManage) is not installed' absent
fi

# ---- VMware Workstation / Player (vmrun) -------------------------------------------------------------------------
if have vmrun || [ -x /usr/bin/vmrun ]; then
  vmrun=vmrun; have vmrun || vmrun=/usr/bin/vmrun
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

# ---- Xen ---------------------------------------------------------------------------------------------------------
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

# ---- TrueNAS (SCALE) ---------------------------------------------------------------------------------------------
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

# ---- QEMU processes no manager owns ------------------------------------------------------------------------------
unmanaged=0
if have ps; then
  unmanaged=$(ps -eo args= 2>/dev/null | grep -E '^[^ ]*qemu-system-' | grep -v -- '-name guest=' | grep -c . || true)
fi
if [ "$unmanaged" -gt 0 ]; then
  add qemu_unmanaged 'Unmanaged QEMU' true true false '' "$unmanaged" 'QEMU processes are running outside a manager; Bosun cannot control them' unmanaged
else
  add qemu_unmanaged 'Unmanaged QEMU' false false false '' 0 'No unmanaged QEMU processes are running' absent
fi

printf '{"scanned_at":"%s","backends":[%s],"usable":[%s],"usable_count":%s,"usable_csv":"%s","access":"%s","host":{"os":"%s","id_like":"%s","kvm":%s,"cpu_virt":%s,"nested":%s,"is_vm":%s,"virt":"%s","package_manager":"%s"}}\n' \
  "$(esc "$now")" "$backends" "$usable" "$usable_count" "$(esc "$usable_csv")" "$(esc "$libvirt_access")" \
  "$(esc "$os")" "$(esc "$id_like")" "$(bool "$kvm")" "$(bool "$cpu_virt")" "$(bool "$nested")" "$(bool "$is_vm")" "$(esc "$virt")" "$(esc "$package_manager")"
exit 0
