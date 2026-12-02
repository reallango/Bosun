#!/bin/sh
# Virtual Machines (Linux): installs libvirt / KVM on Debian and Ubuntu. It simulates the apt run first and warns (in the
# steps) when it would upgrade or remove a core package (systemd, udev, libc6, the kernel, Docker, containerd, a
# firewall), naming the packages and versions and what that can mean. It never refuses and never pins; the owner
# confirmed the warning. The warning is stronger on Bosun's own host. Never runs apt upgrade. Adds the SSH account to
# the libvirt and kvm groups, starts libvirtd (or the modular virtqemud socket), and leaves libvirt's default NAT
# network inactive and not started at boot.
# Steps print [step] and PROGRESS lines. The last lines are the scan JSON (the install action stores it, so the widget
# shows a fresh scan) and DONE <text> on success or ERROR: <text> on failure.
# The fragments (common.sh, libvirt.sh, apt_install.sh, scan.sh) are included above this comment by the package.
fail() { printf 'ERROR: %s\n' "$*"; exit 1; }
lastline() { tr -d '\r' < "$1" 2>/dev/null | sed -n '$p' | cut -c1-300; }
packages=$VM_INSTALL_PACKAGES
virsh_cmd='virsh -c qemu:///system'

S=''
if [ "$(id -u 2>/dev/null)" = 0 ]; then S=''
else
  have sudo && sudo -n true 2>/dev/null || fail 'installing libvirt needs passwordless sudo for this account (provision the server again with an administrator)'
  S='sudo -n'
fi
[ -r "${VM_ROOT}/etc/os-release" ] || fail 'cannot tell which Linux this is (no /etc/os-release)'
# shellcheck disable=SC1091
. "${VM_ROOT}/etc/os-release"
case " ${ID:-} " in
  ' ubuntu '|' debian '|' raspbian ') ;;
  *) case " ${ID_LIKE:-} " in
       *' ubuntu '*|*' debian '*) ;;
       *) fail "installing libvirt is supported on Debian and Ubuntu (and their derivatives) so far; this is ${PRETTY_NAME:-${ID:-this Linux}}" ;;
     esac ;;
esac
have apt-get && have dpkg || fail 'apt-get and dpkg are needed'

already() {
  install_result_json="{\"ok\":true,\"target\":\"libvirt\",\"message\":\"libvirt is already installed and usable; nothing was changed.\",\"restart_required\":false}"
  scan_host
  printf 'DONE libvirt is already installed and usable; nothing was changed.\n'
  exit 0
}
if run $virsh_cmd list --all >/dev/null 2>&1; then already; fi
if [ -n "$S" ] && run $S $virsh_cmd list --all >/dev/null 2>&1; then already; fi

echo 'PROGRESS 1/8'
echo '[step] Checking that this host can run virtual machines'
host_has_kvm || fail 'virtualization is off in the BIOS, or this host is a VM without nested virtualization (/dev/kvm is missing); nothing was installed'
host_has_cpu_virt || fail 'virtualization is off in the BIOS, or this host is a VM without nested virtualization (no vmx/svm CPU flag); nothing was installed'

errf=$(mktemp) || fail 'cannot create a temporary file'
sim=$(mktemp) || fail 'cannot create a temporary file'
trap 'rm -f "$errf" "$sim"' EXIT

echo 'PROGRESS 2/8'
echo '[step] Simulating the apt install (nothing is changed yet)'
warning=''
if $S env LC_ALL=C DEBIAN_FRONTEND=noninteractive apt-get -s install --no-install-recommends $packages > "$sim" 2>&1; then
  warning=$(apt_warning_text < "$sim")
else
  warning="Bosun could not simulate the apt install: $(lastline "$sim"). The install will continue; apt will show what it changes."
fi
bosun_note=''
if apt_bosun_host; then
  bosun_note=' This host runs Bosun itself: installing can restart Bosun and this page can drop out until it is back.'
fi
[ -n "$warning" ] && warning="$warning$bosun_note"
if [ -n "$warning" ]; then
  echo "[step] $warning"
else
  echo '[step] The simulation shows no core package changes'
fi

echo 'PROGRESS 3/8'
echo '[step] Updating the package lists'
apt_run update 2>"$errf" || fail "apt-get update failed: $(lastline "$errf")"

echo 'PROGRESS 4/8'
echo '[step] Checking what apt will change after updating the lists (nothing is changed yet)'
if $S env LC_ALL=C DEBIAN_FRONTEND=noninteractive apt-get -s install --no-install-recommends $packages > "$sim" 2>&1; then
  later_warning=$(apt_warning_text < "$sim")
  [ -n "$later_warning" ] && later_warning="$later_warning$bosun_note"
  if [ -n "$later_warning" ]; then
    [ "$later_warning" = "$warning" ] || echo "[step] $later_warning"
    warning=$later_warning
  elif [ -n "$warning" ]; then
    echo '[step] After updating the package lists, the simulation shows no core package changes'
    warning=''
  fi
else
  echo '[step] Could not simulate again after updating the lists; keeping the earlier warning'
fi
warning_note=''
[ -n "$warning" ] && warning_note=" The apt simulation warned that core packages would change; the package names are in the install job's steps."

echo 'PROGRESS 5/8'
echo "[step] Installing $packages"
apt_run install --no-install-recommends $packages 2>"$errf" || fail "installing libvirt failed: $(lastline "$errf")"

echo 'PROGRESS 6/8'
me=$(id -un 2>/dev/null || true)
if [ -n "$me" ] && [ "$me" != root ] && have usermod; then
  groups=''
  if getent group libvirt >/dev/null 2>&1; then groups=libvirt; fi
  if getent group kvm >/dev/null 2>&1; then groups="${groups}${groups:+,}kvm"; fi
  if [ -n "$groups" ]; then
    echo "[step] Adding $me to the $groups group"
    $S usermod -aG "$groups" "$me" 2>"$errf" || fail "adding $me to $groups failed: $(lastline "$errf")"
  fi
fi
echo '[step] Starting libvirt'
if [ -d "${VM_ROOT}/run/systemd/system" ] && have systemctl; then
  if $S systemctl cat libvirtd.service >/dev/null 2>&1; then
    $S systemctl enable --now libvirtd >/dev/null 2>"$errf" || fail "starting libvirtd failed: $(lastline "$errf")"
  elif $S systemctl cat virtqemud.socket >/dev/null 2>&1; then
    $S systemctl enable --now virtqemud.socket >/dev/null 2>"$errf" || fail "starting virtqemud failed: $(lastline "$errf")"
  else
    $S systemctl enable --now libvirtd >/dev/null 2>"$errf" || fail "starting libvirtd failed: $(lastline "$errf")"
  fi
else
  $S service libvirtd start >/dev/null 2>"$errf" || fail "starting libvirtd failed: $(lastline "$errf")"
fi

echo 'PROGRESS 7/8'
if [ -n "$S" ]; then V="$S $virsh_cmd"; else V=$virsh_cmd; fi
nat_note=''
echo '[step] Leaving the libvirt default NAT network off'
if run $V net-info default >/dev/null 2>&1; then
  case "$(run $V net-info default 2>/dev/null)" in
    *'Active:'*yes*) $V net-destroy default >/dev/null 2>&1 || true ;;
  esac
  $V net-autostart --disable default >/dev/null 2>&1 || true
  echo '[step] The default NAT network is inactive and not started at boot; enable it later with virsh net-start default and virsh net-autostart default'
  nat_note=' The libvirt default NAT network was left off; enable it later with virsh net-start default and virsh net-autostart default.'
else
  echo '[step] libvirt has no default network to turn off'
fi

echo 'PROGRESS 8/8'
direct=false; via_sudo=false
if run virsh -c qemu:///system list --all >/dev/null 2>&1; then direct=true; fi
if [ "$direct" = false ] && [ -n "$S" ] && run $S virsh -c qemu:///system list --all >/dev/null 2>&1; then via_sudo=true; fi
if [ "$direct" = true ]; then
  message='libvirt is installed and this account can use it directly.'
elif [ "$via_sudo" = true ]; then
  message='libvirt is installed. This SSH session is not in the libvirt group yet, so the next scan uses sudo -n; group membership applies to new sessions.'
else
  message='libvirt is installed, but this account cannot reach it yet. Reconnect (a new SSH session) and press Rescan.'
fi
message="$message$nat_note$warning_note"
install_result_json=$(printf '{"ok":true,"target":"libvirt","message":"%s","restart_required":false}' "$(esc400 "$message")")
scan_host
printf 'DONE %s\n' "$message"
exit 0
