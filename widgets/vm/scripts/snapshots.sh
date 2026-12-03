#!/bin/sh
# Virtual Machines (Linux): the snapshots of one libvirt VM, or of every VM of the usable backends, as one JSON object:
#   {"checked_at":ISO,"backend":"libvirt","vm":{...}|null,"vms":[{...}],"rows":[{...}],"note":"..."}
# A row: backend, vm_id, vm_name, vm_state, name, id, description, created_at (RFC 3339), parent, is_current,
# has_memory, state (running|paused|off|unknown at snapshot time), kind (internal|external), size_gb, created_by_bosun,
# current_text, memory_text, created_by_text, checkpoint_type, auto_checkpoints.
# Listing needs vm.view only. It is read-only, runs on demand (a screen or the MCP dataset), and never polls.
# The fragments (common.sh, libvirt_manage.sh, snapshot.sh) are included above this comment by the package.
fail() { printf 'ERROR: %s\n' "$*"; exit 1; }
backend=${BOSUN_PARAM_backend:-}
id=${BOSUN_PARAM_id:-}
backends=${BOSUN_PARAM_backends:-}
access=${BOSUN_PARAM_access:-}
[ "$access" = sudo ] || access=''

case "$id" in
  '') ;;
  [0-9a-fA-F]*-[0-9a-fA-F]*-[0-9a-fA-F]*-[0-9a-fA-F]*-[0-9a-fA-F]*) ;;
  *) fail 'invalid VM id' ;;
esac
case "$backend" in ''|libvirt|hyperv) ;; *) fail 'unknown backend' ;; esac

rows=''
vms=''
vm_meta=''
note=''
if [ -z "$backend" ]; then
  case ",$backends," in
    *,libvirt,*) backend=libvirt ;;
    *,hyperv,*) backend=hyperv ;;
    *)
      if have virsh; then backend=libvirt; fi
      ;;
  esac
fi

case "$backend" in
  libvirt)
    _ready_file=$(mktemp 2>/dev/null) || _ready_file=/tmp/bosun-snapshots.$$
    if ! lv_ready >"$_ready_file" 2>&1; then
      note=$(cat "$_ready_file")
      note=${note#ERROR: }
      rm -f "$_ready_file"
    elif [ -n "$id" ]; then
      rm -f "$_ready_file"
      _name=$(lv_name "$id")
      _state=$(lv_state "$id")
      if [ -z "$_name" ]; then
        note='The VM was not found; refresh the list.'
      else
        snap_list_vm libvirt "$id" "$_name" "$(norm_state "$_state")"
        vms=$vm_meta
      fi
    else
      rm -f "$_ready_file"
      _list=$(run $virsh_cmd list --all --uuid --name)
      while read -r _uuid _name; do
        [ -n "$_uuid" ] || continue
        [ -n "$_name" ] || _name=$_uuid
        _state=$(lv_state "$_uuid")
        [ -n "$_state" ] || continue
        snap_list_vm libvirt "$_uuid" "$_name" "$(norm_state "$_state")"
      done <<EOF
$_list
EOF
      vm_meta=''
    fi
    ;;
  hyperv)
    note='Hyper-V snapshots are listed by the Windows agent.'
    ;;
  *)
    note='No usable VM backend was found; Scan first.'
    ;;
esac

printf '{"checked_at":"%s","backend":"%s","vm":%s,"vms":[%s],"rows":[%s],"note":"%s"}\n' \
  "$(esc "$(now_iso)")" "$(esc "$backend")" "${vm_meta:-null}" "$vms" "$rows" "$(esc "$note")"
exit 0
