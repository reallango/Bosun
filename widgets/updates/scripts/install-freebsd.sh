#!/bin/sh
# OS Update Check (FreeBSD): installs the pending pkg(8) upgrades with sudo or doas and reports progress in Bosun's output protocol.
# Needs passwordless sudo or doas for the account Bosun connects with (the service account has it). Base-system updates are not installed.
have() { command -v "$1" >/dev/null 2>&1; }
elev=""
if [ "$(id -u)" = 0 ]; then elev="env"
elif have sudo && sudo -n true >/dev/null 2>&1; then elev="sudo -n"
elif have doas && doas -n true >/dev/null 2>&1; then elev="doas -n"
fi
if [ -z "$elev" ]; then
  echo "ERROR: Passwordless sudo or doas is required for the SSH user"
  exit 0
fi
if ! have pkg; then
  echo "ERROR: pkg was not found on this host"
  exit 0
fi
echo "[step] Refreshing the package catalogue"
$elev pkg update -q >/dev/null 2>&1
echo "[step] Installing updates with pkg"
{ $elev env ASSUME_ALWAYS_YES=yes pkg upgrade -y 2>&1; echo "BOSUN_EXIT:$?"; } | {
  while IFS= read -r line; do
    case "$line" in
      "["[0-9]*"/"[0-9]*"] Upgrading "*|"["[0-9]*"/"[0-9]*"] Installing "*|"["[0-9]*"/"[0-9]*"] Reinstalling "*)
        # pkg prints one "[n/m] Verb ..." line per package for its own count; Fetching and Extracting lines are skipped.
        n=${line#\[}; n=${n%%/*}; m=${line#*/}; m=${m%%\]*}; echo "PROGRESS $n/$m" ;;
      BOSUN_EXIT:0)
        running=$(uname -r); installed=$(freebsd-version -k 2>/dev/null)
        if [ -n "$installed" ] && [ "$installed" != "$running" ]; then echo "DONE Updates installed. The server needs a restart."; else echo "DONE Updates installed"; fi ;;
      BOSUN_EXIT:*) echo "ERROR: Update failed (exit ${line#BOSUN_EXIT:})" ;;
    esac
  done
}
exit 0
