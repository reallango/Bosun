#!/bin/sh
# Virtual Machines (Linux): create a headless libvirt VM from a cached cloud image. The base image is never changed: a
# qcow2 overlay is created on top of it, and cloud-init receives the user, the SSH public key and/or the password hash
# core computed. The guest starts with the domain, installs qemu-guest-agent (for its IP) and needs no graphical console.
# The fragments (common.sh, libvirt_manage.sh) are included above this comment by the package.
fail() { printf 'ERROR: %s\n' "$*"; exit 1; }
name=${BOSUN_PARAM_name:-}
vcpus=${BOSUN_PARAM_vcpus:-}
memory=${BOSUN_PARAM_memory:-}
disk_gb=${BOSUN_PARAM_disk:-}
image=${BOSUN_PARAM_image:-}
username=${BOSUN_PARAM_username:-}
ssh_key=${BOSUN_PARAM_ssh_key:-}
password_hash=${BOSUN_PARAM_password_hash:-}
network=${BOSUN_PARAM_network:-}
access=${BOSUN_PARAM_access:-}
[ "$access" = sudo ] || access=''

case "$name" in [A-Za-z0-9]|[A-Za-z0-9][A-Za-z0-9._-]*) ;; *) fail 'invalid VM name' ;; esac
case "$vcpus" in ''|*[!0-9]*) fail 'vCPUs must be a whole number' ;; esac
case "$memory" in ''|*[!0-9]*) fail 'memory must be a whole number of MiB' ;; esac
case "$disk_gb" in ''|*[!0-9]*) fail 'disk size must be a whole number of GB' ;; esac
case "$username" in [a-z_]|[a-z_][a-z0-9_-]*) ;; *) fail 'invalid user name for cloud-init' ;; esac
case "$image" in ubuntu-24.04) osinfo='name=ubuntu24.04,detect=on,require=off' ;; debian-12) osinfo='name=debian12,detect=on,require=off' ;; *) fail 'unknown cloud image' ;; esac
case "$network" in none|network=?*|bridge=?*|direct=?*) ;; *) fail 'invalid network choice' ;; esac
case "$ssh_key" in ''|ssh-*|ecdsa-*) ;; *) fail 'the SSH key must be a public key (ssh-... or ecdsa-...)' ;; esac
case "$ssh_key" in *[\"\']*) fail 'the SSH key contains a quote' ;; esac
if [ -n "$password_hash" ]; then
  case "$password_hash" in '$6$'*) ;; *) fail 'the password was not hashed by core' ;; esac
fi
[ -n "$ssh_key" ] || [ -n "$password_hash" ] || fail 'give an SSH public key or a password'

base="$(lv_cloud_dir)/$image.qcow2"
[ -f "$base" ] || fail "the $image cloud image is not cached yet; use Images -> Fetch cloud image first"
lv_ready || exit 1
have qemu-img || fail 'qemu-img is not installed; run the install action first'
have virt-install || fail 'virt-install is not installed; run the install action first'
run $virsh_cmd dominfo "$name" >/dev/null 2>&1 && fail "a VM named $name already exists"

vmdir=$(lv_vm_dir "$name")
disk="$vmdir/$name.qcow2"
userdata="$vmdir/user-data.yaml"
cleanup_failed() {
  $S rm -f "$disk" 2>/dev/null || true
  [ -n "$userdata" ] && $S rm -f "$userdata" 2>/dev/null || true
  $S rmdir "$vmdir" 2>/dev/null || true
  lv_remove_pool_path "$vmdir"
}
[ -e "$disk" ] && fail "a disk already exists at $disk"
$S mkdir -p "$vmdir" || fail "cannot create the VM folder $vmdir"
$S qemu-img create -f qcow2 -F qcow2 -b "$base" "$disk" "${disk_gb}G" >/dev/null 2>&1 || { cleanup_failed; fail 'cannot create the overlay disk'; }

tmp=$(mktemp 2>/dev/null) || { cleanup_failed; fail 'cannot create a temporary file'; }
(umask 077; {
  printf '#cloud-config\n'
  printf 'users:\n'
  printf '  - name: %s\n' "$username"
  printf '    groups: [sudo]\n'
  printf '    sudo: ALL=(ALL) NOPASSWD:ALL\n'
  printf '    shell: /bin/bash\n'
  if [ -n "$password_hash" ]; then
    printf '    lock_passwd: false\n'
    printf '    passwd: "%s"\n' "$password_hash"
  fi
  if [ -n "$ssh_key" ]; then
    printf '    ssh_authorized_keys:\n'
    printf '      - "%s"\n' "$ssh_key"
  fi
  if [ -n "$password_hash" ]; then printf 'ssh_pwauth: true\n'; fi
  printf 'packages:\n  - qemu-guest-agent\n'
  printf 'runcmd:\n  - [ systemctl, enable, --now, qemu-guest-agent ]\n'
} > "$tmp") || { rm -f "$tmp"; cleanup_failed; fail 'cannot write the cloud-init user-data'; }
$S install -m 600 "$tmp" "$userdata" || { rm -f "$tmp"; cleanup_failed; fail 'cannot write the cloud-init user-data'; }
rm -f "$tmp"

set -- $S virt-install --connect qemu:///system --import --name "$name" --memory "$memory" --vcpus "$vcpus" \
  --disk "path=$disk,format=qcow2,bus=virtio" --osinfo "$osinfo" --boot uefi --graphics none \
  --noautoconsole --cloud-init "user-data=$userdata"
case "$network" in
  none) set -- "$@" --network none ;;
  network=*) set -- "$@" --network "network=${network#network=},model=virtio" ;;
  bridge=*) set -- "$@" --network "bridge=${network#bridge=},model=virtio" ;;
  direct=*) set -- "$@" --network "type=direct,source=${network#direct=},source_mode=bridge,model=virtio" ;;
  *) fail 'a Hyper-V switch is not a libvirt network; pick a libvirt network, a host bridge, a direct NIC or none' ;;
esac
err=$(mktemp 2>/dev/null) || { cleanup_failed; fail 'cannot create a temporary file'; }
if ! "$@" >/dev/null 2>"$err"; then
  _why=$(lv_error_reason "$err")
  rm -f "$err"; cleanup_failed
  fail "virt-install could not create the VM: ${_why:-no reason given}"
fi
rm -f "$err"
$S rm -f "$userdata"
printf 'DONE %s was created from the %s cloud image and is starting. Use its IP with SSH when cloud-init has finished.\n' "$name" "$image"
