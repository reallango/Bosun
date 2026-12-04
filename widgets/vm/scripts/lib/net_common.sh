# Virtual Machines (Linux): the helpers the host-network scripts share. They parse what `ip` prints, classify an
# interface by its name, validate names/VLAN ids/IPv4 prefixes and prune old rollback state. They are included by
# networks.sh, net-libvirt.sh, net-host.sh and net-confirm.sh after common.sh.
#
# The interface facts come from `ip -j addr`, `ip -j link` and `ip -j route` (JSON). Bosun has no jq dependency, so the
# small parser below flattens the JSON into awk arrays once and the three readers print one plain line per interface.

NC_STATE_DIR=${VM_ROOT}/run/bosun-net
NC_CONFIRM_SEC_DEFAULT=180

# Generic JSON flatten (the same shape the Docker compose reader uses): JS is the text, jval fills JT/JV/JN/JK keyed by
# a path joined with SUBSEP. Arrays use 1..N and `JK[path,n]` is the key of an object entry.
NC_JSON_AWK='
function jws(   c) { while (JP <= JL) { c = substr(JS, JP, 1); if (c == " " || c == "\n" || c == "\t" || c == "\r") JP++; else break } }
function hexv(h,   i, n, c) { n = 0; h = tolower(h); for (i = 1; i <= length(h); i++) { c = index("0123456789abcdef", substr(h, i, 1)); if (c == 0) return 63; n = n * 16 + c - 1 } return n }
function jstring(   c, o, n) {
  JP++; o = ""
  while (JP <= JL) {
    c = substr(JS, JP, 1)
    if (c == "\"") { JP++; return o }
    if (c == "\\") {
      JP++; c = substr(JS, JP, 1)
      if (c == "n") o = o "\n"; else if (c == "t") o = o "\t"; else if (c == "r") o = o "\r"
      else if (c == "b") o = o "\b"; else if (c == "f") o = o "\f"
      else if (c == "u") { n = hexv(substr(JS, JP + 1, 4)); JP += 4; if (n > 0 && n < 128) o = o sprintf("%c", n); else if (n >= 128) o = o "?" }
      else o = o c
    } else o = o c
    JP++
  }
  return o
}
function jval(path,   c, k, n, t) {
  jws(); c = substr(JS, JP, 1)
  if (c == "{") {
    JT[path] = "o"; JP++; jws(); n = 0
    if (substr(JS, JP, 1) == "}") { JP++; JN[path] = 0; return }
    while (JP <= JL) {
      jws(); k = jstring(); jws(); JP++; n++; JK[path, n] = k
      jval(path SUBSEP k)
      jws(); c = substr(JS, JP, 1); JP++
      if (c == "}") break
    }
    JN[path] = n; return
  }
  if (c == "[") {
    JT[path] = "a"; JP++; jws(); n = 0
    if (substr(JS, JP, 1) == "]") { JP++; JN[path] = 0; return }
    while (JP <= JL) {
      n++; jval(path SUBSEP n)
      jws(); c = substr(JS, JP, 1); JP++
      if (c == "]") break
    }
    JN[path] = n; return
  }
  if (c == "\"") { JT[path] = "s"; JV[path] = jstring(); return }
  k = JP
  while (JP <= JL) { c = substr(JS, JP, 1); if (c == "," || c == "}" || c == "]" || c == " " || c == "\n" || c == "\r" || c == "\t") break; JP++ }
  t = substr(JS, k, JP - k)
  if (t == "null") { JT[path] = "z"; JV[path] = ""; return }
  JT[path] = (t == "true" || t == "false") ? "b" : "n"; JV[path] = t
}
function ch(p, k) { return p SUBSEP k }
function cstr(p) { return ((p in JT) && JT[p] != "z") ? JV[p] : "" }
function csv_add(list, v) { return list == "" ? v : list "," v }
{ JS = JS $0 "\n" }
END {
  JL = length(JS); JP = 1
  if (JL > 0) jval("R")
  if (MODE == "addr") {
    for (i = 1; i <= JN["R"]; i++) {
      p = ch("R", i); name = cstr(ch(p, "ifname")); mac = cstr(ch(p, "address")); state = cstr(ch(p, "operstate"))
      v4 = ""; v6 = ""
      ap = ch(p, "addr_info")
      for (j = 1; j <= JN[ap]; j++) {
        e = ch(ap, j); fam = cstr(ch(e, "family")); local = cstr(ch(e, "local")); plen = cstr(ch(e, "prefixlen"))
        if (local == "") continue
        if (plen != "") local = local "/" plen
        if (fam == "inet") v4 = csv_add(v4, local); else if (fam == "inet6") v6 = csv_add(v6, local)
      }
      if (name != "") printf "%s|%s|%s|%s|%s\n", name, mac, state, v4, v6
    }
  } else if (MODE == "link") {
    for (i = 1; i <= JN["R"]; i++) {
      p = ch("R", i); name = cstr(ch(p, "ifname"))
      kind = cstr(ch(p, "linkinfo") SUBSEP "info_kind")
      if (kind == "") kind = cstr(ch(p, "link_type"))
      master = cstr(ch(p, "master"))
      vid = cstr(ch(p, "linkinfo") SUBSEP "info_data" SUBSEP "id")
      vparent = cstr(ch(p, "linkinfo") SUBSEP "info_data" SUBSEP "link")
      if (name != "") printf "%s|%s|%s|%s|%s\n", name, kind, master, vid, vparent
    }
  } else if (MODE == "route") {
    best = ""; bestm = ""
    for (i = 1; i <= JN["R"]; i++) {
      p = ch("R", i); dst = cstr(ch(p, "dst")); dev = cstr(ch(p, "dev")); m = cstr(ch(p, "metric"))
      if (dst != "default" && dst != "0.0.0.0/0") continue
      if (dev == "") continue
      if (best == "" || (m != "" && (bestm == "" || m + 0 < bestm + 0))) { best = dev; bestm = m }
    }
    if (best != "") print best
  }
}
'

nc_ip_addr_rows() { awk -v MODE=addr "$NC_JSON_AWK"; }
nc_ip_link_rows() { awk -v MODE=link "$NC_JSON_AWK"; }
nc_default_route_iface() { awk -v MODE=route "$NC_JSON_AWK"; }

# Remove markers, restore scripts, delete backups and drop-in copies that are old enough that no timer can still race
# with them. Called at the start of every host-network action (not only net_confirm), so a run that never reaches
# confirmation does not leave state behind.
nc_prune_state() {
  _dir=$1
  $S find "$_dir" -maxdepth 1 -type f \( -name 'confirmed-*' -o -name 'rolledback-*' -o -name 'rollback-*.sh' -o -name 'backup-*' \) -mmin +1440 -delete 2>/dev/null \
    || find "$_dir" -maxdepth 1 -type f \( -name 'confirmed-*' -o -name 'rolledback-*' -o -name 'rollback-*.sh' -o -name 'backup-*' \) -mmin +1440 -delete 2>/dev/null || true
  $S find "$_dir" -maxdepth 1 -type d -name 'dropin-*' -mmin +1440 -exec rm -rf {} + 2>/dev/null \
    || find "$_dir" -maxdepth 1 -type d -name 'dropin-*' -mmin +1440 -exec rm -rf {} + 2>/dev/null || true
}

# The interface that carries Bosun's own SSH session: the local address the SSH server accepted the connection on.
# `$SSH_CONNECTION` is "client_ip client_port server_ip server_port"; the server ip is matched against every IPv4
# address `ip -j addr` reports (an address on a bridge is what the host really uses).
nc_ssh_iface() {
  _server=$1
  _addrs=$2
  [ -n "$_server" ] || return 0
  printf '%s\n' "$_addrs" | while IFS='|' read -r _name _mac _state _v4 _v6; do
    [ -n "$_name" ] || continue
    case ",$_v4," in
      *",$_server,"*|*",$_server/"*) printf '%s' "$_name"; return 0 ;;
    esac
    case ",$_v4," in
      *",$_server,"*) printf '%s' "$_name"; return 0 ;;
    esac
  done | head -n 1
}

# Who owns an interface, by its name. Docker and libvirt own the ones they create; Bosun owns the bridges and VLAN
# interfaces it made (its own names are prefixed bosun- / br-vlan); everything else belongs to the system.
nc_classify() {
  case "$1" in
    bosun-*|br-vlan*) printf bosun ;;
    docker0|veth*) printf docker ;;
    br-[0-9a-fA-F][0-9a-fA-F][0-9a-fA-F][0-9a-fA-F][0-9a-fA-F][0-9a-fA-F][0-9a-fA-F][0-9a-fA-F][0-9a-fA-F][0-9a-fA-F][0-9a-fA-F][0-9a-fA-F]) printf docker ;;
    virbr*|vnet*|macvtap*) printf libvirt ;;
    *) printf system ;;
  esac
}

# The reason an interface must not be touched by a host action, or nothing when it may be. `owned` is nc_classify's
# answer; `default_route` and `ssh` are true/false. Bosun's own objects are manageable; Docker's and libvirt's never are.
nc_protected_reason() {
  _name=$1; _owned=$2; _def=$3; _ssh=$4
  case "$_owned" in
    docker) printf 'Docker owns this interface'; return 0 ;;
    libvirt) printf 'libvirt owns this interface'; return 0 ;;
  esac
  if [ "$_def" = true ] && [ "$_ssh" = true ]; then printf 'This interface carries the default route and Bosun SSH session'; return 0; fi
  if [ "$_def" = true ]; then printf 'This interface carries the default route'; return 0; fi
  if [ "$_ssh" = true ]; then printf 'This interface carries Bosun SSH session'; return 0; fi
  return 0
}

# ---- validation ------------------------------------------------------------------------------------------------
nc_valid_ifname() { printf '%s' "$1" | grep -Eq '^[A-Za-z0-9][A-Za-z0-9._-]{0,14}$'; }
nc_valid_vlan() { case "$1" in ''|*[!0-9]*) return 1 ;; esac; [ "$1" -ge 1 ] && [ "$1" -le 4094 ]; }

nc_ip_to_int() {
  # %.0f, not %d: busybox awk's %d truncates to a signed 32-bit int, and a /8 address does not fit.
  printf '%s' "$1" | awk -F. 'NF == 4 { for (i = 1; i <= 4; i++) if ($i !~ /^[0-9]+$/ || $i + 0 > 255) { print -1; exit } printf "%.0f", (($1 * 256 + $2) * 256 + $3) * 256 + $4; next } { print -1 }'
}
nc_valid_ipv4() { [ "$(nc_ip_to_int "$1")" -ge 0 ]; }

# An unsigned hexadecimal integer (up to 32 bits) as decimal. Used for the DHCP IAID in a lease's CLIENTID.
nc_hex_uint() {
  printf '%s' "$1" | awk '
    { h = tolower($0); n = 0; if (h == "") exit 1
      for (i = 1; i <= length(h); i++) { c = index("0123456789abcdef", substr(h, i, 1)); if (c == 0) exit 1; n = n * 16 + c - 1 }
      printf "%.0f", n
    }'
}

# "address/prefix" -> "network_int broadcast_int prefix" on one line, or nothing when it is not an IPv4 prefix.
nc_cidr_bounds() {
  printf '%s' "$1" | awk -F/ '
    NF != 2 { exit }
    {
      n = split($1, o, ".")
      if (n != 4 || $2 !~ /^[0-9]+$/) exit
      for (i = 1; i <= 4; i++) if (o[i] !~ /^[0-9]+$/ || o[i] + 0 > 255) exit
      len = $2 + 0
      if (len < 1 || len > 32) exit
      ip = ((o[1] * 256 + o[2]) * 256 + o[3]) * 256 + o[4]
      block = 1
      for (i = 0; i < 32 - len; i++) block = block * 2
      base = int(ip / block) * block
      bcast = base + block - 1
      printf "%.0f %.0f %d", base, bcast, len
    }'
}
nc_valid_cidr4() { [ -n "$(nc_cidr_bounds "$1")" ]; }

# A DHCP range must sit inside the prefix (not on the network or broadcast address) and start at or before the end.
nc_dhcp_ok() {
  _s=$(nc_ip_to_int "$1"); _e=$(nc_ip_to_int "$2")
  [ "$_s" -ge 0 ] && [ "$_e" -ge 0 ] || return 1
  [ "$_s" -le "$_e" ] || return 1
  _b=$(nc_cidr_bounds "$3")
  [ -n "$_b" ] || return 1
  set -- $_b
  [ "$_s" -gt "$1" ] && [ "$_e" -lt "$2" ] || return 1
  return 0
}

# A CIDR's address (the first address, e.g. 192.168.100.1/24 -> 192.168.100.1) and its netmask (255.255.255.0).
nc_cidr_address() { printf '%s' "${1%%/*}"; }
# A dotted netmask to its prefix length (255.255.255.0 -> 24).
nc_mask_to_len() {
  printf '%s' "$1" | awk -F. 'NF != 4 { exit } { n = 0; for (i = 1; i <= 4; i++) { v = $i + 0; if (v < 0 || v > 255) exit; for (b = 7; b >= 0; b--) { q = int(v / (2 ^ b)); if (q % 2 == 1) n++ } } print n }'
}
nc_cidr_netmask() {
  _len=${1##*/}
  case "$_len" in ''|*[!0-9]*) return 1 ;; esac
  awk -v l="$_len" 'BEGIN { m = 1; for (i = 0; i < 32 - l; i++) m = m * 2; m = 4294967296 - m; printf "%d.%d.%d.%d", int(m / 16777216) % 256, int(m / 65536) % 256, int(m / 256) % 256, m % 256 }'
}
# The gateway the DHCP range should use: the prefix's first address (x.x.x.1) when the CIDR itself is not that host.
nc_cidr_gateway() {
  _b=$(nc_cidr_bounds "$1")
  [ -n "$_b" ] || return 1
  set -- $_b
  _g=$(( $1 + 1 ))
  awk -v n="$_g" 'BEGIN { printf "%d.%d.%d.%d", int(n / 16777216) % 256, int(n / 65536) % 256, int(n / 256) % 256, n % 256 }'
}
