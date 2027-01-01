#!/bin/sh
# OS Update Check (Linux): lists the pending updates as JSON.
# Read-only: it only simulates an upgrade, unless the caller asks it to refresh the package list first (the "Check for
# updates" button does; the background collection of the widget runs it with the default "off", so it stays read-only).
# Package names and versions never contain quotes or backslashes; any that did would have them removed.
have() { command -v "$1" >/dev/null 2>&1; }
umask 077
refresh=${BOSUN_PARAM_refresh:-false}
reboot=false
[ -f /var/run/reboot-required ] && reboot=true

mgr=none
if have apt-get; then mgr=apt
elif have dnf; then mgr=dnf
elif have yum; then mgr=yum
fi

# One line of package output as plain text: its indentation and control characters go, and so do the credentials a
# repository URL may carry (user:pass@, a token in the query string), because the line ends up in the widget data.
oneline() {
  tr -d '\r\t' | sed -e 's/^[[:space:]]*//' \
    -e 's#://[^/@[:space:]]*@#://***@#g' -e 's/[?&][^[:space:]]*/?***/g' | head -c 160
}

# What apt prints when it could not download every index: an apt without APT::Update::Error-Mode exits 0 after this.
refreshbad='Some index files failed to download|^[EW]: Failed to (fetch|download)'
# The sudo lines that mean sudo itself could not run the command (its hostname warning is not one of them).
sudono='a password is required|a terminal is required|is not in the sudoers file|may not run sudo|sudo: (command )?not found'
# The line worth showing when the list could not be refreshed.
refreshwhy="^[EW]: |^Err: |Could not get lock|Unable to lock|$sudono"

# The package list. A refresh can fail (one broken third-party repository is common): the list is then returned as it is,
# with a note, because a failed refresh must never hide the result. Everything a refresh prints is kept out of stdout, the
# only thing this script prints is the JSON document Bosun stores as the widget's data.
refresherror=
refreshok=0
if [ "$refresh" = "true" ] && [ "$mgr" != none ]; then
  out=$(mktemp 2>/dev/null)
  [ -n "$out" ] || out=/dev/null
  # APT::Update::Error-Mode=any makes a failed index download an error (apt 2.1 and later): without network apt would
  # otherwise print "W: Failed to fetch ... Temporary failure resolving" and exit 0, and the host would look up to date.
  case $mgr in
    apt) sudo -n env DEBIAN_FRONTEND=noninteractive apt-get -o APT::Update::Error-Mode=any \
           -o "DPkg::Lock::Timeout=120" update > "$out" 2>&1 ;;
    dnf) sudo -n dnf -q --refresh makecache > "$out" 2>&1 ;;
    yum) sudo -n yum -q clean expire-cache > "$out" 2>&1 ;;
  esac
  rc=$?
  # An older apt ignores that option and still exits 0 with warnings only, so those warnings are a failure too.
  if [ "$rc" -ne 0 ] || grep -Eq "$refreshbad" "$out" 2>/dev/null; then
    # The sudo hostname warning is not the reason and is never quoted.
    r=$(grep -E "$refreshwhy" "$out" 2>/dev/null | grep -v 'unable to resolve host' | tail -n 1 | oneline)
    refresherror="The package list could not be refreshed"
    [ -n "$r" ] && refresherror="$refresherror: $r"
  else
    refreshok=1
  fi
  [ "$out" = /dev/null ] || rm -f "$out"
fi

# How old the package list is. apt gives a list file the Last-Modified time of the server, not the time it was fetched, so
# that is only the last resort: the stamp of the last successful update and the folder apt touches on every update come
# first. Only apt keeps those, so dnf and yum leave the field out, and so does a host that cannot tell.
list_age() {
  d=${BOSUN_APT_LISTS:-/var/lib/apt/lists}
  s=${BOSUN_APT_STAMP:-/var/lib/apt/periodic/update-success-stamp}
  if [ -f "$s" ]; then t=$(find "$s" -printf '%T@\n' 2>/dev/null | head -n 1)
  elif [ -d "$d/partial" ]; then t=$(find "$d/partial" -maxdepth 0 -printf '%T@\n' 2>/dev/null | head -n 1)
  else t=$(find "$d" -maxdepth 1 -type f ! -name lock -printf '%T@\n' 2>/dev/null | sort -rn | head -n 1)
  fi
  t=${t%%.*}
  case $t in ''|*[!0-9]*) return 1 ;; esac
  now=$(date +%s 2>/dev/null)
  case $now in ''|*[!0-9]*) return 1 ;; esac
  [ "$t" -lt "$now" ] || t=$now
  printf '%s' $(( (now - t) / 3600 ))
}

age=
[ "$mgr" = apt ] && age=$(list_age)
agenote=
if [ "$refreshok" = 1 ]; then
  # The list was just refreshed, so it is current: no age note next to a refresh that worked.
  [ -n "$age" ] && age=0
elif [ -n "$age" ] && [ "$age" -gt 168 ]; then
  agenote="The package list is $(( age / 24 )) days old. Check for updates to refresh it."
fi

list=""
if [ "$mgr" = apt ]; then
  # Inst <name> [<current>] (<new> <origin> [<arch>])
  list=$(apt-get -s -o Debug::NoLocking=1 upgrade 2>/dev/null | grep '^Inst ' | head -n 300 | sed \
    -e 's/^Inst \([^ ]*\) \[\([^]]*\)\] (\([^ ]*\) \([^)]*\)).*/\1|\2|\3|\4/' -e t \
    -e 's/^Inst \([^ ]*\) (\([^ ]*\) \([^)]*\)).*/\1||\2|\3/' -e t \
    -e 's/^Inst \([^ ]*\).*/\1|||/')
elif [ "$mgr" = dnf ]; then
  # <name>.<arch>  <new version>  <repo>
  list=$(dnf -q check-update 2>/dev/null | head -n 300 | awk 'NF>=3 && $1 ~ /\./ { print $1 "||" $2 "|" $3 }')
elif [ "$mgr" = yum ]; then
  list=$(yum -q check-update 2>/dev/null | head -n 300 | awk 'NF>=3 && $1 ~ /\./ { print $1 "||" $2 "|" $3 }')
fi
printf '%s\n' "$list" | awk -F'|' -v mgr="$mgr" -v reboot="$reboot" -v age="$age" -v agenote="$agenote" -v referr="$refresherror" '
function clean(s) { gsub(/["\\]/, "", s); return s }
NF >= 4 && $1 != "" {
  n++
  sec = ($4 ~ /[Ss]ecurity/)
  if (sec) s++
  if (n <= 200) {
    item = sprintf("{\"name\":\"%s\",\"current_version\":\"%s\",\"new_version\":\"%s\",\"is_security\":%s}", clean($1), clean($2), clean($3), sec ? "true" : "false")
    items = items (items == "" ? "" : ",") item
  }
}
END {
  supported = (mgr != "none")
  extra = ""
  if (!supported) extra = extra ",\"note\":\"No supported package manager was found (apt, dnf or yum).\""
  if (referr != "") extra = extra ",\"refreshError\":\"" clean(referr) "\""
  if (age != "") extra = extra sprintf(",\"listAgeHours\":%d", age + 0)
  if (agenote != "") extra = extra ",\"listAgeNote\":\"" clean(agenote) "\""
  printf "{\"manager\":\"%s\",\"updatesAvailable\":%d,\"securityUpdates\":%d,\"rebootRequired\":%s,\"supported\":%s%s,\"packages\":[%s]}\n", mgr, n + 0, s + 0, reboot, supported ? "true" : "false", extra, items
}'
