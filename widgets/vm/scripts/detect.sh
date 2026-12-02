#!/bin/sh
# Virtual Machines (Linux): which VM software this host has, whether Bosun can use it as this account, and the host
# capabilities later stages need (KVM, CPU virtualisation, whether this is itself a VM, the package manager). Read-only:
# every probe has a short timeout and `sudo -n` is the only way to raise rights (never a password prompt). One JSON object:
#   {"scanned_at":ISO,"backends":[{...}],"usable":[ids],"usable_count":n,"usable_csv":"...","creatable":bool,"access":"...","host":{...},
#    "install":{...},"restart_required":false,"install_result":null}
# `access` records how the VM tools are reached: `sudo` means every later script must run them as `sudo -n`.
# The backend, apt warning and scan fragments (libvirt.sh, apt_install.sh, scan.sh) are included above this comment by
# the package.
scan_host
exit 0
