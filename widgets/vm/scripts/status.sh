#!/bin/sh
# Virtual Machines (Linux): the periodic status of the backends the scan found usable. It takes the usable ids as a
# parameter (`backends=a,b`) and only asks those backends again; nothing runs on a host where the scan found nothing.
# Read-only, short timeouts, `sudo -n` only. One JSON object:
#   {"checked_at":ISO,"backends":[{"id","name","ok","vm_count","note"}],"missing":[ids],"missing_text":"a, b"}
esc() { printf '%s' "$1" | tr -d '\000-\037' | sed 's/\\/\\\\/g; s/"/\\"/g' | cut -c1-200; }
have() { command -v "$1" >/dev/null 2>&1; }
run() { if have timeout; then timeout 8 "$@" 2>/dev/null; else "$@" 2>/dev/null; fi; }
num() { case "$1" in ''|*[!0-9]*) printf 0 ;; *) printf '%s' "$1" ;; esac; }
count_lines() { sed '1d' | grep -v '^[[:space:]]*--' | grep -c . 2>/dev/null || true; }
now=$(date -u +%Y-%m-%dT%H:%M:%SZ 2>/dev/null || date +%Y-%m-%dT%H:%M:%SZ)

# The parameter reaches the script as BOSUN_PARAM_backends; BOSUN_PARAMS is the same value as JSON.
ids=${BOSUN_PARAM_backends:-}
if [ -z "$ids" ] && [ -n "$BOSUN_PARAMS" ]; then
  ids=$(printf '%s' "$BOSUN_PARAMS" | sed -n 's/.*"backends"[[:space:]]*:[[:space:]]*"\([^"]*\)".*/\1/p')
fi

name_of() {
  case "$1" in
    libvirt) printf 'libvirt / KVM' ;;
    proxmox) printf 'Proxmox VE' ;;
    incus) printf 'Incus' ;;
    lxd) printf 'LXD' ;;
    virtualbox) printf 'VirtualBox' ;;
    vmware) printf 'VMware (vmrun)' ;;
    xen) printf 'Xen' ;;
    truenas) printf 'TrueNAS' ;;
    qemu_unmanaged) printf 'Unmanaged QEMU' ;;
    *) printf '%s' "$1" ;;
  esac
}

backends=''
missing=''
missing_text=''
add() {
  # id ok vm_count note
  backends="${backends}${backends:+,}{\"id\":\"$(esc "$1")\",\"name\":\"$(esc "$(name_of "$1")")\",\"ok\":$([ "$2" = true ] && printf true || printf false),\"vm_count\":$(num "$3"),\"note\":\"$(esc "$4")\"}"
  if [ "$2" != true ]; then
    missing="${missing}${missing:+,}\"$(esc "$1")\""
    missing_text="${missing_text}${missing_text:+, }$(name_of "$1")"
  fi
}

old_ifs=$IFS
IFS=','
for id in $ids; do
  id=$(printf '%s' "$id" | tr -cd 'a-z0-9_')
  [ -n "$id" ] || continue
  case "$id" in
    libvirt)
      if ! have virsh; then add libvirt false 0 'libvirt (virsh) is no longer installed; Rescan to look again'; continue; fi
      if run virsh -c qemu:///system list --all >/dev/null 2>&1; then
        add libvirt true "$(run virsh -c qemu:///system list --all | count_lines)" ''
      elif have sudo && run sudo -n virsh -c qemu:///system list --all >/dev/null 2>&1; then
        add libvirt true "$(run sudo -n virsh -c qemu:///system list --all | count_lines)" ''
      else
        add libvirt false 0 'libvirt no longer answers for this account; Rescan to look again'
      fi
      ;;
    proxmox)
      if ! have qm; then add proxmox false 0 'Proxmox (qm) is no longer installed; Rescan to look again'; continue; fi
      if run qm list >/dev/null 2>&1; then add proxmox true "$(run qm list | count_lines)" '';
      elif have sudo && run sudo -n qm list >/dev/null 2>&1; then add proxmox true "$(run sudo -n qm list | count_lines)" '';
      else add proxmox false 0 'Proxmox no longer answers for this account; Rescan to look again'; fi
      ;;
    incus|lxd)
      cmd=$id
      if ! have "$cmd"; then add "$id" false 0 "$(name_of "$id") is no longer installed; Rescan to look again"; continue; fi
      if run $cmd list --format json >/dev/null 2>&1; then
        add "$id" true "$(run $cmd list --format json | grep -o '"name"[[:space:]]*:' | wc -l | tr -d ' ')" ''
      elif have sudo && run sudo -n $cmd list --format json >/dev/null 2>&1; then
        add "$id" true "$(run sudo -n $cmd list --format json | grep -o '"name"[[:space:]]*:' | wc -l | tr -d ' ')" ''
      else add "$id" false 0 "$(name_of "$id") no longer answers for this account; Rescan to look again"; fi
      ;;
    virtualbox)
      vbox=VBoxManage; have VBoxManage || vbox=/usr/bin/VBoxManage
      if [ ! -x "$vbox" ] && ! have VBoxManage; then add virtualbox false 0 'VirtualBox (VBoxManage) is no longer installed; Rescan to look again'; continue; fi
      if run $vbox list vms >/dev/null 2>&1; then add virtualbox true "$(run $vbox list vms | grep -c .)" '';
      else add virtualbox false 0 'VirtualBox no longer answers for this account; Rescan to look again'; fi
      ;;
    vmware)
      vmrun=vmrun; have vmrun || vmrun=/usr/bin/vmrun
      if [ ! -x "$vmrun" ] && ! have vmrun; then add vmware false 0 'VMware (vmrun) is no longer installed; Rescan to look again'; continue; fi
      if run $vmrun list >/dev/null 2>&1; then add vmware true "$(run $vmrun list | sed '1d' | grep -c .)" '';
      else add vmware false 0 'vmrun no longer answers for this account; Rescan to look again'; fi
      ;;
    xen)
      if ! have xl; then add xen false 0 'Xen (xl) is no longer installed; Rescan to look again'; continue; fi
      if run xl list >/dev/null 2>&1; then add xen true "$(run xl list | count_lines)" '';
      elif have sudo && run sudo -n xl list >/dev/null 2>&1; then add xen true "$(run sudo -n xl list | count_lines)" '';
      else add xen false 0 'Xen no longer answers for this account; Rescan to look again'; fi
      ;;
    truenas)
      if ! have midclt; then add truenas false 0 'TrueNAS (midclt) is no longer installed; Rescan to look again'; continue; fi
      if run midclt call vm.query >/dev/null 2>&1; then add truenas true "$(run midclt call vm.query | grep -o '"id"[[:space:]]*:' | wc -l | tr -d ' ')" '';
      elif have sudo && run sudo -n midclt call vm.query >/dev/null 2>&1; then add truenas true "$(run sudo -n midclt call vm.query | grep -o '"id"[[:space:]]*:' | wc -l | tr -d ' ')" '';
      else add truenas false 0 'TrueNAS no longer answers for this account; Rescan to look again'; fi
      ;;
    qemu_unmanaged)
      running=$(ps -eo args= 2>/dev/null | grep -E '^[^ ]*qemu-system-' | grep -v -- '-name guest=' | grep -c . || true)
      add qemu_unmanaged true "$running" ''
      ;;
  esac
done
IFS=$old_ifs

printf '{"checked_at":"%s","backends":[%s],"missing":[%s],"missing_text":"%s"}\n' \
  "$(esc "$now")" "$backends" "$missing" "$(esc "$missing_text")"
exit 0
