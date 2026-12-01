#!/bin/sh
# Virtual Machines (Linux): which VM software this host has, whether Bosun can use it as this account, and the host
# capabilities later stages need (KVM, CPU virtualisation, whether this is itself a VM, the package manager). Read-only:
# every probe has a short timeout and `sudo -n` is the only way to raise rights (never a password prompt). One JSON object:
#   {"scanned_at":ISO,"backends":[{...}],"usable":[ids],"usable_count":n,"usable_csv":"...","access":"...","host":{...}}
# `access` records how the VM tools are reached: `sudo` means every later script must run them as `sudo -n`.
# The backend fragments (libvirt.sh, proxmox.sh, incus.sh, vbox.sh) are included above this comment by the package.
# Every value is JSON-escaped; nothing here is a secret.
VM_TIMEOUT=8
backends=''
usable=''
usable_csv=''
usable_count=0
access=''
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
if have qm || [ -x /usr/sbin/qm ] || have pvesh || have pveversion || [ -e /etc/pve ]; then proxmox_present=true; fi
truenas_present=false
if have midclt; then truenas_present=true; fi

# ---- the backend this widget manages (one fragment) -------------------------------------------------------------
libvirt_detect

# ---- backends that are only detected: a later phase manages them --------------------------------------------------
# `installed` says the software is there; `usable` stays false, so nothing ever polls a backend Bosun cannot control.
parked() {
  # id name command
  _id=$1; _name=$2; _cmd=$3
  if ! have "$_cmd"; then add "$_id" "$_name" false false false '' 0 "$_name ($_cmd) is not installed" absent; return; fi
  # Ubuntu ships installer stubs (lxd-installer: /usr/sbin/lxc) that install the snap the first time they run (through
  # /run/lxd-installer.socket). A scan must never install anything, so a command that is a script pointing at an
  # installer or at a /snap/bin binary that does not exist yet is reported as absent and never executed.
  _path=$(command -v "$_cmd")
  if [ -f "$_path" ] && [ "$(head -c 2 "$_path" 2>/dev/null)" = '#!' ] \
     && grep -Eq 'lxd-installer|incus-installer|snap install|/snap/bin/' "$_path" 2>/dev/null \
     && [ ! -x "/snap/bin/$_cmd" ]; then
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
if have VBoxManage || [ -x /usr/bin/VBoxManage ]; then
  add virtualbox 'VirtualBox' true false false '' 0 'VirtualBox was detected, not supported yet' unsupported
else
  add virtualbox 'VirtualBox' false false false '' 0 'VirtualBox (VBoxManage) is not installed' absent
fi

# ---- VMware Workstation / Player (vmrun), also detected only -----------------------------------------------------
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
# A QEMU process a manager started is not "unmanaged": libvirt names its guest (`-name guest=`), and Incus and LXD point
# every path of theirs at /var/lib/incus, /run/incus, /var/lib/lxd or /var/snap/lxd. A QEMU whose parent is one of those
# managers' helpers is theirs as well, whatever its command line says. Only a stand-alone QEMU is reported.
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

printf '{"scanned_at":"%s","backends":[%s],"usable":[%s],"usable_count":%s,"usable_csv":"%s","access":"%s","host":{"os":"%s","id_like":"%s","kvm":%s,"cpu_virt":%s,"nested":%s,"is_vm":%s,"virt":"%s","package_manager":"%s"}}\n' \
  "$(esc "$(now_iso)")" "$backends" "$usable" "$usable_count" "$(esc "$usable_csv")" "$(esc "$access")" \
  "$(esc "$os")" "$(esc "$id_like")" "$(bool "$kvm")" "$(bool "$cpu_virt")" "$(bool "$nested")" "$(bool "$is_vm")" "$(esc "$virt")" "$(esc "$package_manager")"
exit 0
