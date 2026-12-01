#!/bin/sh
# Virtual Machines (Linux): one power action on one VM. Parameters: backend=<libvirt|proxmox|incus|lxd|virtualbox>,
# id=<the backend's id>, op=<start|shutdown|reboot|suspend|resume|destroy|reset>, access=<""|sudo> (the elevation the scan
# recorded). The id is validated against the backend's own shape before it reaches a command, is always passed quoted and
# never goes through an eval. `sudo -n` only, never a password prompt.
# Prints `DONE <text>` on success and `ERROR: <text>` (exit 1) on failure; a graceful shutdown returns at once.
# The backend fragments (libvirt.sh, proxmox.sh, incus.sh, vbox.sh) are included above this comment by the package.
id=${BOSUN_PARAM_id:-}
backend=${BOSUN_PARAM_backend:-}
op=${BOSUN_PARAM_op:-}
access=${BOSUN_PARAM_access:-}
[ "$access" = sudo ] || access=''
# A graceful shutdown may wait for the guest, so every control command gets a generous timeout.
VM_TIMEOUT=70
is_uuid() { printf '%s' "$1" | grep -Eq '^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$'; }
is_vmid() { printf '%s' "$1" | grep -Eq '^[1-9][0-9]{2,8}$'; }
is_name() { printf '%s' "$1" | grep -Eq '^[a-zA-Z][a-zA-Z0-9-]{0,62}$'; }
case "$backend" in
  libvirt|virtualbox) is_uuid "$id" || { echo 'ERROR: invalid VM id'; exit 2; } ;;
  proxmox) is_vmid "$id" || { echo 'ERROR: invalid VM id'; exit 2; } ;;
  incus|lxd) is_name "$id" || { echo 'ERROR: invalid VM id'; exit 2; } ;;
  *) echo 'ERROR: unsupported backend'; exit 2 ;;
esac
case "$op" in
  start|shutdown|reboot|suspend|resume|destroy|reset) ;;
  *) echo 'ERROR: unknown operation'; exit 2 ;;
esac
if [ "$access" = sudo ]; then virsh_cmd="sudo -n virsh -c qemu:///system"; else virsh_cmd="virsh -c qemu:///system"; fi
case "$backend" in
  libvirt) libvirt_control "$id" "$op" ;;
  proxmox) proxmox_control "$id" "$op" ;;
  incus|lxd) incus_control "$backend" "$id" "$op" ;;
  virtualbox) vbox_control "$id" "$op" ;;
esac
