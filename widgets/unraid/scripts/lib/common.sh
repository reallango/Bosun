#!/bin/sh
# Shared helpers for the Unraid widget scripts, prepended by the runtime ("include"). It only defines functions and
# paths: it prints nothing and changes nothing on the host.

unraid_state_dir() {
  if [ -n "${BOSUN_UNRAID_STATE_DIR:-}" ]; then printf '%s' "$BOSUN_UNRAID_STATE_DIR"; return; fi
  if [ -d /usr/local/emhttp/state ]; then printf '%s' /usr/local/emhttp/state; return; fi
  printf '%s' /var/local/emhttp
}

UNRAID_STATE_DIR=$(unraid_state_dir)
UNRAID_BOOT_DIR=${BOSUN_UNRAID_BOOT_DIR:-/boot}
UNRAID_APCUPSD_RC=${BOSUN_UNRAID_APCUPSD_RC:-/etc/rc.d/rc.apcupsd}

# The value of one key in a key="value" file (the first match), or an empty string.
unraid_ini_get() {
  _file=$1
  _key=$2
  [ -f "$_file" ] || return 0
  awk -v want="$_key" '
    /^[ \t]*\[/ { next }
    {
      eq = index($0, "=")
      if (eq == 0) next
      key = substr($0, 1, eq - 1)
      gsub(/^[ \t]+|[ \t]+$/, "", key)
      if (key != want) next
      val = substr($0, eq + 1)
      gsub(/^[ \t]+|[ \t]+$/, "", val)
      if (val ~ /^".*"$/) val = substr(val, 2, length(val) - 2)
      print val
      exit
    }
  ' "$_file"
}

# The value of one key of one ["section"] in an INI file.
unraid_section_get() {
  _file=$1
  _section=$2
  _key=$3
  [ -f "$_file" ] || return 0
  awk -v want_section="$_section" -v want="$_key" '
    /^[ \t]*\[/ {
      section = $0
      gsub(/^[ \t]*\[/, "", section)
      gsub(/\][ \t]*$/, "", section)
      gsub(/"/, "", section)
      next
    }
    {
      if (section != want_section) next
      eq = index($0, "=")
      if (eq == 0) next
      key = substr($0, 1, eq - 1)
      gsub(/^[ \t]+|[ \t]+$/, "", key)
      if (key != want) next
      val = substr($0, eq + 1)
      gsub(/^[ \t]+|[ \t]+$/, "", val)
      if (val ~ /^".*"$/) val = substr(val, 2, length(val) - 2)
      print val
      exit
    }
  ' "$_file"
}

# Print a JSON string literal (quoted, escaped).
unraid_json_str() {
  printf '"'
  printf '%s' "$1" | tr -d '\r\n' | sed -e 's/\\/\\\\/g' -e 's/"/\\"/g'
  printf '"'
}

# A JSON number, or null when the value is not a number.
unraid_number() {
  printf '%s\n' "$1" | awk 'NR == 1 { if ($0 ~ /^-?[0-9]+(\.[0-9]+)?$/) print $0; else print "null" }'
}

# yes/true/1/on (any case) as a JSON boolean.
unraid_truthy() {
  case $(printf '%s' "$1" | tr 'A-Z' 'a-z') in
    yes|true|1|on) printf 'true' ;;
    *) printf 'false' ;;
  esac
}

# KiB -> bytes.
unraid_bytes_from_kb() {
  printf '%s\n' "$1" | awk 'NR == 1 { if ($0 ~ /^[0-9]+$/) printf "%.0f", $0 * 1024; else print "null" }'
}

# used/size as a percentage with one decimal, or null.
unraid_percent() {
  awk -v used="$1" -v size="$2" 'BEGIN {
    if (used ~ /^[0-9]+$/ && size ~ /^[0-9]+$/ && size + 0 > 0) printf "%.1f", used * 100 / size
    else printf "null"
  }'
}

# A label for a DISK_* status.
unraid_status_label() {
  case $1 in
    DISK_OK) printf 'ok' ;;
    DISK_NP) printf 'not installed' ;;
    DISK_NP_DSBL) printf 'no disk' ;;
    DISK_INVALID) printf 'invalid' ;;
    DISK_DSBL) printf 'disabled' ;;
    DISK_DSBL_NEW) printf 'disabled (new)' ;;
    DISK_NEW) printf 'new' ;;
    DISK_WRONG) printf 'wrong' ;;
    '') printf 'unknown' ;;
    *) printf '%s' "$1" ;;
  esac
}

# A readable label for mdState; error states become "Error: too many missing disks".
unraid_state_label() {
  case $1 in
    STARTED) printf 'Started' ;;
    STOPPED) printf 'Stopped' ;;
    NEW_ARRAY) printf 'New array' ;;
    RECON_DISK) printf 'Reconstructing' ;;
    ERROR:*)
      _detail=$(printf '%s' "${1#ERROR:}" | tr 'A-Z_' 'a-z ')
      [ -n "$_detail" ] || _detail=unknown
      printf 'Error: %s' "$_detail"
      ;;
    '') printf '%s' "${2:-Unknown}" ;;
    *) printf '%s' "$1" ;;
  esac
}

# The notice for an array that is not started: an error state needs its disk assignments fixed, not just a start.
unraid_array_notice() {
  case $1 in
    ERROR:*)
      printf 'The Unraid array is in an error state (%s). Check the disk assignments in the Unraid web UI; shares and filesystem figures are not available until it starts.' "$(unraid_state_label "$1" "$2")"
      ;;
    *)
      printf 'The Unraid array is stopped. Start it in the Unraid web UI; shares and filesystem figures are not available until then.'
      ;;
  esac
}

# Whether a parity or parity2 disk is assigned.
unraid_parity_present() {
  if [ -n "$(unraid_section_get "$UNRAID_STATE_DIR/disks.ini" parity device)" ]; then printf 'yes'; return; fi
  if [ -n "$(unraid_section_get "$UNRAID_STATE_DIR/disks.ini" parity2 device)" ]; then printf 'yes'; return; fi
  printf 'no'
}

# The disks of disks.ini as a JSON array (RAM state only; nothing is probed or woken).
unraid_disks_json() {
  if [ ! -f "$UNRAID_STATE_DIR/disks.ini" ]; then printf '[]'; return; fi
  awk '
    function esc(s) { gsub(/\\/, "\\\\", s); gsub(/"/, "\\\"", s); return s }
    function q(s) { return "\"" esc(s) "\"" }
    function num(v) { return (v ~ /^-?[0-9]+(\.[0-9]+)?$/) ? v : "null" }
    function bytes(v) { return (v ~ /^[0-9]+$/) ? sprintf("%.0f", v * 1024) : "null" }
    function pct(used, size) { return (used ~ /^[0-9]+$/ && size ~ /^[0-9]+$/ && size + 0 > 0) ? sprintf("%.1f", used * 100 / size) : "null" }
    function label(s) {
      if (s == "DISK_OK") return "ok"
      if (s == "DISK_NP") return "not installed"
      if (s == "DISK_NP_DSBL") return "no disk"
      if (s == "DISK_INVALID") return "invalid"
      if (s == "DISK_DSBL") return "disabled"
      if (s == "DISK_DSBL_NEW") return "disabled (new)"
      if (s == "DISK_NEW") return "new"
      if (s == "DISK_WRONG") return "wrong"
      if (s == "") return "unknown"
      return s
    }
    function emit() {
      if (a["name"] == "") return
      device = a["device"]
      spundown = a["spundown"]
      temp = (a["temp"] ~ /^-?[0-9]+$/) ? a["temp"] : "null"
      printf "%s{\"name\":%s,\"type\":%s,\"device\":%s,\"status\":%s,\"statusLabel\":%s,\"present\":%s,\"sizeBytes\":%s,\"usedBytes\":%s,\"freeBytes\":%s,\"usedPercent\":%s,\"tempC\":%s,\"spunDown\":%s,\"spinLabel\":%s,\"errors\":%s,\"fsType\":%s,\"fsStatus\":%s,\"color\":%s}", \
        sep, q(a["name"]), q(a["type"]), q(device), q(a["status"]), q(label(a["status"])), \
        (device != "" ? "true" : "false"), bytes(a["size"]), bytes(a["fsUsed"]), bytes(a["fsFree"]), \
        pct(a["fsUsed"], a["fsSize"]), temp, (spundown == "1" ? "true" : "false"), \
        q(spundown == "1" ? "spun down" : (device != "" ? "active" : "no disk")), \
        num(a["numErrors"]), q(a["fsType"]), q(a["fsStatus"]), q(a["color"])
      sep = ","
    }
    BEGIN { printf "["; sep = "" }
    /^[ \t]*\[/ { emit(); split("", a); next }
    {
      eq = index($0, "=")
      if (eq == 0) next
      key = substr($0, 1, eq - 1)
      gsub(/^[ \t]+|[ \t]+$/, "", key)
      val = substr($0, eq + 1)
      gsub(/^[ \t]+|[ \t]+$/, "", val)
      if (val ~ /^".*"$/) val = substr(val, 2, length(val) - 2)
      a[key] = val
    }
    END { emit(); printf "]" }
  ' "$UNRAID_STATE_DIR/disks.ini"
}

# Present array and pool disks (flash is never counted), plus the sum of numErrors.
# Prints five lines: data disks, parity disks, pool disks, all of them, errors.
unraid_disks_totals() {
  if [ ! -f "$UNRAID_STATE_DIR/disks.ini" ]; then printf '0\n0\n0\n0\n0\n'; return; fi
  awk '
    function emit() {
      if (a["name"] == "") return
      if (a["device"] != "") {
        if (a["type"] == "Data") data++
        else if (a["type"] == "Parity") parity++
        else if (a["type"] == "Cache") pool++
      }
      if (a["numErrors"] ~ /^[0-9]+$/) errors += a["numErrors"]
    }
    /^[ \t]*\[/ { emit(); split("", a); next }
    {
      eq = index($0, "=")
      if (eq == 0) next
      key = substr($0, 1, eq - 1)
      gsub(/^[ \t]+|[ \t]+$/, "", key)
      val = substr($0, eq + 1)
      gsub(/^[ \t]+|[ \t]+$/, "", val)
      if (val ~ /^".*"$/) val = substr(val, 2, length(val) - 2)
      a[key] = val
    }
    END { emit(); print data + 0; print parity + 0; print pool + 0; print data + parity + pool; print errors + 0 }
  ' "$UNRAID_STATE_DIR/disks.ini"
}

# The cache setting of a share as a short label.
unraid_cache_label() {
  case $1 in
    no) printf 'Array' ;;
    yes) printf 'Cache' ;;
    only) printf 'Cache only' ;;
    prefer) printf 'Cache preferred' ;;
    '') printf '' ;;
    *) printf '%s' "$1" ;;
  esac
}

# The shares of shares.ini as a JSON array.
unraid_shares_json() {
  if [ ! -f "$UNRAID_STATE_DIR/shares.ini" ]; then printf '[]'; return; fi
  awk '
    function esc(s) { gsub(/\\/, "\\\\", s); gsub(/"/, "\\\"", s); return s }
    function q(s) { return "\"" esc(s) "\"" }
    function bytes(v) { return (v ~ /^[0-9]+$/) ? sprintf("%.0f", v * 1024) : "null" }
    function pct(used, size) { return (used ~ /^[0-9]+$/ && size ~ /^[0-9]+$/ && size + 0 > 0) ? sprintf("%.1f", used * 100 / size) : "null" }
    function cache_label(s) {
      if (s == "no") return "Array"
      if (s == "yes") return "Cache"
      if (s == "only") return "Cache only"
      if (s == "prefer") return "Cache preferred"
      return s
    }
    function emit() {
      if (a["name"] == "") return
      printf "%s{\"name\":%s,\"allocator\":%s,\"splitLevel\":%s,\"cache\":%s,\"cacheLabel\":%s,\"pool\":%s,\"sizeBytes\":%s,\"usedBytes\":%s,\"freeBytes\":%s,\"usedPercent\":%s,\"exclusive\":%s,\"comment\":%s,\"color\":%s}", \
        sep, q(a["name"]), q(a["allocator"]), q(a["splitLevel"]), q(a["useCache"]), q(cache_label(a["useCache"])), \
        q(a["cachePool"]), bytes(a["size"]), bytes(a["used"]), bytes(a["free"]), pct(a["used"], a["size"]), \
        (a["exclusive"] == "yes" ? "true" : "false"), q(a["comment"]), q(a["color"])
      sep = ","
    }
    BEGIN { printf "["; sep = "" }
    /^[ \t]*\[/ { emit(); split("", a); next }
    {
      eq = index($0, "=")
      if (eq == 0) next
      key = substr($0, 1, eq - 1)
      gsub(/^[ \t]+|[ \t]+$/, "", key)
      val = substr($0, eq + 1)
      gsub(/^[ \t]+|[ \t]+$/, "", val)
      if (val ~ /^".*"$/) val = substr(val, 2, length(val) - 2)
      a[key] = val
    }
    END { emit(); printf "]" }
  ' "$UNRAID_STATE_DIR/shares.ini"
}

# The last five parseable records of /boot/config/parity-checks.log, newest first. Lines it cannot parse are skipped;
# a missing file is an empty list.
unraid_parity_history_json() {
  _log="$UNRAID_BOOT_DIR/config/parity-checks.log"
  if [ ! -f "$_log" ]; then printf '[]'; return; fi
  awk -F'|' '
    function trim(s) { gsub(/^[ \t]+|[ \t]+$/, "", s); return s }
    function esc(s) { gsub(/\\/, "\\\\", s); gsub(/"/, "\\\"", s); return s }
    function q(s) { return "\"" esc(s) "\"" }
    BEGIN { count = 0; printf "[" }
    {
      if (NF < 3) next
      date = trim($1)
      duration = trim($2)
      if (date == "" || duration !~ /^[0-9]+$/) next
      speed = trim($3)
      errors = "null"
      for (i = 4; i <= NF; i++) {
        value = trim($i)
        if (value ~ /^[0-9]+$/) { errors = value; break }
      }
      slot[count % 5] = sprintf("{\"date\":%s,\"durationSec\":%d,\"speed\":%s,\"errors\":%s}", q(date), duration + 0, q(speed), errors)
      count++
    }
    END {
      separator = ""
      first = (count > 5) ? count - 5 : 0
      for (i = count - 1; i >= first; i--) { printf "%s%s", separator, slot[i % 5]; separator = "," }
      printf "]"
    }
  ' "$_log"
}

# Whether the APC UPS service is running (its own init script decides; apcaccess is only called when it is).
unraid_ups_service() {
  if [ -f "$UNRAID_APCUPSD_RC" ] && [ -x "$UNRAID_APCUPSD_RC" ] && "$UNRAID_APCUPSD_RC" status 2>/dev/null | grep -q 'is running'; then
    printf 'running'
  else
    printf 'not running'
  fi
}

# The UPS as JSON: "not running" without calling apcaccess when the service is down.
unraid_ups_json() {
  if [ "$(unraid_ups_service)" != "running" ]; then
    printf '{"service":"not running","available":false}'
    return
  fi
  if ! command -v apcaccess >/dev/null 2>&1; then
    printf '{"service":"running","available":false,"note":"apcaccess is not installed"}'
    return
  fi
  _status=$(apcaccess status 2>/dev/null)
  if [ -z "$_status" ]; then
    printf '{"service":"running","available":false,"note":"apcaccess could not reach apcupsd"}'
    return
  fi
  printf '%s\n' "$_status" | awk '
    function trim(s) { gsub(/^[ \t]+|[ \t]+$/, "", s); return s }
    function esc(s) { gsub(/\\/, "\\\\", s); gsub(/"/, "\\\"", s); return s }
    function q(s) { return "\"" esc(s) "\"" }
    function number(v) { sub(/[^0-9.].*$/, "", v); return (v ~ /^[0-9]+(\.[0-9]+)?$/) ? v : "null" }
    function seconds(v,   n, unit) {
      n = v
      sub(/[^0-9.].*$/, "", n)
      unit = tolower(v)
      if (n == "") return "null"
      if (unit ~ /minute/) return sprintf("%.0f", n * 60)
      return sprintf("%.0f", n)
    }
    {
      colon = index($0, ":")
      if (colon == 0) next
      key = trim(substr($0, 1, colon - 1))
      val = trim(substr($0, colon + 1))
      if (key == "STATUS") status = val
      else if (key == "BCHARGE") battery = number(val)
      else if (key == "TIMELEFT") runtime = seconds(val)
      else if (key == "LOADPCT") load = number(val)
      else if (key == "MODEL") model = val
      else if (key == "LINEV") linev = number(val)
      else if (key == "NOMPOWER") power = number(val)
    }
    END {
      printf "{\"service\":\"running\",\"available\":true,\"status\":%s,\"batteryPercent\":%s,\"runtimeSec\":%s,\"loadPercent\":%s,\"model\":%s,\"lineVoltage\":%s,\"nominalPower\":%s}", \
        q(status), (battery == "" ? "null" : battery), (runtime == "" ? "null" : runtime), (load == "" ? "null" : load), \
        q(model), (linev == "" ? "null" : linev), (power == "" ? "null" : power)
    }
  '
}
