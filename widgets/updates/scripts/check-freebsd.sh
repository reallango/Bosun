#!/bin/sh
# OS Update Check (FreeBSD): lists pending pkg(8) upgrades as JSON. Nothing is installed.
# Base-system updates (freebsd-update, pkgbase) are not covered; a kernel that is newer than the running one sets rebootRequired.
# Package names and versions never contain quotes or backslashes; any that did would have them removed.
have() { command -v "$1" >/dev/null 2>&1; }
elev=""
if [ "$(id -u)" = 0 ]; then elev="env"
elif have sudo && sudo -n true >/dev/null 2>&1; then elev="sudo -n"
elif have doas && doas -n true >/dev/null 2>&1; then elev="doas -n"
fi
# Refresh the package catalogue when the account may (an old catalogue would hide new versions); a failure is ignored.
[ -n "$elev" ] && $elev pkg update -q >/dev/null 2>&1
reboot=false
running=$(uname -r)
installed=$(freebsd-version -k 2>/dev/null)
[ -n "$installed" ] && [ "$installed" != "$running" ] && reboot=true
vuln=$(pkg audit -q 2>/dev/null | tr '\n' ' ')
mgr=none
list=""
if have pkg; then
  mgr=pkg
  # "\tname: old -> new [repo]" (upgrade), "\tname: old -> new [repo]" (reinstall: same names) or "\tname: new [repo]" (new dependency)
  list=$(pkg upgrade -n 2>/dev/null | awk '
    /^Installed packages to be UPGRADED:/ { mode = 1; next }
    /^New packages to be INSTALLED:/ { mode = 2; next }
    /^Installed packages to be REINSTALLED:/ { mode = 1; next }
    /^[A-Za-z]/ { mode = 0; next }
    mode && /^\t/ {
      line = $0; sub(/^\t/, "", line)
      name = line; sub(/:.*/, "", name)
      rest = line; sub(/^[^:]*: /, "", rest)
      cur = ""; new = ""
      if (rest ~ / -> /) { cur = rest; sub(/ -> .*/, "", cur); new = rest; sub(/^.* -> /, "", new) } else { new = rest }
      sub(/ \[.*/, "", new); sub(/ \[.*/, "", cur); sub(/ .*/, "", new)
      print name "|" cur "|" new "|"
    }' | head -n 300)
fi
printf '%s\n' "$list" | awk -F'|' -v mgr="$mgr" -v reboot="$reboot" -v vuln=" $vuln" '
function clean(s) { gsub(/["\\]/, "", s); return s }
NF >= 4 && $1 != "" {
  n++
  sec = (index(vuln, " " $1 "-" ($2 != "" ? $2 : "") " ") > 0 && $2 != "")
  if (sec) s++
  if (n <= 200) {
    item = sprintf("{\"name\":\"%s\",\"current_version\":\"%s\",\"new_version\":\"%s\",\"is_security\":%s}", clean($1), clean($2), clean($3), sec ? "true" : "false")
    items = items (items == "" ? "" : ",") item
  }
}
END { printf "{\"manager\":\"%s\",\"updatesAvailable\":%d,\"securityUpdates\":%d,\"rebootRequired\":%s,\"packages\":[%s]}\n", mgr, n + 0, s + 0, reboot, items }'
