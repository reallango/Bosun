#!/bin/sh
# Virtual Machines (Linux): one power action on one VM. Parameters: backend=<libvirt>, id=<the domain's UUID>,
# op=<start|shutdown|reboot|suspend|resume|destroy|reset>, access=<""|sudo> (the elevation the scan recorded). The id is
# validated before it reaches a command, is always passed quoted and never goes through an eval. `sudo -n` only, never a
# password prompt.
# Prints `DONE <text>` on success and `ERROR: <text>` (exit 1) on failure; a graceful shutdown returns at once.
# The libvirt fragment (libvirt.sh) is included above this comment by the package.
id=${BOSUN_PARAM_id:-}
backend=${BOSUN_PARAM_backend:-}
op=${BOSUN_PARAM_op:-}
access=${BOSUN_PARAM_access:-}
[ "$access" = sudo ] || access=''
# A graceful shutdown may wait for the guest, so every control command gets a generous timeout.
VM_TIMEOUT=70
is_uuid() { printf '%s' "$1" | grep -Eq '^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$'; }
[ "$backend" = libvirt ] || { echo 'ERROR: unsupported backend'; exit 2; }
is_uuid "$id" || { echo 'ERROR: invalid VM id'; exit 2; }
case "$op" in
  start|shutdown|reboot|suspend|resume|destroy|reset) ;;
  *) echo 'ERROR: unknown operation'; exit 2 ;;
esac
if [ "$access" = sudo ]; then virsh_cmd="sudo -n virsh -c qemu:///system"; else virsh_cmd="virsh -c qemu:///system"; fi
libvirt_control "$id" "$op"
