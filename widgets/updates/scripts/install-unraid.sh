#!/bin/sh
# OS Update Check (Unraid): installs the release the person confirmed through Unraid's own plugin tool.
# It prefers Unraid's own path: it checks, stages the plugin file and applies it once. When that staged file names
# another version (Limetech sometimes serves a stale pluginURL), it fetches the versioned plugin file the release list
# publishes for the confirmed version, checks its sha256 and applies it with the same tool. It never stops the array,
# never reboots and never rolls back. It verifies the flash drive afterwards. The person restarts the server with
# Bosun's Restart now action, which finishes the update.

VERSION_FILE=${BOSUN_UNRAID_VERSION_FILE:-/etc/unraid-version}
README=${BOSUN_UNRAID_README:-/usr/local/emhttp/plugins/unRAIDServer/README.md}
CHANGES=${BOSUN_UNRAID_CHANGES:-/boot/changes.txt}
PLG=${BOSUN_UNRAID_PLG:-/var/log/plugins/unRAIDServer.plg}
RELEASES=${BOSUN_UNRAID_RELEASES_URL:-https://releases.unraid.net/os}
RELEASES_JSON=${BOSUN_UNRAID_RELEASES_JSON_URL:-https://releases.unraid.net/json?includePublic=1}
PLUGIN=${BOSUN_UNRAID_PLUGIN_BIN:-plugin}
VAR_INI=${BOSUN_UNRAID_VAR_INI:-/usr/local/emhttp/state/var.ini}
DISKS_INI=${BOSUN_UNRAID_DISKS_INI:-/usr/local/emhttp/state/disks.ini}
STAGED=${BOSUN_UNRAID_STAGED_PLG:-/tmp/plugins/unRAIDServer.plg}
BOOT=${BOSUN_UNRAID_BOOT:-/boot}
MOUNTS=${BOSUN_UNRAID_MOUNTS:-/proc/mounts}
DRY_RUN=${BOSUN_UNRAID_DRY_RUN:-0}

target=${BOSUN_PARAM_target:-}
PLUGINS_DIR=${BOSUN_UNRAID_PLUGINS_DIR:-/boot/config/plugins}
FALLBACK_DIR=${BOSUN_UNRAID_FALLBACK_DIR:-}
plugins_before=''
plugins_snapshot=''

fail() {
  if [ -n "$plugins_snapshot" ]; then
    remove_stray_plugins
    plugins_snapshot=''
  fi
  printf 'ERROR: %s\n' "$1"; exit 0
}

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

# Each top-level object of the flattened release array, one per line. The array holds only flat objects.
release_entries() {
  printf '%s' "$1" | awk '
    BEGIN { d = 0; buf = "" }
    {
      n = length($0)
      for (i = 1; i <= n; i++) {
        c = substr($0, i, 1)
        if (c == "{") { d++; if (d == 1) buf = "{"; else buf = buf c; continue }
        if (d >= 1) buf = buf c
        if (c == "}") { if (d == 1) { print buf; buf = "" } d-- }
      }
    }'
}

# Only an https URL on Limetech's own hosts, with no userinfo or port, whose path ends in /unRAIDServer.plg.
valid_plugin_url() {
  case "$1" in https://*) ;; *) return 1 ;; esac
  rest=${1#https://}
  case "$rest" in *'#'*) return 1 ;; esac
  case "$rest" in
    */*) authority=${rest%%/*}; tail=${rest#*/} ;;
    *) return 1 ;;
  esac
  case "$authority" in
    releases.unraid.net|stable.dl.unraid.net) ;;
    *) return 1 ;;
  esac
  path=${tail%%\?*}
  case "$path" in
    */unRAIDServer.plg) ;;
    *) return 1 ;;
  esac
  return 0
}

# Runs Unraid's plugin tool once and judges its output the same way for both the staged and the fetched plugin file.
apply_plugin() {
  label=$1
  shift
  echo "[step] Installing Unraid $target with Unraid's plugin tool"
  apply_out=$("$PLUGIN" "$@" 2>&1)
  apply_rc=$?
  printf '%s\n' "$apply_out" | while IFS= read -r line; do [ -n "$line" ] && printf '%s\n' "$line"; done
  last=$(printf '%s\n' "$apply_out" | tail -n 5 | tr '\n' ' ')
  if [ "$apply_rc" -ne 0 ]; then
    fail "Unraid's $label failed (exit $apply_rc). Last output: $last Unraid's /boot/previous and the running system are unchanged unless the output above says otherwise."
  fi
  case "$apply_out" in
    *"Update successful"*) ;;
    *) fail "Unraid's $label did not report success. Last output: $last Unraid's /boot/previous and the running system are unchanged unless the output above says otherwise." ;;
  esac
}

# The .plg names currently in Unraid's plugin folder.
list_plgs() {
  [ -d "$PLUGINS_DIR" ] || return 0
  for f in "$PLUGINS_DIR"/*.plg; do
    [ -e "$f" ] && printf '%s\n' "${f##*/}"
  done | sort
}

# Unraid's plugin tool names a plugin after the file it installs. Remove any new file that is not unRAIDServer.plg,
# which is the only name rc.local clears at boot.
remove_stray_plugins() {
  [ -d "$PLUGINS_DIR" ] || return 0
  for f in "$PLUGINS_DIR"/*.plg; do
    [ -e "$f" ] || continue
    n=${f##*/}
    [ "$n" = unRAIDServer.plg ] && continue
    if printf '%s\n' "$plugins_before" | grep -Fxq "$n"; then continue; fi
    rm -f "$f" && echo "[step] Removed $f: Unraid registered the update under the wrong file name"
  done
}

cleanup_fallback() {
  if [ -n "$plugins_snapshot" ]; then remove_stray_plugins; fi
  case "$FALLBACK_DIR" in
    ''|/|/tmp) ;;
    *) rm -rf "$FALLBACK_DIR" ;;
  esac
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

# ---- B. Stage or fetch the plugin file -----------------------------------------------------------------------------

echo "[step] Asking Unraid to fetch its plugin file"
stage_out=$("$PLUGIN" check unRAIDServer.plg 2>&1)
stage_rc=$?
printf '%s\n' "$stage_out" | while IFS= read -r line; do [ -n "$line" ] && printf '%s\n' "$line"; done

plg_version=''
plg_category=''
if [ "$stage_rc" -eq 0 ] && [ -r "$STAGED" ]; then
  plg_version=$(entity version "$STAGED")
  plg_category=$(entity category "$STAGED")
fi

if [ -n "$plg_version" ] && [ "$plg_version" = "$target" ]; then
  [ "$plg_category" = "$branch" ] || fail "Unraid's plugin file is for the ${plg_category:-unknown} branch, not $branch; nothing was installed"

  if [ "$DRY_RUN" = 1 ]; then
    echo "[step] Dry run: would run: $PLUGIN update unRAIDServer.plg $target"
    echo "DONE Dry run finished; nothing was installed."
    exit 0
  fi

  apply_plugin "plugin update" update unRAIDServer.plg "$target"
else
  # Unraid's installed pluginURL is stale or self-pointing: use the versioned plugin file the release list publishes.
  stale=''
  if [ -n "$plg_version" ]; then
    stale="Unraid's plugin file names $plg_version, not $target; "
    echo "[step] Unraid's installed plugin file points at a stale URL (names $plg_version); using the versioned plugin file Limetech publishes for $target (sha256 checked)"
  else
    echo "[step] Unraid's plugin check did not stage a usable plugin file; using the versioned plugin file Limetech publishes for $target (sha256 checked)"
  fi

  echo "[step] Reading the Unraid release list"
  if command -v curl >/dev/null 2>&1; then
    releases_json=$(curl -fsS -m 20 "$RELEASES_JSON" 2>/dev/null)
  else
    releases_json=$(wget -T 20 -qO- "$RELEASES_JSON" 2>/dev/null)
  fi
  [ -n "$releases_json" ] || fail "${stale}nothing was installed (could not fetch the release list from releases.unraid.net)"

  releases_flat=$(printf '%s' "$releases_json" | tr -d '\r\n')
  entries=$(release_entries "$releases_flat")
  plugin_url=''
  plugin_sha=''
  found=''
  old_ifs=$IFS
  IFS='
'
  for entry in $entries; do
    v=$(json_str "$entry" version)
    [ "$v" = "$target" ] || continue
    pub=$(json_bool "$entry" public)
    if [ "$pub" = false ]; then continue; fi
    pubbed=$(json_bool "$entry" published)
    if [ "$pubbed" = false ]; then continue; fi
    plugin_url=$(json_str "$entry" plugin_url)
    plugin_sha=$(json_str "$entry" plugin_sha256)
    found=1
    break
  done
  IFS=$old_ifs

  [ -n "$found" ] || fail "${stale}nothing was installed (the release list does not offer Unraid $target)"
  [ -n "$plugin_url" ] || fail "${stale}nothing was installed (the release list has no plugin file for Unraid $target)"
  [ -n "$plugin_sha" ] || fail "${stale}nothing was installed (the release list has no plugin checksum for Unraid $target)"

  valid_plugin_url "$plugin_url" || fail "${stale}nothing was installed (the release list's plugin URL is not an https URL on releases.unraid.net)"
  case "$plugin_sha" in
    *[!0-9A-Fa-f]*) fail "${stale}nothing was installed (the release list's plugin checksum is not a sha256)" ;;
  esac
  [ "${#plugin_sha}" -eq 64 ] || fail "${stale}nothing was installed (the release list's plugin checksum is not a sha256)"

  # A private directory keeps the exact file name Unraid needs: it names the plugin after the file it installs.
  if [ -z "$FALLBACK_DIR" ]; then
    FALLBACK_DIR=$(mktemp -d /tmp/bosun-unraid-XXXXXX) || fail "${stale}nothing was installed (could not make a temporary directory)"
  else
    mkdir -p "$FALLBACK_DIR" || fail "${stale}nothing was installed (could not make $FALLBACK_DIR)"
  fi
  FALLBACK_PLG="$FALLBACK_DIR/unRAIDServer.plg"
  trap cleanup_fallback 0

  if [ "$DRY_RUN" = 1 ]; then
    echo "[step] Dry run: would run: $PLUGIN install $FALLBACK_PLG"
    echo "DONE Dry run finished; nothing was installed."
    exit 0
  fi

  echo "[step] Downloading the versioned plugin file from releases.unraid.net"
  command -v curl >/dev/null 2>&1 || fail "${stale}nothing was installed (curl is needed to download the versioned plugin file)"
  final=$(curl -fsSL -m 120 --proto-redir =https -o "$FALLBACK_PLG" -w '%{url_effective}' "$plugin_url" 2>/dev/null)
  dl_rc=$?
  [ "$dl_rc" -eq 0 ] || fail "${stale}nothing was installed (could not download the versioned plugin file)"
  valid_plugin_url "$final" || fail "${stale}nothing was installed (the plugin file redirected to an untrusted URL)"

  actual=$(sha256sum "$FALLBACK_PLG" 2>/dev/null | awk '{print $1}' | tr 'A-F' 'a-f')
  want=$(printf '%s' "$plugin_sha" | tr 'A-F' 'a-f')
  [ -n "$actual" ] || fail "${stale}nothing was installed (could not read the downloaded plugin file)"
  [ "$actual" = "$want" ] || fail "${stale}nothing was installed (the downloaded plugin file failed its sha256 check)"

  dl_version=$(entity version "$FALLBACK_PLG")
  dl_category=$(entity category "$FALLBACK_PLG")
  [ "$dl_version" = "$target" ] || fail "${stale}nothing was installed (the downloaded plugin file names ${dl_version:-no version}, not $target)"
  [ "$dl_category" = "$branch" ] || fail "${stale}nothing was installed (the downloaded plugin file is for the ${dl_category:-unknown} branch, not $branch)"

  plugins_before=$(list_plgs)
  plugins_snapshot=1
  apply_plugin "plugin install" install "$FALLBACK_PLG"
  remove_stray_plugins
  rm -rf "$FALLBACK_DIR"
  FALLBACK_DIR=''
  plugins_snapshot=''
fi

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
