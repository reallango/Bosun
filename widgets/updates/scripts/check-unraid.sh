#!/bin/sh
# OS Update Check (Unraid): asks Unraid's own release endpoint for a newer OS release and prints the result as JSON.
# Read-only: it never installs, never changes the branch and never calls the plugin manager's check (which downloads).
# Only the branch and the running version are sent to releases.unraid.net; no licence id or host identifier.
VERSION_FILE=${BOSUN_UNRAID_VERSION_FILE:-/etc/unraid-version}
README=${BOSUN_UNRAID_README:-/usr/local/emhttp/plugins/unRAIDServer/README.md}
CHANGES=${BOSUN_UNRAID_CHANGES:-/boot/changes.txt}
PLG=${BOSUN_UNRAID_PLG:-/var/log/plugins/unRAIDServer.plg}
RELEASES=${BOSUN_UNRAID_RELEASES_URL:-https://releases.unraid.net/os}
PLUGIN=${BOSUN_UNRAID_PLUGIN_BIN:-plugin}

clean() { printf '%s' "$1" | tr -d '"\\' 2>/dev/null; }

fail() {
  printf '{"manager":"unraid","updatesAvailable":0,"securityUpdates":0,"rebootRequired":false,"supported":true,"error":"%s","packages":[]}\n' "$1"
  exit 0
}

# -1, 0 or 1 for version $1 against version $2 (numeric dot-separated parts).
vercmp() {
  awk -v a="$1" -v b="$2" 'BEGIN {
    n = split(a, x, "."); m = split(b, y, ".")
    max = (n > m ? n : m)
    for (i = 1; i <= max; i++) {
      p = (i <= n ? x[i] + 0 : 0); q = (i <= m ? y[i] + 0 : 0)
      if (p < q) { print -1; exit }
      if (p > q) { print 1; exit }
    }
    print 0
  }'
}

json_str() {
  printf '%s' "$1" | sed -n 's/.*"'"$2"'"[[:space:]]*:[[:space:]]*"\([^"]*\)".*/\1/p' | head -n 1
}

json_bool() {
  printf '%s' "$1" | sed -n 's/.*"'"$2"'"[[:space:]]*:[[:space:]]*\(true\|false\).*/\1/p' | head -n 1
}

[ -r "$VERSION_FILE" ] || fail "Could not read $VERSION_FILE"
version=$(sed -n -e 's/^version="\([^"]*\)".*/\1/p' -e 's/^version=\([^" ]*\).*/\1/p' "$VERSION_FILE" 2>/dev/null | head -n 1 | tr -d '\r')
[ -n "$version" ] || fail "Could not read $VERSION_FILE"

branch=''
if command -v "$PLUGIN" >/dev/null 2>&1; then
  branch=$("$PLUGIN" category "$PLG" 2>/dev/null | head -n 1 | tr -d '\r')
fi
case "$branch" in
  ''|*[!a-z]*) branch=stable ;;
esac

url="${RELEASES}?branch=${branch}&current_version=${version}"
if command -v curl >/dev/null 2>&1; then
  json=$(curl -fsS -m 20 "$url" 2>/dev/null)
else
  json=$(wget -T 20 -qO- "$url" 2>/dev/null)
fi
[ -n "$json" ] || fail "Could not reach releases.unraid.net"
flat=$(printf '%s' "$json" | tr -d '\r\n')

if command -v jq >/dev/null 2>&1; then
  printf '%s' "$flat" | jq -e 'type == "object" and has("isNewer")' >/dev/null 2>&1 || fail "Unexpected answer from releases.unraid.net"
  isnewer=$(printf '%s' "$flat" | jq -r 'if .isNewer == true then "true" else "false" end')
  latest=$(printf '%s' "$flat" | jq -r 'if (.version | type) == "string" then .version else "" end')
  eligible=$(printf '%s' "$flat" | jq -r 'if .isEligible == true then "true" else "false" end')
  changelog=$(printf '%s' "$flat" | jq -r 'if (.changelogPretty | type) == "string" then .changelogPretty else "" end')
else
  case "$flat" in *'"isNewer"'*) ;; *) fail "Unexpected answer from releases.unraid.net" ;; esac
  isnewer=$(json_bool "$flat" isNewer)
  [ -n "$isnewer" ] || fail "Unexpected answer from releases.unraid.net"
  latest=$(json_str "$flat" version)
  eligible=$(json_bool "$flat" isEligible)
  [ -n "$eligible" ] || eligible=false
  changelog=$(json_str "$flat" changelogPretty)
fi
case "$changelog" in
  https://*) ;;
  *) changelog='' ;;
esac
case "$changelog" in
  *[[:space:]]*) changelog='' ;;
esac

reboot=false
reason=''
marker=''
[ -r "$README" ] && marker=$(sed -n '1p' "$README" 2>/dev/null | tr -d '\r')
case "$marker" in
  '**REBOOT REQUIRED'*|'**DOWNGRADE'*)
    changes=''
    [ -r "$CHANGES" ] && changes=$(sed -n '1s/^# *[Vv]ersion *\([^ ]*\).*/\1/p' "$CHANGES" 2>/dev/null | head -n 1 | tr -d '\r')
    if [ -n "$changes" ]; then
      case "$(vercmp "$changes" "$version")" in
        1) reboot=true; reason=update ;;
        -1) reboot=true; reason=downgrade ;;
      esac
    fi ;;
esac

updates=0
packages=''
if [ "$isnewer" = true ]; then
  updates=1
  packages="{\"name\":\"Unraid OS\",\"current_version\":\"$(clean "$version")\",\"new_version\":\"$(clean "$latest")\",\"is_security\":false}"
fi

printf '{"manager":"unraid","updatesAvailable":%d,"securityUpdates":0,"rebootRequired":%s,"supported":true,"osVersion":"%s","latestVersion":"%s","branch":"%s","changelog":"%s","eligible":%s,"rebootReason":"%s","packages":[%s]}\n' \
  "$updates" "$reboot" "$(clean "$version")" "$(clean "$latest")" "$(clean "$branch")" "$(clean "$changelog")" "$eligible" "$reason" "$packages"
