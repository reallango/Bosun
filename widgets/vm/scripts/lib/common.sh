# Virtual Machines: the helpers the Linux scripts share. detect.sh, vms.sh and control.sh include this file first and
# then one fragment per backend (libvirt.sh, proxmox.sh, incus.sh, vbox.sh); nothing here knows a backend.
esc() { printf '%s' "$1" | tr -d '\000-\037' | sed 's/\\/\\\\/g; s/"/\\"/g' | cut -c1-200; }
have() { command -v "$1" >/dev/null 2>&1; }
bool() { [ "$1" = true ] && printf true || printf false; }
num() { case "$1" in ''|*[!0-9]*) printf 0 ;; *) printf '%s' "$1" ;; esac; }
# A nullable number: null stays null (the backend does not know it), anything else becomes a number.
jnum() { case "$1" in ''|null) printf null ;; *[!0-9.]*|*.*.*) printf 0 ;; *) printf '%s' "$1" ;; esac; }
run_t() { if have timeout; then timeout "${VM_TIMEOUT:-10}" "$@"; else "$@"; fi; }
run() { run_t "$@" 2>/dev/null; }
now_iso() { date -u +%Y-%m-%dT%H:%M:%SZ 2>/dev/null || date +%Y-%m-%dT%H:%M:%SZ; }

backend_name() {
  case "$1" in
    libvirt) printf 'libvirt / KVM' ;;
    proxmox) printf 'Proxmox VE' ;;
    incus) printf 'Incus' ;;
    lxd) printf 'LXD' ;;
    virtualbox) printf 'VirtualBox' ;;
    hyperv) printf 'Hyper-V' ;;
    vmware) printf 'VMware (vmrun)' ;;
    xen) printf 'Xen' ;;
    truenas) printf 'TrueNAS' ;;
    *) printf '%s' "$1" ;;
  esac
}

# Every backend normalises its own state words (and libvirt's numbers) to these five.
norm_state() {
  case "$1" in
    running|blocked|shutdown|1|2|4) printf 'running' ;;
    paused|pmsuspended|frozen|3|7) printf 'paused' ;;
    "shut off"|shutoff|stopped|poweroff|off|5) printf 'shut off' ;;
    saved|suspended) printf 'saved' ;;
    *) printf 'other' ;;
  esac
}

# `access` is the elevation the scan recorded (`sudo`), so every backend command gets `sudo -n` in front of it. Nothing
# ever prompts for a password.
vm_cmd() { if [ "$access" = sudo ]; then printf 'sudo -n %s' "$1"; else printf '%s' "$1"; fi; }

# One backend command with the recorded elevation. A scan from an older package version did not record `sudo`, so a
# failing command is tried once through `sudo -n` and `access` remembers it for the rest of this run. Prints the output;
# its exit status is the command's.
vm_run() {
  _out=$(run "$@")
  _rc=$?
  if [ "$_rc" -ne 0 ] && [ "$access" != sudo ] && have sudo; then
    _try=$(run sudo -n "$@")
    _trc=$?
    if [ "$_trc" -eq 0 ]; then access=sudo; printf '%s' "$_try"; return 0; fi
  fi
  printf '%s' "$_out"
  return $_rc
}

# Like vm_run, with the command's error text captured as well (a control action shows it to the person).
vm_run_err() {
  _out=$(run_t "$@" 2>&1)
  _rc=$?
  if [ "$_rc" -ne 0 ] && [ "$access" != sudo ] && have sudo; then
    _try=$(run_t sudo -n "$@" 2>&1)
    _trc=$?
    if [ "$_trc" -eq 0 ]; then access=sudo; printf '%s' "$_try"; return 0; fi
  fi
  printf '%s' "$_out"
  return $_rc
}

# A backend's autostart flag as the widget shows it: always, if-running or never; null when the backend does not say.
autostart_value() {
  case "$1" in
    1|true|on|yes|always) printf always ;;
    if-running|startifrunning) printf if-running ;;
    0|false|off|no|never) printf never ;;
    *) printf null ;;
  esac
}

# Seconds as a short text for the row subtitle ("3 d 4 h", "12 min", "45 s").
fmt_uptime() {
  case "$1" in ''|*[!0-9]*) return ;; esac
  if [ "$1" -ge 86400 ]; then printf '%s d %s h' "$(( $1 / 86400 ))" "$(( $1 % 86400 / 3600 ))";
  elif [ "$1" -ge 3600 ]; then printf '%s h %s min' "$(( $1 / 3600 ))" "$(( $1 % 3600 / 60 ))";
  elif [ "$1" -ge 60 ]; then printf '%s min' "$(( $1 / 60 ))";
  else printf '%s s' "$1"; fi
}

# A size a backend prints ("2GiB", "512 MiB", "1.5GB", "1024" as MiB) as whole MiB.
size_mib() {
  _sz=$(printf '%s' "$1" | tr -d ' ')
  _n=$(printf '%s' "$_sz" | sed 's/[^0-9.].*$//')
  case "$_n" in ''|*[!0-9.]*) printf 0; return ;; esac
  case "$_sz" in
    *[Kk]*) printf '%d' "$(awk -v n="$_n" 'BEGIN { printf "%d", n / 1024 }')" ;;
    *[Gg]*) printf '%d' "$(awk -v n="$_n" 'BEGIN { printf "%d", n * 1024 }')" ;;
    *[Tt]*) printf '%d' "$(awk -v n="$_n" 'BEGIN { printf "%d", n * 1048576 }')" ;;
    *) printf '%d' "$(awk -v n="$_n" 'BEGIN { printf "%d", n }')" ;;
  esac
}

# A JSON array of objects as one object per line: strings, escapes and nesting are respected, so a `},{` inside a
# string or a nested object never splits an entry. Used for the Proxmox and Incus JSON output.
json_objects() {
  awk '
    BEGIN { depth = 0; buf = ""; instr = 0; esc = 0 }
    {
      n = length($0)
      for (i = 1; i <= n; i++) {
        c = substr($0, i, 1)
        if (instr) {
          if (depth >= 2) buf = buf c
          if (esc) esc = 0; else if (c == "\\") esc = 1; else if (c == "\"") instr = 0
          continue
        }
        if (c == "\"") { instr = 1; if (depth >= 2) buf = buf c; continue }
        if (c == "{" || c == "[") { depth++; if (depth == 2) buf = ""; if (depth >= 2) buf = buf c; continue }
        if (c == "}" || c == "]") {
          if (depth >= 2) buf = buf c
          depth--
          if (depth == 1 && c == "}") { print buf; buf = "" }
          continue
        }
        if (depth >= 2) buf = buf c
      }
    }
  '
}

# The value of a key at the object's own level (not one inside a nested object), read left to right so a key that also
# appears in a nested object is never confused. Prints the value; nothing when the key is absent.
json_get() {
  # json_get <object> <key> [raw]
  printf '%s' "$1" | awk -v key="$2" -v raw="${3:-}" '
    { s = $0; n = length(s); depth = 0; instr = 0; esc = 0
      for (i = 1; i <= n; i++) {
        c = substr(s, i, 1)
        if (instr) { if (esc) esc = 0; else if (c == "\\") esc = 1; else if (c == "\"") instr = 0; continue }
        if (c == "\"") {
          if (depth != 1) { instr = 1; continue }
          k = i + 1; v = ""
          while (k <= n) {
            ch = substr(s, k, 1)
            if (ch == "\\") { v = v ch substr(s, k + 1, 1); k += 2; continue }
            if (ch == "\"") break
            v = v ch; k++
          }
          if (v == key) {
            p = k + 1
            while (p <= n && substr(s, p, 1) ~ /[ \t]/) p++
            if (substr(s, p, 1) == ":") {
              p++
              while (p <= n && substr(s, p, 1) ~ /[ \t]/) p++
              ch = substr(s, p, 1)
              if (raw != "") {
                if (ch != "{" && ch != "[") { print ""; exit }
                d = 0; q = p; out = ""; instr2 = 0; esc2 = 0
                while (q <= n) {
                  c2 = substr(s, q, 1); out = out c2
                  if (instr2) { if (esc2) esc2 = 0; else if (c2 == "\\") esc2 = 1; else if (c2 == "\"") instr2 = 0 }
                  else if (c2 == "\"") instr2 = 1
                  else if (c2 == "{" || c2 == "[") d++
                  else if (c2 == "}" || c2 == "]") { d--; if (d == 0) break }
                  q++
                }
                print out; exit
              }
              if (ch == "\"") {
                q = p + 1; val = ""
                while (q <= n) {
                  c2 = substr(s, q, 1)
                  if (c2 == "\\") { val = val c2 substr(s, q + 1, 1); q += 2; continue }
                  if (c2 == "\"") break
                  val = val c2; q++
                }
                print val; exit
              }
              q = p; val = ""
              while (q <= n) { c2 = substr(s, q, 1); if (c2 ~ /[^0-9.eE+-]/) break; val = val c2; q++ }
              print val; exit
            }
          }
          i = k; continue
        }
        if (c == "{" || c == "[") { depth++; continue }
        if (c == "}" || c == "]") { depth--; continue }
      }
    }
  '
}
json_field() { json_get "$1" "$2"; }
# A field inside a nested object: json_inner <object> <outer key> <inner key>
json_inner() { json_field "$(json_get "$1" "$2" raw)" "$3"; }

# ---- what vms.sh collects: the per-backend status, the summary line and the rows ---------------------------------
add_status() {
  # id ok vm_count note [count_as_missing]
  backends="${backends}${backends:+,}{\"id\":\"$(esc "$1")\",\"name\":\"$(esc "$(backend_name "$1")")\",\"ok\":$(bool "$2"),\"vm_count\":$(num "$3"),\"note\":\"$(esc "$4")\"}"
  [ "$2" = true ] && return 0
  [ "${5:-yes}" = yes ] || return 0
  missing="${missing}${missing:+,}\"$(esc "$1")\""
  missing_text="${missing_text}${missing_text:+, }$(backend_name "$1")"
}

summary_add() { summary="${summary}${summary:+; }$(backend_name "$1") $2"; }

# add_row backend id name state vcpus memory_mb disk_gb uptime autostart os [kind]. vcpus, memory_mb, disk_gb and uptime
# may be `null` when the backend does not know them; `detail_text` is the one-line summary the list shows.
add_row() {
  _vcpus=$(jnum "$5")
  _mem=$(jnum "$6")
  _disk=$(jnum "$7")
  _up=$8
  case "$_up" in ''|*[!0-9]*) _up=null ;; esac
  _detail="$(backend_name "$1")"
  [ "$_vcpus" != null ] && _detail="$_detail · $_vcpus vCPU"
  [ "$_mem" != null ] && _detail="$_detail · $_mem MiB"
  [ "$_disk" != null ] && _detail="$_detail · $_disk GB"
  [ "$_up" != null ] && _detail="$_detail · up $(fmt_uptime "$_up")"
  [ "$9" != null ] && _detail="$_detail · autostart $9"
  [ -n "${10}" ] && _detail="$_detail · ${10}"
  _auto=null
  [ "$9" != null ] && _auto="\"$(esc "$9")\""
  row="{\"backend\":\"$(esc "$1")\",\"backend_name\":\"$(esc "$(backend_name "$1")")\",\"id\":\"$(esc "$2")\",\"name\":\"$(esc "$3")\",\"state\":\"$(esc "$4")\",\"vcpus\":$_vcpus,\"memory_mb\":$_mem,\"disk_gb\":$_disk,\"uptime\":$_up,\"uptime_text\":\"$(esc "$(fmt_uptime "$_up")")\",\"detail_text\":\"$(esc "$_detail")\",\"autostart\":$_auto,\"os\":\"$(esc "${10}")\",\"kind\":\"$(esc "${11:-vm}")\",\"access\":\"$(esc "$access")\"}"
  rows="${rows}${rows:+,}$row"
  total=$((total + 1))
  if [ "$4" = running ]; then
    running=$((running + 1))
    running_vms="${running_vms}${running_vms:+,}$row"
  fi
}
