#!/bin/sh
# Virtual Machines (Linux): one power action on one libvirt domain, named by its UUID (never by name, so a value can
# never become another argument). Parameters: backend=libvirt, id=<uuid>, op=<start|shutdown|reboot|suspend|resume|
# destroy|reset>, access=<""|sudo> (the elevation the scan recorded). `sudo -n` only, never a password prompt.
# Prints `DONE <text>` on success and `ERROR: <text>` (exit 1) on failure; a graceful shutdown returns at once.
id=${BOSUN_PARAM_id:-}
backend=${BOSUN_PARAM_backend:-}
op=${BOSUN_PARAM_op:-}
access=${BOSUN_PARAM_access:-}
if ! printf '%s' "$id" | grep -Eq '^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$'; then
  echo 'ERROR: invalid VM id'; exit 2
fi
if [ "$backend" != libvirt ]; then echo "ERROR: unsupported backend"; exit 2; fi
case "$op" in
  start|shutdown|reboot|suspend|resume|destroy|reset) ;;
  *) echo 'ERROR: unknown operation'; exit 2 ;;
esac
if [ "$access" = sudo ]; then virsh_cmd="sudo -n virsh -c qemu:///system"; else virsh_cmd="virsh -c qemu:///system"; fi
if command -v timeout >/dev/null 2>&1; then
  out=$(timeout 30 $virsh_cmd "$op" "$id" 2>&1); rc=$?
else
  out=$($virsh_cmd "$op" "$id" 2>&1); rc=$?
fi
if [ "$rc" -ne 0 ]; then
  printf 'ERROR: %s\n' "$(printf '%s' "$out" | tr -d '\000-\037' | sed -n '$p' | cut -c1-300)"
  exit 1
fi
case "$op" in
  start) printf 'DONE Start requested.\n' ;;
  shutdown) printf 'DONE Shutdown requested. The guest may take a moment to stop.\n' ;;
  reboot) printf 'DONE Reboot requested.\n' ;;
  suspend) printf 'DONE Suspend requested.\n' ;;
  resume) printf 'DONE Resume requested.\n' ;;
  destroy) printf 'DONE The VM was forced off.\n' ;;
  reset) printf 'DONE Reset requested.\n' ;;
esac
exit 0
