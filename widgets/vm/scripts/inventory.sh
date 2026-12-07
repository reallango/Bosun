#!/bin/sh
# Virtual Machines (Linux): what the create forms read from a libvirt host: the .iso files in the default folders, the
# libvirt networks and host bridges, the storage pools and their paths, and whether swtpm (Windows 11's TPM) is present.
# Read-only and short: every probe has a timeout, `sudo -n` is the only way to raise rights, and a missing libvirt is
# reported instead of failing the screen.
# One JSON object:
#   {"backend":"libvirt","usable":bool,"note":"...","isos":[...],"networks":[...],"pools":[...],
#    "vm_path":"...","cloud_folder":"...","swtpm":bool,"cloud_supported":true,"cloud_images":[...]}
# The fragments (common.sh, libvirt_manage.sh) are included above this comment by the package.
access=${BOSUN_PARAM_access:-}
[ "$access" = sudo ] || access=''
usable=false
note=''
lv_set_access
unraid=false; lv_unraid && unraid=true
if have virsh; then
  if run $virsh_cmd list --all >/dev/null 2>&1; then
    usable=true
  elif [ "$unraid" = true ] && lv_unraid_service_off; then
    note="Unraid's VM service is off; enable it in Settings > VM Manager"
  else
    note='libvirt is installed but this account cannot reach it (add the account to the libvirt group, or provision passwordless sudo)'
  fi
else
  note='libvirt (virsh) is not installed'
fi
isos=$(lv_json_isos 2>/dev/null)
[ -n "$isos" ] || isos=''
networks=''
network_rows=''
pools=''
if [ "$usable" = true ]; then
  networks=$(lv_json_networks 2>/dev/null)
  network_rows=$(lv_json_network_rows 2>/dev/null)
  pools=$(lv_json_pools 2>/dev/null)
fi
[ -n "$networks" ] || networks='{"value":"none","label":"None (no network)"}'
swtpm=false; lv_swtpm && swtpm=true
cloud_dir=$(lv_cloud_dir)
# A cloud image needs virt-install and a seed ISO tool, which Unraid does not have.
cloud_ok=$(bool "$usable"); [ "$unraid" = true ] && cloud_ok=false
storage_note=''
[ "$unraid" = true ] && storage_note=$(lv_unraid_storage_problem)
printf '{"backend":"libvirt","usable":%s,"note":"%s","isos":[%s],"networks":[%s],"network_rows":[%s],"pools":[%s],"vm_path":"%s","cloud_folder":"%s","swtpm":%s,"cloud_supported":%s,"cloud_images":%s,"unraid":%s,"storage_note":"%s"}\n' \
  "$(bool "$usable")" "$(esc "$note")" "$isos" "$networks" "$network_rows" "$pools" \
  "$(esc "$(lv_default_pool_path)")" "$(esc "$cloud_dir")" "$(bool "$swtpm")" "$cloud_ok" "$(lv_json_cloud_images)" "$unraid" "$(esc "$storage_note")"
exit 0
