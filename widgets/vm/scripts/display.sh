#!/bin/sh
# Virtual Machines (Linux): the graphical console of one VM. Parameters: id=<the domain's UUID>, access=<""|sudo>.
# Prints the endpoint as key=value lines for Bosun's generic display support:
#   protocol=vnc
#   host=127.0.0.1
#   port=<the host-local VNC port>
#   password=<the VNC password, when the domain sets one>
#   name=<the domain name>
#   warning=<a note when the console is exposed on the network>
# and `ERROR: <text>` (exit 1) when the VM has no VNC console or is not running.
# The libvirt fragment (libvirt.sh) is included above this comment by the package.
id=${BOSUN_PARAM_id:-}
access=${BOSUN_PARAM_access:-}
[ "$access" = sudo ] || access=''
is_uuid() { printf '%s' "$1" | grep -Eq '^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$'; }
is_uuid "$id" || { echo 'ERROR: invalid VM id'; exit 2; }
have virsh || { echo 'ERROR: libvirt (virsh) is not installed'; exit 1; }
if [ "$access" = sudo ]; then virsh_cmd="sudo -n virsh -c qemu:///system"; else virsh_cmd="virsh -c qemu:///system"; fi

name=$(run $virsh_cmd domname "$id")
[ -n "$name" ] || name=$id

display=$(run $virsh_cmd domdisplay --type vnc "$id")
case "$display" in
  vnc://*:*) ;;
  *) echo 'ERROR: This VM has no graphical console. Use Enable console first; it takes effect after a full power off and start.'; exit 1 ;;
esac
# `domdisplay` reports the VNC display number, not the TCP port: vnc://127.0.0.1:0 is port 5900.
display_num=${display##*:}
case "$display_num" in ''|*[!0-9]*) echo 'ERROR: The VM reports no VNC display; is it running?'; exit 1 ;; esac

# The password, listen address and real TCP port are attributes of the live domain XML. Plain `dumpxml` hides the
# password; --security-info asks for it. If that is not permitted, fall back to plain XML (and no password).
xml=$(run $virsh_cmd dumpxml --security-info "$id")
[ -n "$xml" ] || xml=$(run $virsh_cmd dumpxml "$id")
gline=$(printf '%s' "$xml" | sed 's/></>\n</g' | grep '<graphics' | grep "type='vnc'" | head -n 1)
# A leading space keeps `port` from matching inside `autoport` (and `passwd` from a hypothetical autopasswd).
password=$(printf '%s' "$gline" | sed -n "s/.*[[:space:]]passwd='\([^']*\)'.*/\1/p" | head -n 1)
listen=$(printf '%s' "$gline" | sed -n "s/.*[[:space:]]listen='\([^']*\)'.*/\1/p" | head -n 1)
port=$(printf '%s' "$gline" | sed -n "s/.*[[:space:]]port='\([^']*\)'.*/\1/p" | head -n 1)
case "$port" in
  ''|-1|*[!0-9]*) port=$((5900 + display_num)) ;;
esac
case "$port" in
  0) echo 'ERROR: The VM reports no VNC port; is it running?'; exit 1 ;;
esac
warning=''
case "$listen" in
  ''|127.0.0.1|localhost|::1) ;;
  *) warning="The console listens on $listen; it is reachable from the network." ;;
esac

printf 'protocol=vnc\n'
printf 'host=127.0.0.1\n'
printf 'port=%s\n' "$port"
[ -n "$password" ] && printf 'password=%s\n' "$password"
printf 'name=%s\n' "$name"
[ -n "$warning" ] && printf 'warning=%s\n' "$warning"
exit 0
