#!/bin/sh
# Bosun on Unraid: remove a non-admin shell account created by os/unraid/provision/shell-account.sh.
#
# NOT wired into os.json: Bosun has no provisioning step that deletes a shell account (keyPrune and keyRemove only
# retire the privileged account's keys, and clearing a server's shell_user leaves the account on the host). Run this
# by hand, as root, with the account name:
#
#   sh shell-account-remove.sh bosun-user
#
# It undoes everything the provisioning step did: the AllowUsers entry, the Match block, the RAM account and home,
# the record under /boot/config/bosun/shell-account, and (when it was the last account) the boot hook in
# /boot/config/go. /boot/config/bosun/go.orig is left alone. sshd_config is validated and rolled back on failure.
# Prints BOSUN_SHELL_REMOVED or BOSUN_SHELL_ABSENT. Exit codes: 20 unsafe name, 21 sshd_config not restored.
R=${BOSUN_ROOT:-}
ETC=$R/etc; BOOT=$R/boot; HOME_ROOT=$R/home
CONF=$BOOT/config/bosun; STATE=$CONF/shell-account
SSHD_CONFIG=$ETC/ssh/sshd_config; GO=$BOOT/config/go
MARK_BEGIN='# BOSUN-ACCOUNTS-BEGIN'; MARK_END='# BOSUN-ACCOUNTS-END'
SH_BEGIN='# BOSUN-SHELL-BEGIN'; SH_END='# BOSUN-SHELL-END'
U=${1:-${BOSUN_SHELL_ACCOUNT:-}}
die() { echo "$2" >&2; exit "$1"; }

case "$U" in ''|*[!a-z0-9_-]*) die 20 "usage: shell-account-remove.sh <account>" ;; esac
existed=0
[ -f "$STATE/$U.conf" ] && existed=1
id "$U" >/dev/null 2>&1 && existed=1

sshd_bin() { command -v sshd 2>/dev/null || echo "$R/usr/sbin/sshd"; }

sshd_remove_user() {
  [ -f "$SSHD_CONFIG" ] || return 0
  _t=$(mktemp) || return 1
  awk -v u="$U" -v b="$SH_BEGIN $U" -v e="$SH_END $U" '
    $0==b {skip=1; next}
    skip && $0==e {skip=0; next}
    skip {next}
    tolower($1)=="allowusers" {
      out=$1
      for (i=2;i<=NF;i++) if ($i!=u) out=out " " $i
      print out
      next
    }
    {print}
  ' "$SSHD_CONFIG" > "$_t" || { rm -f "$_t"; return 1; }
  cat "$_t" > "$SSHD_CONFIG" || { rm -f "$_t"; return 1; }
  rm -f "$_t"
  return 0
}

sshd_reload() {
  if [ -n "${BOSUN_SSHD_RELOAD:-}" ]; then sh -c "$BOSUN_SSHD_RELOAD" >/dev/null 2>&1 && return 0; fi
  if [ -x "$ETC/rc.d/rc.sshd" ]; then "$ETC/rc.d/rc.sshd" reload >/dev/null 2>&1 && return 0; fi
  _p=$(cat "$R/var/run/sshd.pid" 2>/dev/null)
  if [ -n "$_p" ] && kill -HUP "$_p" >/dev/null 2>&1; then return 0; fi
  return 1
}

if [ -f "$SSHD_CONFIG" ]; then
  bak=$(mktemp) || die 21 "could not write a temporary file"
  cat "$SSHD_CONFIG" > "$bak" || { rm -f "$bak"; die 21 "could not save $SSHD_CONFIG"; }
  if sshd_remove_user; then
    s=$(sshd_bin)
    if [ -x "$s" ] && ! "$s" -t -f "$SSHD_CONFIG" >/dev/null 2>&1; then
      cat "$bak" > "$SSHD_CONFIG"
      echo "sshd -t rejected the edit; sshd_config left unchanged" >&2
    else
      sshd_reload
    fi
  fi
  rm -f "$bak"
fi

if id "$U" >/dev/null 2>&1; then
  userdel -r "$U" >/dev/null 2>&1 || userdel "$U" >/dev/null 2>&1 || die 21 "could not delete the account $U"
  echo "deleted the account $U" >&2
fi
rm -rf "$HOME_ROOT/$U" 2>/dev/null
rm -f "$STATE/$U.conf" "$STATE/$U.authorized_keys"

remaining=$(ls "$STATE"/*.conf 2>/dev/null | wc -l)
if [ "$remaining" -eq 0 ] && [ -f "$GO" ]; then
  t1=$(mktemp) || die 21 "could not write a temporary file"
  awk -v b="$MARK_BEGIN" -v e="$MARK_END" '$0==b {s=1; next} s && $0==e {s=0; next} !s {print}' "$GO" > "$t1" || { rm -f "$t1"; die 21 "could not read $GO"; }
  cat "$t1" > "$GO" || { rm -f "$t1"; die 21 "could not write $GO"; }
  rm -f "$t1"
  rm -f "$CONF/restore-accounts.sh"
fi

if [ "$existed" = 1 ]; then echo BOSUN_SHELL_REMOVED; else echo BOSUN_SHELL_ABSENT; fi
