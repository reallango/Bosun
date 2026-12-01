#!/bin/sh
# Virtual Machines (Linux): the VMs of the usable backends the scan found, with their state and resources. It takes the
# usable ids (`backends=libvirt`) and the elevation the scan recorded (`access=sudo`) as parameters and only asks those
# backends again; nothing runs on a host where the scan found nothing. Read-only, short timeouts, `sudo -n` only.
# One JSON object:
#   {"checked_at":ISO,"vms":[{...}],"running_vms":[{...}],"running":n,"total":n,"summary_text":"...",
#    "backends":[{"id","name","ok","vm_count","note"}],"missing":[ids],"missing_text":"a, b"}
# A row: backend, backend_name, id, name, state (running|shut off|paused|saved|other), vcpus, memory_mb, disk_gb,
# uptime (seconds or null), autostart, os, access.
esc() { printf '%s' "$1" | tr -d '\000-\037' | sed 's/\\/\\\\/g; s/"/\\"/g' | cut -c1-200; }
have() { command -v "$1" >/dev/null 2>&1; }
run() { if have timeout; then timeout 10 "$@" 2>/dev/null; else "$@" 2>/dev/null; fi; }
num() { case "$1" in ''|*[!0-9]*) printf 0 ;; *) printf '%s' "$1" ;; esac; }
bool() { [ "$1" = true ] && printf true || printf false; }
now=$(date -u +%Y-%m-%dT%H:%M:%SZ 2>/dev/null || date +%Y-%m-%dT%H:%M:%SZ)

ids=${BOSUN_PARAM_backends:-}
access=${BOSUN_PARAM_access:-}
if [ -z "$ids" ] && [ -n "$BOSUN_PARAMS" ]; then
  ids=$(printf '%s' "$BOSUN_PARAMS" | sed -n 's/.*"backends"[[:space:]]*:[[:space:]]*"\([^"]*\)".*/\1/p')
  [ -n "$access" ] || access=$(printf '%s' "$BOSUN_PARAMS" | sed -n 's/.*"access"[[:space:]]*:[[:space:]]*"\([^"]*\)".*/\1/p')
fi
[ "$access" = sudo ] || access=''
# A scan from an older package version did not record the elevation: use the same rule as the scan (direct first,
# then passwordless sudo) instead of failing.
if [ -z "$access" ] && command -v virsh >/dev/null 2>&1 \
   && ! virsh -c qemu:///system list --all >/dev/null 2>&1 \
   && sudo -n virsh -c qemu:///system list --all >/dev/null 2>&1; then
  access=sudo
fi
if [ "$access" = sudo ]; then virsh_cmd="sudo -n virsh -c qemu:///system"; else virsh_cmd="virsh -c qemu:///system"; fi

name_of() {
  case "$1" in
    libvirt) printf 'libvirt / KVM' ;;
    proxmox) printf 'Proxmox VE' ;;
    incus) printf 'Incus' ;;
    lxd) printf 'LXD' ;;
    virtualbox) printf 'VirtualBox' ;;
    vmware) printf 'VMware (vmrun)' ;;
    xen) printf 'Xen' ;;
    truenas) printf 'TrueNAS' ;;
    *) printf '%s' "$1" ;;
  esac
}

# libvirt reports numeric states with `domstats --raw` (1 running, 3 paused, 5 shut off, ...) and names without it.
norm_state() {
  case "$1" in
    running|blocked|shutdown|1|2|4) printf 'running' ;;
    paused|pmsuspended|3|7) printf 'paused' ;;
    "shut off"|shutoff|5) printf 'shut off' ;;
    *) printf 'other' ;;
  esac
}

rows=''
running_rows=''
total=0
running=0
backends=''
missing=''
missing_text=''
libvirt_ok=''
add_status() {
  # id ok vm_count note [count_as_missing]
  backends="${backends}${backends:+,}{\"id\":\"$(esc "$1")\",\"name\":\"$(esc "$(name_of "$1")")\",\"ok\":$(bool "$2"),\"vm_count\":$(num "$3"),\"note\":\"$(esc "$4")\"}"
  if [ "$2" = true ]; then
    [ "$1" = libvirt ] && libvirt_ok=true
  elif [ "${5:-yes}" = yes ]; then
    missing="${missing}${missing:+,}\"$(esc "$1")\""
    missing_text="${missing_text}${missing_text:+, }$(name_of "$1")"
  fi
}

libvirt_vms() {
  if ! have virsh; then add_status libvirt false 0 'libvirt (virsh) is no longer installed; Rescan to look again'; return; fi
  stats=$(mktemp 2>/dev/null) || stats=/tmp/bosun-vmstats.$$
  if ! run $virsh_cmd domstats --raw --state --vcpu --balloon --block > "$stats" 2>/dev/null; then
    rm -f "$stats"
    add_status libvirt false 0 'libvirt no longer answers for this account; Rescan to look again'
    return
  fi
  parsed="$stats.rows"
  # `domstats --raw` names each domain only in its `Domain: 'name'` header (no UUID); one `list --uuid --name` call maps
  # names (unique per host) to UUIDs, which the actions use.
  uuids="$stats.uuids"
  run $virsh_cmd list --all --uuid --name > "$uuids" 2>/dev/null || : > "$uuids"
  awk -v uuidfile="$uuids" '
    BEGIN {
      while ((getline l < uuidfile) > 0) { sub(/^[ \t]+/, "", l); n = index(l, " "); if (n > 0) byname[substr(l, n + 1)] = substr(l, 1, n - 1) }
    }
    function flush() {
      if (name == "" && uuid == "") return
      if (uuid == "" && (name in byname)) uuid = byname[name]
      if (uuid == "") return
      cpu = (vmax != "" ? vmax : vcur)
      mem = (mmax != "" ? mmax : mact)
      printf "%s|%s|%s|%s|%s|%s\n", uuid, name, state, cpu, mem, disk
    }
    /^Domain:/ {
      flush(); uuid = ""; state = ""; vmax = ""; vcur = ""; mmax = ""; mact = ""; disk = 0
      name = $0; sub(/^Domain:[ \t]*/, "", name); gsub(/^'"'"'|'"'"'[ \t]*$/, "", name)
      next
    }
    {
      line = $0; sub(/^[ \t]+/, "", line); i = index(line, "=")
      if (i == 0) next
      k = substr(line, 1, i - 1); v = substr(line, i + 1)
      if (k == "state.state" || k == "domain.state") state = v
      else if (k == "domain.uuid") uuid = v
      else if (k == "domain.name") name = v
      else if (k == "vcpu.maximum") vmax = v
      else if (k == "vcpu.current") vcur = v
      else if (k == "balloon.maximum" || k == "memory.maximum") mmax = v
      else if (k == "balloon.current" || k == "memory.actual") mact = v
      else if (k ~ /^block\.[0-9]+\.capacity$/) disk += v
    }
    END { flush() }
  ' "$stats" > "$parsed" 2>/dev/null
  rm -f "$uuids"
  rm -f "$stats"
  # libvirt does not report a domain's uptime, but its qemu process start time is that uptime. One `ps` for all of them.
  psfile=$(mktemp 2>/dev/null) || psfile=/tmp/bosun-vmps.$$
  if have ps; then run ps -eo etimes=,args= > "$psfile" 2>/dev/null; else : > "$psfile"; fi
  count=0
  budget=$(date +%s 2>/dev/null || printf 0)
  while IFS='|' read -r uuid dname state vcpu mem disk; do
    [ -n "$uuid" ] || continue
    [ -n "$dname" ] || dname=$uuid
    nstate=$(norm_state "$state")
    autostart=false; os=''
    # The per-domain calls stay inside the 60 s command limit: after 35 s the rest of the list is reported without
    # autostart and OS instead of letting the whole command be killed.
    if [ "$budget" -eq 0 ] || [ $(( $(date +%s 2>/dev/null || printf 0) - budget )) -lt 35 ]; then
      info=$(run $virsh_cmd dominfo "$uuid")
      case "$info" in *"Autostart:"*enable*) autostart=true ;; esac
      case "$info" in *"Managed save:"*yes*) [ "$nstate" = running ] || nstate=saved ;; esac
      # The guest OS, when the domain carries libosinfo metadata (virt-install --osinfo writes it).
      xml=$(run $virsh_cmd dumpxml --inactive "$uuid")
      case "$xml" in
        *libosinfo*) os=$(printf '%s' "$xml" | sed -n 's/.*libosinfo:os id="\([^"]*\)".*/\1/p' | head -n 1 | sed 's|^[a-z]*://[^/]*/[^/]*/||; s|/| |') ;;
      esac
    fi
    uptime=null
    if [ "$nstate" = running ]; then
      secs=$(grep -F -- "-uuid $uuid" "$psfile" 2>/dev/null | head -n 1 | sed 's/^[[:space:]]*//; s/[[:space:]].*//')
      case "$secs" in ''|*[!0-9]*) ;; *) uptime=$secs ;; esac
    fi
    mb=$(awk -v k="$mem" 'BEGIN { if (k == "") k = 0; printf "%d", k / 1024 }')
    gb=$(awk -v b="$disk" 'BEGIN { if (b == "") b = 0; if (b == 0) print "0"; else printf "%.1f", b / 1073741824 }')
    case "$gb" in ''|*[!0-9.]*) gb=0 ;; esac
    row="{\"backend\":\"libvirt\",\"backend_name\":\"libvirt / KVM\",\"id\":\"$(esc "$uuid")\",\"name\":\"$(esc "$dname")\",\"state\":\"$(esc "$nstate")\",\"vcpus\":$(num "$vcpu"),\"memory_mb\":$(num "$mb"),\"disk_gb\":$gb,\"uptime\":$uptime,\"autostart\":$(bool "$autostart"),\"os\":\"$(esc "$os")\",\"access\":\"$(esc "$access")\"}"
    rows="${rows}${rows:+,}$row"
    total=$((total + 1))
    if [ "$nstate" = running ]; then
      running=$((running + 1))
      running_rows="${running_rows}${running_rows:+,}$row"
    fi
    count=$((count + 1))
  done < "$parsed"
  rm -f "$parsed" "$psfile"
  add_status libvirt true "$count" ''
}

old_ifs=$IFS
for id in $(printf '%s' "$ids" | tr ',' ' '); do
  id=$(printf '%s' "$id" | tr -cd 'a-z0-9_')
  [ -n "$id" ] || continue
  case "$id" in
    libvirt) libvirt_vms ;;
    *) add_status "$id" false 0 "$(name_of "$id") is not managed by this widget yet" no ;;
  esac
done
IFS=$old_ifs

# Running / total per backend, for the one-line summary above the table.
summary_text=''
case ",$ids," in
  *,libvirt,*)
    if [ "$libvirt_ok" = true ]; then summary_text="$(name_of libvirt) $running/$total running";
    else summary_text="$(name_of libvirt) not answering"; fi
    ;;
esac

printf '{"checked_at":"%s","vms":[%s],"running_vms":[%s],"running":%s,"total":%s,"summary_text":"%s","backends":[%s],"missing":[%s],"missing_text":"%s"}\n' \
  "$(esc "$now")" "$rows" "$running_rows" "$running" "$total" "$(esc "$summary_text")" "$backends" "$missing" "$(esc "$missing_text")"
exit 0
