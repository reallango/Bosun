#!/bin/sh
# OS Update Check (Unraid): installs the release the person confirmed by handing the work to Unraid's own plugin tool.
# It never downloads a release itself, never stops the array, never reboots and never rolls back. It checks, stages the
# plugin file, applies it once, then verifies the flash drive. The person restarts the server with Bosun's Restart now
# action, which finishes the update.

VERSION_FILE=${BOSUN_UNRAID_VERSION_FILE:-/etc/unraid-version}
README=${BOSUN_UNRAID_README:-/usr/local/emhttp/plugins/unRAIDServer/README.md}
CHANGES=${BOSUN_UNRAID_CHANGES:-/boot/changes.txt}
PLG=${BOSUN_UNRAID_PLG:-/var/log/plugins/unRAIDServer.plg}
RELEASES=${BOSUN_UNRAID_RELEASES_URL:-https://releases.unraid.net/os}
PLUGIN=${BOSUN_UNRAID_PLUGIN_BIN:-plugin}
VAR_INI=${BOSUN_UNRAID_VAR_INI:-/usr/local/emhttp/state/var.ini}
DISKS_INI=${BOSUN_UNRAID_DISKS_INI:-/usr/local/emhttp/state/disks.ini}
STAGED=${BOSUN_UNRAID_STAGED_PLG:-/tmp/plugins/unRAIDServer.plg}
BOOT=${BOSUN_UNRAID_BOOT:-/boot}
MOUNTS=${BOSUN_UNRAID_MOUNTS:-/proc/mounts}
DRY_RUN=${BOSUN_UNRAID_DRY_RUN:-0}

target=${BOSUN_PARAM_target:-}

fail() { printf 'ERROR: %s\n' "$1"; exit 0; }

# The value of `key="value"` (or `key=value`) in var.ini.
ini() {
  sed -n "s/^$1=//p" "$VAR_INI" 2>/dev/null | head -n 1 | sed 's/^"//; s/"$//' | tr -d '\r'
}

# An <!ENTITY key "value"> line, or a key="value" attribute (but not the XML declaration or an &entity; reference).
entity() {
  ent=$(sed -n 's/.*<!ENTITY[[:space:]][[:space:]]*'"$1"'[[:space:]][[:space:]]*"\([^"]*\)".*/\1/p' "$2" 2>/dev/null | head -n 1 | tr -d '\r')
  if [ -z "$ent" ]; then
    ent=$(sed -n -e '/^<?xml/!s/.*[[:space:]]'"$1"'="\([^"&][^"]*\)".*/\1/p' \
                   -e '/^<?xml/!s/.*[[:space:]]'"$1"'=\([^"[:space:]&][^"[:space:]]*\).*/\1/p' "$2" 2>/dev/null | head -n 1 | tr -d '\r')
  fi
  printf '%s' "$ent"
}

json_str() {
  printf '%s' "$1" | sed -n 's/.*"'"$2"'"[[:space:]]*:[[:space:]]*"\([^"]*\)".*/\1/p' | head -n 1
}

json_bool() {
  printf '%s' "$1" | sed -n 's/.*"'"$2"'"[[:space:]]*:[[:space:]]*\(true\|false\).*/\1/p' | head -n 1
}

# ---- A. Preflight (read-only) -------------------------------------------------------------------------------------

[ "$(id -u)" = 0 ] || fail "This action must run as root on the Unraid host"

[ -r "$VERSION_FILE" ] || fail "Could not read $VERSION_FILE; this does not look like an Unraid host"
version=$(sed -n -e 's/^version="\([^"]*\)".*/\1/p' -e 's/^version=\([^" ]*\).*/\1/p' "$VERSION_FILE" 2>/dev/null | head -n 1 | tr -d '\r')
[ -n "$version" ] || fail "Could not read the running Unraid version from $VERSION_FILE"

command -v "$PLUGIN" >/dev/null 2>&1 || fail "Unraid's plugin tool was not found; this does not look like an Unraid host"

case "$target" in
  ''|*[!0-9A-Za-z.-]*) fail "The target version is missing or invalid: '${target}'; run the update check again" ;;
esac
printf '%s' "$target" | grep -Eq '^[0-9]+\.[0-9]+\.[0-9]+([-.][0-9A-Za-z.]+)?$' \
  || fail "The target version is missing or invalid: '${target}'; run the update check again"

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
[ -n "$json" ] || fail "Could not reach releases.unraid.net; run the update check again"
flat=$(printf '%s' "$json" | tr -d '\r\n')

if command -v jq >/dev/null 2>&1; then
  printf '%s' "$flat" | jq -e 'type == "object" and has("isNewer")' >/dev/null 2>&1 || fail "Unexpected answer from releases.unraid.net; run the update check again"
  isnewer=$(printf '%s' "$flat" | jq -r 'if .isNewer == true then "true" else "false" end')
  latest=$(printf '%s' "$flat" | jq -r 'if (.version | type) == "string" then .version else "" end')
  eligible=$(printf '%s' "$flat" | jq -r 'if .isEligible == true then "true" else "false" end')
else
  case "$flat" in *'"isNewer"'*) ;; *) fail "Unexpected answer from releases.unraid.net; run the update check again" ;; esac
  isnewer=$(json_bool "$flat" isNewer)
  [ -n "$isnewer" ] || fail "Unexpected answer from releases.unraid.net; run the update check again"
  latest=$(json_str "$flat" version)
  eligible=$(json_bool "$flat" isEligible)
  [ -n "$eligible" ] || eligible=false
fi
[ -n "$latest" ] || latest=unknown
[ "$isnewer" = true ] || fail "The release endpoint no longer offers a newer release; run the update check again"
[ "$eligible" = true ] || fail "The licence does not cover Unraid $target; run the update check again"
[ "$latest" = "$target" ] || fail "The release endpoint now offers $latest, not $target; run the update check again"

marker=''
[ -r "$README" ] && marker=$(sed -n '1p' "$README" 2>/dev/null | tr -d '\r')
case "$marker" in
  '**REBOOT REQUIRED'*|'**DOWNGRADE'*)
    fail "A restart is already pending; restart the server before installing another release" ;;
esac

mdstate=$(ini mdState)
case "$mdstate" in
  STARTED|STOPPED) ;;
  *) fail "The array state is '${mdstate:-unknown}', not STARTED or STOPPED" ;;
esac
# mdNumDisabled/mdNumInvalid also count the empty parity slots, so an array with no parity always reads 2/2.
# Judge each configured disk from disks.ini instead: an empty slot (no device, no id) is fine, any other status but DISK_OK is not.
missing=$(ini mdNumMissing)
case "$missing" in
  ''|0) ;;
  *) fail "The array has mdNumMissing=$missing; repair the array before installing an update" ;;
esac
[ -r "$DISKS_INI" ] || fail "Could not read $DISKS_INI to check the array disks"
baddisk=$(awk '
  function flush() { if (name != "" && (type == "Data" || type == "Parity" || type == "Cache") && status != "DISK_OK" && !(device == "" && id == "")) print name "=" status }
  /^\[/ { flush(); name=""; type=""; status=""; device=""; id=""; next }
  /^name=/ { v=$0; sub(/^name="?/, "", v); sub(/"$/, "", v); name=v }
  /^type=/ { v=$0; sub(/^type="?/, "", v); sub(/"$/, "", v); type=v }
  /^status=/ { v=$0; sub(/^status="?/, "", v); sub(/"$/, "", v); status=v }
  /^device=/ { v=$0; sub(/^device="?/, "", v); sub(/"$/, "", v); device=v }
  /^id=/ { v=$0; sub(/^id="?/, "", v); sub(/"$/, "", v); id=v }
  END { flush() }
' "$DISKS_INI" 2>/dev/null | tr -d '\r' | head -n 3 | paste -sd' ' -)
[ -z "$baddisk" ] || fail "An array disk is not healthy ($baddisk); repair the array before installing an update"
resync=$(ini mdResync)
case "$resync" in
  ''|0) ;;
  *) fail "A parity operation is running (mdResync=$resync); wait for it to finish" ;;
esac
progress=$(ini fsProgress)
[ -z "$progress" ] || fail "A disk is being formatted or cleared (fsProgress=$progress); wait for it to finish"

if ! awk -v mp="$BOOT" '$2 == mp { n=split($4, o, ","); for (i=1; i<=n; i++) if (o[i]=="rw") ok=1 } END { exit ok?0:1 }' "$MOUNTS" 2>/dev/null; then
  fail "$BOOT is not mounted read-write; the USB flash drive must be writable"
fi
free=$(df -B1 "$BOOT" 2>/dev/null | awk 'NR==2 {print $4}')
case "$free" in
  ''|*[!0-9]*) fail "Could not read the free space on $BOOT" ;;
esac
[ "$free" -ge 3221225472 ] || fail "Only $free bytes are free on $BOOT; at least 3 GiB is needed"

if command -v pgrep >/dev/null 2>&1; then
  if pgrep -f 'dynamix.plugin.manager/scripts/plugin' >/dev/null 2>&1 || pgrep -f 'unzip .*unRAIDServer' >/dev/null 2>&1; then
    fail "Another Unraid plugin operation is running; wait for it to finish"
  fi
fi
[ ! -e "$BOOT/unRAIDServer" ] || fail "$BOOT/unRAIDServer exists from an interrupted update; remove it on Unraid before trying again"

echo "[step] Note: Docker containers and VMs stop when the server restarts; keep a recent flash backup"

# ---- B. Stage ------------------------------------------------------------------------------------------------------

echo "[step] Asking Unraid to fetch its plugin file"
stage_out=$("$PLUGIN" check unRAIDServer.plg 2>&1)
stage_rc=$?
printf '%s\n' "$stage_out" | while IFS= read -r line; do [ -n "$line" ] && printf '%s\n' "$line"; done
[ "$stage_rc" -eq 0 ] || fail "Unraid's plugin check failed (exit $stage_rc); nothing was installed"
[ -r "$STAGED" ] || fail "Unraid's plugin check did not stage $STAGED; nothing was installed"

plg_version=$(entity version "$STAGED")
plg_category=$(entity category "$STAGED")
[ -n "$plg_version" ] || fail "Unraid's plugin file at $STAGED does not name a version; nothing was installed"
[ "$plg_version" = "$target" ] || fail "Unraid's plugin file names $plg_version, not $target; nothing was installed"
[ "$plg_category" = "$branch" ] || fail "Unraid's plugin file is for the ${plg_category:-unknown} branch, not $branch; nothing was installed"

if [ "$DRY_RUN" = 1 ]; then
  echo "[step] Dry run: would run: $PLUGIN update unRAIDServer.plg $target"
  echo "DONE Dry run finished; nothing was installed."
  exit 0
fi

# ---- C. Apply ------------------------------------------------------------------------------------------------------

echo "[step] Installing Unraid $target with Unraid's plugin tool"
apply_out=$("$PLUGIN" update unRAIDServer.plg "$target" 2>&1)
apply_rc=$?
printf '%s\n' "$apply_out" | while IFS= read -r line; do [ -n "$line" ] && printf '%s\n' "$line"; done
last=$(printf '%s\n' "$apply_out" | tail -n 5 | tr '\n' ' ')
if [ "$apply_rc" -ne 0 ]; then
  fail "Unraid's plugin update failed (exit $apply_rc). Last output: $last Unraid's /boot/previous and the running system are unchanged unless the output above says otherwise."
fi
case "$apply_out" in
  *"Update successful"*) ;;
  *) fail "Unraid's plugin update did not report success. Last output: $last Unraid's /boot/previous and the running system are unchanged unless the output above says otherwise." ;;
esac

# ---- D. Verify (read-only) -----------------------------------------------------------------------------------------

echo "[step] Verifying the new release on the flash drive"
marker=''
[ -r "$README" ] && marker=$(sed -n '1p' "$README" 2>/dev/null | tr -d '\r')
case "$marker" in
  '**REBOOT REQUIRED'*) ;;
  *) fail "the update did not finish cleanly: the reboot marker is missing from $README. Do not reboot until this is checked on Unraid's Update OS page." ;;
esac

changes=''
[ -r "$CHANGES" ] && changes=$(sed -n '1s/^# *[Vv]ersion *\([^ ]*\).*/\1/p' "$CHANGES" 2>/dev/null | head -n 1 | tr -d '\r')
[ "$changes" = "$target" ] || fail "the update did not finish cleanly: $CHANGES names ${changes:-no version}, not $target. Do not reboot until this is checked on Unraid's Update OS page."

[ -e "$BOOT/previous/bzroot" ] || fail "the update did not finish cleanly: $BOOT/previous/bzroot is missing. Do not reboot until this is checked on Unraid's Update OS page."

found=0
bad=''
bad_why=''
for f in "$BOOT"/bz*.sha256; do
  [ -e "$f" ] || continue
  found=1
  name=${f##*/}
  file=${f%.sha256}
  if [ ! -f "$file" ]; then
    bad=$name
    bad_why="has no data file $file"
    break
  fi
  # Unraid writes only the bare hash and a newline, not the "hash  name" format sha256sum -c expects.
  expect=$(cat "$f" 2>/dev/null | cut -c1-64)
  actual=$(sha256sum "$file" 2>/dev/null | cut -c1-64)
  if [ -z "$actual" ]; then
    bad=$name
    bad_why='could not be read'
    break
  fi
  if [ "$expect" != "$actual" ]; then
    bad=$name
    bad_why="does not match $file"
    break
  fi
done
[ "$found" -eq 1 ] || fail "the update did not finish cleanly: no $BOOT/bz*.sha256 files were found. Do not reboot until this is checked on Unraid's Update OS page."
[ -z "$bad" ] || fail "the update did not finish cleanly: $bad $bad_why. Do not reboot until this is checked on Unraid's Update OS page."

echo "DONE Unraid $target is installed on the flash drive. Restart the server to finish; the running system is still $version."
exit 0
