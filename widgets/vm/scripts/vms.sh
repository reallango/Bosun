#!/bin/sh
# Virtual Machines (Linux): the libvirt VMs the scan found, with their state and resources. It takes the usable backend
# ids (`backends=libvirt`) and the elevation the scan recorded (`access=sudo`) as parameters and only asks those
# backends again; nothing runs on a host where the scan found nothing. Read-only, short timeouts, `sudo -n` only.
# One JSON object:
#   {"checked_at":ISO,"vms":[{...}],"running_vms":[{...}],"running":n,"total":n,"summary_text":"...",
#    "backends":[{"id","name","ok","vm_count","note"}],"missing":[ids],"missing_text":"a, b"}
# A row: backend, backend_name, id, name, state (running|paused|shut off|saved|other), vcpus, memory_mb, memory_text,
# disk_gb, disk_text, uptime (seconds or null), uptime_text, detail_text, autostart (always|if-running|never|null), os,
# kind, access.
# The libvirt fragment (libvirt.sh) is included above this comment by the package.
ids=${BOSUN_PARAM_backends:-}
access=${BOSUN_PARAM_access:-}
if [ -z "$ids" ] && [ -n "$BOSUN_PARAMS" ]; then
  ids=$(printf '%s' "$BOSUN_PARAMS" | sed -n 's/.*"backends"[[:space:]]*:[[:space:]]*"\([^"]*\)".*/\1/p')
  [ -n "$access" ] || access=$(printf '%s' "$BOSUN_PARAMS" | sed -n 's/.*"access"[[:space:]]*:[[:space:]]*"\([^"]*\)".*/\1/p')
fi
[ "$access" = sudo ] || access=''
# A scan from an older package version did not record the elevation: use the same rule as the scan (direct first, then
# passwordless sudo) instead of failing.
case ",$ids," in
  *,libvirt,*)
    if [ -z "$access" ] && have virsh \
       && ! virsh -c qemu:///system list --all >/dev/null 2>&1 \
       && sudo -n virsh -c qemu:///system list --all >/dev/null 2>&1; then
      access=sudo
    fi ;;
esac
if [ "$access" = sudo ]; then virsh_cmd="sudo -n virsh -c qemu:///system"; else virsh_cmd="virsh -c qemu:///system"; fi

rows=''
running_vms=''
total=0
running=0
backends=''
missing=''
missing_text=''
summary=''

old_ifs=$IFS
for id in $(printf '%s' "$ids" | tr ',' ' '); do
  id=$(printf '%s' "$id" | tr -cd 'a-z0-9_')
  [ -n "$id" ] || continue
  [ "$id" = none ] && continue
  case "$id" in
    libvirt) libvirt_rows ;;
    *) add_status "$id" false 0 "$(backend_name "$id") is not managed by this widget yet" no ;;
  esac
done
IFS=$old_ifs

printf '{"checked_at":"%s","vms":[%s],"running_vms":[%s],"running":%s,"total":%s,"summary_text":"%s","backends":[%s],"missing":[%s],"missing_text":"%s"}\n' \
  "$(esc "$(now_iso)")" "$rows" "$running_vms" "$running" "$total" "$(esc "$summary")" "$backends" "$missing" "$(esc "$missing_text")"
exit 0
