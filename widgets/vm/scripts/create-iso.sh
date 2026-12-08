#!/bin/sh
# Virtual Machines (Linux): create a libvirt domain from an ISO. The disk is a thin qcow2 file in the default pool, under
# a folder named after the VM. The domain is defined from `virt-install --print-xml 1` and started only when asked, so a
# create that should not start leaves a clean shut-off row. VNC on 127.0.0.1, a USB tablet and a video device are always
# added, so the existing Console works as soon as the row appears. Windows 11 also gets a TPM (swtpm) and secure boot.
# The fragments (common.sh, libvirt_manage.sh) are included above this comment by the package.
fail() { printf 'ERROR: %s\n' "$*"; exit 1; }
name=${BOSUN_PARAM_name:-}
vcpus=${BOSUN_PARAM_vcpus:-}
memory=${BOSUN_PARAM_memory:-}
disk_gb=${BOSUN_PARAM_disk:-}
iso=${BOSUN_PARAM_iso:-}
ostype=${BOSUN_PARAM_ostype:-}
network=${BOSUN_PARAM_network:-}
start=${BOSUN_PARAM_start:-true}
access=${BOSUN_PARAM_access:-}
[ "$access" = sudo ] || access=''

[ -n "$name" ] || fail 'a VM name is required'
case "$name" in [A-Za-z0-9]|[A-Za-z0-9][A-Za-z0-9._-]*) ;; *) fail 'invalid VM name' ;; esac
case "$vcpus" in ''|*[!0-9]*) fail 'vCPUs must be a whole number' ;; esac
case "$memory" in ''|*[!0-9]*) fail 'memory must be a whole number of MiB' ;; esac
case "$disk_gb" in ''|*[!0-9]*) fail 'disk size must be a whole number of GB' ;; esac
case "$ostype" in win11|windows|linux|other) ;; *) fail 'unknown OS type' ;; esac
case "$network" in none|network=?*|bridge=?*|direct=?*) ;; *) fail 'invalid network choice' ;; esac
[ -f "$iso" ] || fail "the ISO was not found on this host: $iso"
[ -r "$iso" ] || fail "the ISO is not readable by this account: $iso"
lv_ready || exit 1
have qemu-img || fail 'qemu-img is not installed; run the install action first'
# Unraid has no virt-install (and no pools): its domain XML is made here, and the VM lives in Unraid's VM folder.
unraid=false; lv_unraid && unraid=true
if [ "$unraid" = true ]; then
  _why=$(lv_unraid_storage_problem) && fail "$_why"
else
  have virt-install || fail 'virt-install is not installed; run the install action first'
fi
run $virsh_cmd dominfo "$name" >/dev/null 2>&1 && fail "a VM named $name already exists"

case "$ostype" in
  win11)
    osinfo='name=win11,detect=on,require=off'
    boot='uefi,cdrom,hd,firmware.feature0.name=secure-boot,firmware.feature0.enabled=yes'
    video=vga
    lv_swtpm || fail 'Windows 11 needs swtpm for its virtual TPM. Install it with the "Install swtpm" button in this widget (or sudo apt-get install swtpm), then create the VM again.'
    ;;
  windows) osinfo='name=win10,detect=on,require=off'; boot='uefi,cdrom,hd'; video=vga ;;
  linux) osinfo='detect=on,require=off'; boot='uefi,cdrom,hd'; video=virtio ;;
  *) osinfo='detect=on,require=off'; boot='uefi,cdrom,hd'; video=virtio ;;
esac

vmdir=$(lv_vm_dir "$name")
disk="$vmdir/$name.qcow2"
[ "$unraid" = true ] && disk="$vmdir/vdisk1.qcow2"
cleanup_failed() {
  $S rm -f "$disk" 2>/dev/null || true
  $S rmdir "$vmdir" 2>/dev/null || true
  lv_remove_pool_path "$vmdir"
}
[ -e "$disk" ] && fail "a disk already exists at $disk"
$S mkdir -p "$vmdir" || fail "cannot create the VM folder $vmdir"
$S qemu-img create -f qcow2 "$disk" "${disk_gb}G" >/dev/null 2>&1 || { cleanup_failed; fail 'cannot create the disk'; }

if [ "$unraid" = true ]; then
  uuid=$(cat "${VM_ROOT}/proc/sys/kernel/random/uuid" 2>/dev/null | tr -d '\r\n')
  case "$uuid" in ????????-????-????-????-????????????) ;; *) cleanup_failed; fail 'cannot make an id for the VM' ;; esac
  # libvirt writes the NVRAM next to the template copy only when its folder exists; Unraid's own VM Manager makes it first.
  $S mkdir -p "${VM_ROOT}/etc/libvirt/qemu/nvram" 2>/dev/null || true
  xml=$(lv_unraid_xml "$name" "$uuid" "$vcpus" "$memory" "$ostype" "$disk" "$iso" "$network")
else
  set -- $S virt-install --connect qemu:///system --name "$name" --memory "$memory" --vcpus "$vcpus" \
    --disk "path=$disk,format=qcow2,bus=virtio" --cdrom "$iso" --osinfo "$osinfo" --boot "$boot" \
    --graphics 'vnc,listen=127.0.0.1' --video "$video" --input 'tablet,bus=usb' \
    --noautoconsole --print-xml 1
  [ "$ostype" = win11 ] && set -- "$@" --tpm 'backend.type=emulator,model=tpm-crb'
  case "$network" in
    none) set -- "$@" --network none ;;
    network=*) set -- "$@" --network "network=${network#network=},model=virtio" ;;
    bridge=*) set -- "$@" --network "bridge=${network#bridge=},model=virtio" ;;
    direct=*) set -- "$@" --network "type=direct,source=${network#direct=},source_mode=bridge,model=virtio" ;;
    *) fail 'a Hyper-V switch is not a libvirt network; pick a libvirt network, a host bridge, a direct NIC or none' ;;
  esac
  err=$(mktemp 2>/dev/null) || { cleanup_failed; fail 'cannot create a temporary file'; }
  xml=$( "$@" 2>"$err" )
  if [ -z "$xml" ]; then
    _why=$(lv_error_reason "$err")
    rm -f "$err"; cleanup_failed
    fail "virt-install could not define the VM: ${_why:-no reason given}"
  fi
  rm -f "$err"
fi
xmlf=$(mktemp 2>/dev/null) || { cleanup_failed; fail 'cannot create a temporary file'; }
printf '%s\n' "$xml" > "$xmlf"
err=$(mktemp 2>/dev/null) || { rm -f "$xmlf"; cleanup_failed; fail 'cannot create a temporary file'; }
if ! $S $virsh_cmd define "$xmlf" >/dev/null 2>"$err"; then
  _why=$(lv_error_reason "$err")
  rm -f "$xmlf" "$err"; cleanup_failed
  fail "libvirt refused the domain definition: ${_why:-no reason given}"
fi
rm -f "$xmlf" "$err"
if [ "$start" = true ]; then
  err=$(mktemp 2>/dev/null) || fail 'the VM was defined but did not start; start it from its row'
  if ! $S $virsh_cmd start "$name" >/dev/null 2>"$err"; then
    _why=$(lv_error_reason "$err")
    rm -f "$err"
    fail "the VM was defined but it could not start: ${_why:-no reason given}; start it from its row"
  fi
  rm -f "$err"
  printf 'DONE %s was created and is starting. Its Console is ready.\n' "$name"
else
  printf 'DONE %s was created and is shut off. Start it from its row; its Console is ready.\n' "$name"
fi
