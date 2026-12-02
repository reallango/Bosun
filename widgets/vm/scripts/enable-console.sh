#!/bin/sh
# Virtual Machines (Linux): add a local VNC console to a VM's persistent definition. Parameters: id=<the domain's UUID>,
# access=<""|sudo>. Adds <graphics type='vnc' listen='127.0.0.1' autoport='yes'/> and, when missing, a video device and
# a USB tablet (an absolute pointer, needed for accurate clicks). It changes the persistent definition only: the console
# exists after the next full power off and start (a reboot keeps the old devices).
# Prints `DONE <text>` or `ERROR: <text>` (exit 1). The libvirt fragment (libvirt.sh) is included above by the package.
id=${BOSUN_PARAM_id:-}
access=${BOSUN_PARAM_access:-}
[ "$access" = sudo ] || access=''
is_uuid() { printf '%s' "$1" | grep -Eq '^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$'; }
is_uuid "$id" || { echo 'ERROR: invalid VM id'; exit 2; }
have virsh || { echo 'ERROR: libvirt (virsh) is not installed'; exit 1; }
VM_TIMEOUT=60
if [ "$access" = sudo ]; then virsh_cmd="sudo -n virsh -c qemu:///system"; else virsh_cmd="virsh -c qemu:///system"; fi

xml=$(run $virsh_cmd dumpxml --inactive "$id")
[ -n "$xml" ] || { echo 'ERROR: could not read the VM definition'; exit 1; }
if printf '%s' "$xml" | sed 's/></>\n</g' | grep '<graphics' | grep -q "type='vnc'"; then
  echo 'DONE A VNC console is already configured for this VM.'
  exit 0
fi

tmp=$(mktemp 2>/dev/null) || { echo 'ERROR: could not create a temporary file'; exit 1; }
printf '%s\n' "$xml" | vm_enable_console_xml > "$tmp" || { rm -f "$tmp"; echo 'ERROR: could not update the VM definition'; exit 1; }

out=$(run_t $virsh_cmd define "$tmp" 2>&1)
rc=$?
rm -f "$tmp"
if [ "$rc" -ne 0 ]; then
  echo "ERROR: could not define the VM: $(printf '%s' "$out" | tr -d '\000-\037' | sed -n '$p' | cut -c1-300)"
  exit 1
fi
echo 'DONE Graphical console enabled. It takes effect after the VM is fully powered off and started again (not a reboot).'
exit 0
