# Virtual Machines (Linux): a download that survives the SSH session. A small worker script downloads to a .part file,
# verifies the SHA-256/SHA-512 and/or exact size, then moves it into place; the calling script follows its status file and
# prints PROGRESS lines. If the caller stops first (a long download), the worker keeps going and the file appears in the
# ISO list when it is verified. `S` is '' or 'sudo -n' (see lv_sudo). Included by download-iso.sh and fetch-image.sh.

# Sets S for the file system work a download needs (the default folders belong to root).
lv_sudo() {
  S=''
  [ "$(id -u 2>/dev/null)" = 0 ] && return 0
  if have sudo && sudo -n true 2>/dev/null; then S='sudo -n'; fi
}

# start_download URL CHECKSUM SIZE_BYTES DEST [ALGO] [GROUP:MODE]. ALGO is sha256 (default) or sha512; GROUP:MODE (such
# as users:0644) is applied to the finished file by the worker itself, so a detached download ends with the right
# owner even when the caller has gone. Sets DL_RC, DL_ERR, DL_LOG, DL_PART, DL_TMP and DL_PID.
start_download() {
  _url=$1; _sha=$2; _size=$3; _dest=$4; _algo=${5:-sha256}; _own=${6:-}
  _dir=$(dirname "$_dest")
  if [ ! -d "$_dir" ]; then
    [ -n "$S" ] || { printf 'ERROR: %s does not exist and this account cannot create it (passwordless sudo is needed)\n' "$_dir"; return 1; }
    $S mkdir -p "$_dir" || { printf 'ERROR: cannot create %s\n' "$_dir"; return 1; }
  fi
  if [ -z "$S" ] && [ ! -w "$_dir" ]; then
    printf 'ERROR: this account cannot write to %s (passwordless sudo is needed)\n' "$_dir"
    return 1
  fi
  DL_TMP=$(mktemp -d 2>/dev/null) || { printf 'ERROR: cannot create a temporary folder\n'; return 1; }
  DL_PART="$_dir/.$(basename "$_dest").part"
  DL_RC="$DL_TMP/rc"
  DL_ERR="$DL_TMP/err"
  DL_LOG="$DL_TMP/log"
  _worker="$DL_TMP/download.sh"
  cat > "$_worker" <<'EOF'
#!/bin/sh
part=$1; dest=$2; url=$3; sha=$4; size=$5; rcfile=$6; errfile=$7; algo=$8; own=$9
rm -f "$part"
if command -v curl >/dev/null 2>&1; then
  curl -L --fail --silent --show-error -o "$part" "$url" || { echo "curl could not download $url" > "$errfile"; echo 1 > "$rcfile"; exit 1; }
elif command -v wget >/dev/null 2>&1; then
  wget -q -O "$part" "$url" || { echo "wget could not download $url" > "$errfile"; echo 1 > "$rcfile"; exit 1; }
else
  echo "neither curl nor wget is installed on this host" > "$errfile"; echo 1 > "$rcfile"; exit 1
fi
if [ -n "$sha" ]; then
  case "$algo" in
    sha512)
      actual=$(sha512sum "$part" 2>/dev/null | cut -d' ' -f1)
      [ -n "$actual" ] || actual=$(shasum -a 512 "$part" 2>/dev/null | cut -d' ' -f1)
      label='SHA-512' ;;
    *)
      actual=$(sha256sum "$part" 2>/dev/null | cut -d' ' -f1)
      [ -n "$actual" ] || actual=$(shasum -a 256 "$part" 2>/dev/null | cut -d' ' -f1)
      label='SHA-256' ;;
  esac
  [ "$actual" = "$sha" ] || { echo "$label mismatch: expected $sha, got ${actual:-nothing}" > "$errfile"; rm -f "$part"; echo 2 > "$rcfile"; exit 2; }
fi
if [ -n "$size" ]; then
  actual=$(wc -c < "$part" 2>/dev/null | tr -d ' ')
  [ "$actual" = "$size" ] || { echo "size mismatch: expected $size bytes, got ${actual:-nothing}" > "$errfile"; rm -f "$part"; echo 3 > "$rcfile"; exit 3; }
fi
mv "$part" "$dest" || { echo "cannot move the download into place" > "$errfile"; echo 4 > "$rcfile"; exit 4; }
if [ -n "$own" ]; then
  chgrp "${own%%:*}" "$dest" 2>/dev/null
  chmod "${own#*:}" "$dest" 2>/dev/null
fi
echo 0 > "$rcfile"
EOF
  chmod 700 "$_worker"
  if [ -n "$S" ]; then
    nohup $S sh "$_worker" "$DL_PART" "$_dest" "$_url" "$_sha" "$_size" "$DL_RC" "$DL_ERR" "$_algo" "$_own" >"$DL_LOG" 2>&1 &
  else
    nohup sh "$_worker" "$DL_PART" "$_dest" "$_url" "$_sha" "$_size" "$DL_RC" "$DL_ERR" "$_algo" "$_own" >"$DL_LOG" 2>&1 &
  fi
  DL_PID=$!
  return 0
}

# Follow a started download for at most 45 seconds. Sets DL_DONE=0 when it finished (rc 0), 1 when it is still running,
# and 2 when it failed (the message is in DL_ERR).
follow_download() {
  DL_DONE=1
  _end=$(($(date +%s 2>/dev/null || printf 0) + 45))
  _last=-1
  while :; do
    if [ -f "$DL_RC" ]; then
      _rc=$(cat "$DL_RC" 2>/dev/null)
      [ "$_rc" = 0 ] && DL_DONE=0 || DL_DONE=2
      return 0
    fi
    [ "$(date +%s 2>/dev/null || printf 0)" -ge "$_end" ] && return 0
    if [ -f "$DL_PART" ]; then
      _sz=$(wc -c < "$DL_PART" 2>/dev/null | tr -d ' ')
      case "$_sz" in ''|*[!0-9]*) _sz=0 ;; esac
      if [ "$_sz" != "$_last" ]; then
        _last=$_sz
        printf 'PROGRESS %s/%s\n' "$_sz" "${1:-0}"
      fi
    fi
    sleep 2
  done
}
