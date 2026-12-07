# Virtual Machines (Unraid): the domain XML create-iso.sh defines on an Unraid host, where virt-install is not installed.
# Included after libvirt_manage.sh by create_iso only. It follows what Unraid's own VM Manager writes (q35, OVMF with its
# NVRAM under /etc/libvirt/qemu/nvram, a TPM through swtpm for Windows 11) and adds Unraid's <vmtemplate> metadata, so the VM
# tab lists the VM with its own icon and template name and opens it in its own editor instead of showing "Custom".
# lv_unraid_xml NAME UUID VCPUS MEMORY_MIB OSTYPE DISK ISO NETWORK  (NETWORK: none, network=X, bridge=X or direct=X)
lv_xml_attr() { printf '%s' "$1" | sed -e "s/&/\&amp;/g" -e "s/'/\&apos;/g" -e 's/</\&lt;/g' -e 's/>/\&gt;/g'; }

lv_unraid_xml() {
  _name=$1; _uuid=$2; _cpus=$3; _mem=$4; _os=$5; _disk=$6; _iso=$7; _net=$8
  _kib=$((_mem * 1024))
  _code=/usr/share/qemu/ovmf-x64/OVMF_CODE-pure-efi.fd
  _vars=/usr/share/qemu/ovmf-x64/OVMF_VARS-pure-efi.fd
  _nvram=/etc/libvirt/qemu/nvram/${_uuid}_VARS-pure-efi.fd
  _tpm=''; _tmeta=''; _video=virtio; _clock=utc; _hyperv=''
  case "$_os" in
    win11)
      _code=/usr/share/qemu/ovmf-x64/OVMF_CODE-pure-efi-tpm.fd
      _vars=/usr/share/qemu/ovmf-x64/OVMF_VARS-pure-efi-tpm.fd
      _nvram=/etc/libvirt/qemu/nvram/${_uuid}_VARS-pure-efi-tpm.fd
      _tpm="<tpm model='tpm-tis'><backend type='emulator' version='2.0' persistent_state='yes'/></tpm>"
      _tmeta="name='Windows 11' icon='windows11.png' os='windowstpm'"; _video=vga; _clock=localtime ;;
    windows) _tmeta="name='Windows 10' icon='windows.png' os='windows10'"; _video=vga; _clock=localtime ;;
    linux) _tmeta="name='Linux' icon='linux.png' os='linux'" ;;
  esac
  case "$_os" in win11|windows) _hyperv="<hyperv mode='custom'><relaxed state='on'/><vapic state='on'/><spinlocks state='on' retries='8191'/></hyperv>" ;; esac
  _meta=''
  [ -n "$_tmeta" ] && _meta="<metadata><vmtemplate xmlns='http://unraid' $_tmeta/></metadata>"
  _nic=''
  case "$_net" in
    network=*) _nic="<interface type='network'><source network='$(lv_xml_attr "${_net#network=}")'/><model type='virtio-net'/></interface>" ;;
    bridge=*) _nic="<interface type='bridge'><source bridge='$(lv_xml_attr "${_net#bridge=}")'/><model type='virtio-net'/></interface>" ;;
    direct=*) _nic="<interface type='direct'><source dev='$(lv_xml_attr "${_net#direct=}")' mode='bridge'/><model type='virtio-net'/></interface>" ;;
  esac
  cat <<EOF
<domain type='kvm'>
  <name>$(lv_xml_attr "$_name")</name>
  <uuid>$_uuid</uuid>
  $_meta
  <memory unit='KiB'>$_kib</memory>
  <currentMemory unit='KiB'>$_kib</currentMemory>
  <vcpu placement='static'>$_cpus</vcpu>
  <os>
    <type arch='x86_64' machine='q35'>hvm</type>
    <loader readonly='yes' type='pflash'>$_code</loader>
    <nvram template='$_vars'>$_nvram</nvram>
  </os>
  <features><acpi/><apic/>$_hyperv</features>
  <cpu mode='host-passthrough' check='none'/>
  <clock offset='$_clock'/>
  <on_poweroff>destroy</on_poweroff>
  <on_reboot>restart</on_reboot>
  <on_crash>restart</on_crash>
  <devices>
    <disk type='file' device='disk'>
      <driver name='qemu' type='qcow2' cache='writeback'/>
      <source file='$(lv_xml_attr "$_disk")'/>
      <target dev='vda' bus='virtio'/>
      <boot order='2'/>
    </disk>
    <disk type='file' device='cdrom'>
      <driver name='qemu' type='raw'/>
      <source file='$(lv_xml_attr "$_iso")'/>
      <target dev='sda' bus='sata'/>
      <readonly/>
      <boot order='1'/>
    </disk>
    $_nic
    <graphics type='vnc' port='-1' autoport='yes' listen='127.0.0.1'><listen type='address' address='127.0.0.1'/></graphics>
    <video><model type='$_video'/></video>
    <input type='tablet' bus='usb'/>
    <console type='pty'/>
    <channel type='unix'><target type='virtio' name='org.qemu.guest_agent.0'/></channel>
    $_tpm
    <memballoon model='virtio'/>
  </devices>
</domain>
EOF
}
