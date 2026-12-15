U={{shellAccount:shq}}; P={{privilegedAccount:shq}}; KEY={{publicKey:shq}}
# Unraid runs from RAM: /etc/passwd and every home under /home are rebuilt at each boot, so the account lives in RAM
# and its source of truth lives on the USB flash (/boot, vfat, root-only, no modes and no symlinks). /boot/config/go is
# Unraid's boot script; the BOSUN-ACCOUNTS block in it calls the restore script written below.
# Same outcome tokens and exit codes 11-14 as os/linux/provision/shell-account.sh; 15, 16 and 20 are new.
R=${BOSUN_ROOT:-}
ETC=$R/etc; BOOT=$R/boot; HOME_ROOT=$R/home
CONF=$BOOT/config/bosun; STATE=$CONF/shell-account
SSHD_CONFIG=$ETC/ssh/sshd_config; GO=$BOOT/config/go; RESTORE=$CONF/restore-accounts.sh
MARK_BEGIN='# BOSUN-ACCOUNTS-BEGIN'; MARK_END='# BOSUN-ACCOUNTS-END'
die() { echo "$2" >&2; exit "$1"; }

case "$U" in ''|*[!a-z0-9_-]*) die 20 "refusing to create an account with an unsafe name" ;; esac
mkdir -p "$CONF" "$STATE" || die 15 "could not create $STATE (is /boot writable?)"

if [ -s "$RESTORE" ]; then
  # The service-account step writes the same script with a branch for its own kind; reuse it instead of overwriting.
  BOSUN_ACCOUNTS_LIB=1; export BOSUN_ACCOUNTS_LIB
  . "$RESTORE" || die 15 "could not load $RESTORE"
else
cat > "$RESTORE" <<'BOSUN_RESTORE_EOF'
#!/bin/sh
# Bosun: rebuild the non-admin shell accounts recorded in /boot/config/bosun/shell-account on this Unraid host.
# /etc/passwd, /home and /etc/ssh/sshd_config are rebuilt at every boot, so this runs from the BOSUN-ACCOUNTS block
# in /boot/config/go after sshd is up. The provisioning script sources it (BOSUN_ACCOUNTS_LIB=1) so both paths run
# the same code. Safe to run twice; a missing piece is logged to /var/log/bosun-accounts.log and skipped, never fatal.
R=${BOSUN_ROOT:-}
ETC=$R/etc; BOOT=$R/boot; HOME_ROOT=$R/home
CONF=$BOOT/config/bosun; STATE=$CONF/shell-account
SSHD_CONFIG=$ETC/ssh/sshd_config; LOG=$R/var/log/bosun-accounts.log
ADMIN_GROUPS='sudo wheel admin docker lxd lxc libvirt disk root shadow'
SH_BEGIN='# BOSUN-SHELL-BEGIN'; SH_END='# BOSUN-SHELL-END'

bosun_log() {
  mkdir -p "$R/var/log" 2>/dev/null
  printf '%s %s\n' "$(date '+%Y-%m-%dT%H:%M:%S' 2>/dev/null)" "$*" >> "$LOG" 2>/dev/null
}

bosun_conf() { sed -n "s/^$2=//p" "$1" 2>/dev/null | head -n 1; }

bosun_uid_taken() { cut -d: -f3 "$ETC/passwd" 2>/dev/null | grep -qx -- "$1"; }

bosun_have_group() {
  if command -v getent >/dev/null 2>&1; then getent group "$1" >/dev/null 2>&1
  else grep -q "^$1:" "$ETC/group" 2>/dev/null; fi
}


# $5 is 1 for the shell account, which must never keep an admin-like group.
bosun_account_create() {
  _u=$1; _uid=$2; _grp=$3; _shl=$4; _strip=$5
  [ -n "$_shl" ] || _shl=/bin/sh
  [ -x "$_shl" ] || _shl=/bin/sh
  _home=$HOME_ROOT/$_u
  if id "$_u" >/dev/null 2>&1; then
    usermod -d "$_home" -s "$_shl" "$_u" >/dev/null 2>&1
  else
    set -- -M -d "$_home" -s "$_shl"
    if [ -n "$_uid" ] && ! bosun_uid_taken "$_uid"; then set -- -u "$_uid" "$@"; fi
    if [ -n "$_grp" ] && bosun_have_group "$_grp"; then set -- "$@" -g "$_grp"; fi
    useradd "$@" "$_u" || return 11
  fi
  if [ "$_strip" = 1 ]; then
    for _g in $ADMIN_GROUPS; do
      if bosun_have_group "$_g"; then gpasswd -d "$_u" "$_g" >/dev/null 2>&1; fi
    done
  fi
  usermod -p '*' "$_u" || return 12
  mkdir -p "$_home/.ssh" || return 13
  chmod 755 "$_home" 2>/dev/null
  chmod 700 "$_home/.ssh" 2>/dev/null
  _grp=$(id -gn "$_u" 2>/dev/null); [ -n "$_grp" ] || _grp=users
  chown "$_u":"$_grp" "$_home" "$_home/.ssh" 2>/dev/null || chown "$_u" "$_home" "$_home/.ssh" 2>/dev/null || return 14
  return 0
}

bosun_install_keys() {
  _u=$1; _state=$2; _home=$HOME_ROOT/$_u; _ak=$_home/.ssh/authorized_keys; _src=$_state/$_u.authorized_keys
  mkdir -p "$_home/.ssh" || return 14
  if [ -f "$_src" ]; then cat "$_src" > "$_ak" || return 14; else : > "$_ak" || return 14; fi
  chmod 700 "$_home/.ssh" 2>/dev/null
  chmod 600 "$_ak" 2>/dev/null
  _grp=$(id -gn "$_u" 2>/dev/null); [ -n "$_grp" ] || _grp=users
  chown "$_u":"$_grp" "$_home/.ssh" "$_ak" 2>/dev/null || chown "$_u" "$_home/.ssh" "$_ak" 2>/dev/null || return 14
  return 0
}

bosun_account_apply() {
  _u=$1; _c=$STATE/$_u.conf
  [ -f "$_c" ] || return 10
  bosun_account_create "$_u" "$(bosun_conf "$_c" uid)" "$(bosun_conf "$_c" group)" "$(bosun_conf "$_c" shell)" 1 || return $?
  bosun_install_keys "$_u" "$STATE" || return $?
  return 0
}

bosun_sshd_bin() {
  if [ -n "${BOSUN_SSHD_BIN:-}" ]; then echo "$BOSUN_SSHD_BIN"; return 0; fi
  command -v sshd 2>/dev/null || echo "$R/usr/sbin/sshd"
}

# Unraid's sshd_config ends with "Match Group root" and lists "AllowUsers root", so a new account cannot log in until
# it is named there. Only a file that already restricts logins gets the name added: adding AllowUsers to a host that
# has none would lock every other account out.
bosun_sshd_allow_user() {
  grep -qiE '^[[:space:]]*AllowUsers([[:space:]]|$)' "$SSHD_CONFIG" 2>/dev/null || return 0
  if awk -v u="$1" 'tolower($1)=="allowusers" { for (i=2;i<=NF;i++) if ($i==u) f=1 } END { exit !f }' "$SSHD_CONFIG"; then return 0; fi
  _t=$(mktemp) || return 1
  awk -v u="$1" 'tolower($1)=="allowusers" && !d { print $0 " " u; d=1; next } { print }' "$SSHD_CONFIG" > "$_t" || { rm -f "$_t"; return 1; }
  cat "$_t" > "$SSHD_CONFIG" || { rm -f "$_t"; return 1; }
  rm -f "$_t"
  return 0
}

# The Match block must be last in the file. The markers make the edit idempotent; a comment line is valid inside the
# block before it, so the markers can sit on either side of "Match User".
bosun_sshd_match_user() {
  _t=$(mktemp) || return 1
  awk -v b="$SH_BEGIN $1" -v e="$SH_END $1" '$0==b {s=1; next} s && $0==e {s=0; next} !s {print}' "$SSHD_CONFIG" > "$_t" || { rm -f "$_t"; return 1; }
  cat "$_t" > "$SSHD_CONFIG" || { rm -f "$_t"; return 1; }
  rm -f "$_t"
  if [ -s "$SSHD_CONFIG" ] && [ -n "$(tail -c 1 "$SSHD_CONFIG")" ]; then echo >> "$SSHD_CONFIG"; fi
  {
    printf '%s\n' "$SH_BEGIN $1"
    printf 'Match User %s\n' "$1"
    printf '    AllowTcpForwarding no\n'
    printf '    AllowAgentForwarding no\n'
    printf '    AllowStreamLocalForwarding no\n'
    printf '    X11Forwarding no\n'
    printf '    PermitTunnel no\n'
    printf '    GatewayPorts no\n'
    printf '%s\n' "$SH_END $1"
  } >> "$SSHD_CONFIG" || return 1
  return 0
}

bosun_sshd_snapshot() {
  BOSUN_SSHD_BAK=$(mktemp) || return 1
  cat "$SSHD_CONFIG" > "$BOSUN_SSHD_BAK" || return 1
  return 0
}

bosun_sshd_restore() {
  if [ -n "${BOSUN_SSHD_BAK:-}" ] && [ -f "$BOSUN_SSHD_BAK" ]; then cat "$BOSUN_SSHD_BAK" > "$SSHD_CONFIG"; fi
  rm -f "${BOSUN_SSHD_BAK:-}" 2>/dev/null
  BOSUN_SSHD_BAK=''
}

bosun_sshd_validate() {
  _s=$(bosun_sshd_bin)
  [ -x "$_s" ] || return 1
  "$_s" -t -f "$SSHD_CONFIG" >/dev/null 2>&1
}

bosun_sshd_reload() {
  if [ -n "${BOSUN_SSHD_RELOAD:-}" ]; then sh -c "$BOSUN_SSHD_RELOAD" >/dev/null 2>&1 && return 0; fi
  if [ -x "$ETC/rc.d/rc.sshd" ]; then "$ETC/rc.d/rc.sshd" reload >/dev/null 2>&1 && return 0; fi
  _p=$(cat "$R/var/run/sshd.pid" 2>/dev/null)
  if [ -n "$_p" ] && kill -HUP "$_p" >/dev/null 2>&1; then return 0; fi
  return 1
}

bosun_restore_main() {
  mkdir -p "$STATE" 2>/dev/null
  bosun_log "restore: start"
  _list=''
  for _c in "$STATE"/*.conf; do
    [ -f "$_c" ] || continue
    _u=$(bosun_conf "$_c" user)
    case "$_u" in ''|*[!a-z0-9_-]*) bosun_log "skip $_c: no usable user= line"; continue ;; esac
    if bosun_account_apply "$_u"; then _list="$_list $_u"; bosun_log "restored $_u"
    else bosun_log "could not restore $_u (code $?)"; fi
  done
  if [ -z "$_list" ]; then bosun_log "restore: no accounts"; return 0; fi
  if [ ! -f "$SSHD_CONFIG" ]; then bosun_log "sshd: $SSHD_CONFIG not found"; return 0; fi
  if ! bosun_sshd_snapshot; then bosun_log "sshd: could not save sshd_config, left unchanged"; return 0; fi
  for _u in $_list; do
    bosun_sshd_allow_user "$_u" || bosun_log "sshd: could not add $_u to AllowUsers"
    bosun_sshd_match_user "$_u" || bosun_log "sshd: could not add the Match block for $_u"
  done
  if bosun_sshd_validate; then
    bosun_sshd_reload || bosun_log "sshd: reload failed (the configuration is valid)"
    bosun_log "sshd: configuration accepted"
  else
    bosun_sshd_restore
    bosun_log "sshd: -t rejected the edit, sshd_config restored"
  fi
  bosun_log "restore: done"
  return 0
}

if [ "${BOSUN_ACCOUNTS_LIB:-}" != "1" ]; then bosun_restore_main; fi
BOSUN_RESTORE_EOF
[ -s "$RESTORE" ] || die 15 "could not write $RESTORE (is /boot writable?)"
chmod 755 "$RESTORE" 2>/dev/null
BOSUN_ACCOUNTS_LIB=1; export BOSUN_ACCOUNTS_LIB
. "$RESTORE" || die 15 "could not load $RESTORE"
fi

bosun_pick_uid() {
  _u=1001
  while [ "$_u" -le 60000 ]; do
    if ! bosun_uid_taken "$_u" && ! grep -qxs "uid=$_u" "$STATE"/*.conf "$CONF/service-account"/*.conf 2>/dev/null; then echo "$_u"; return 0; fi
    _u=$((_u + 1))
  done
  return 1
}

sh_path=${BOSUN_ACCOUNT_SHELL:-}
if [ -z "$sh_path" ]; then sh_path=/bin/sh; [ -x /bin/bash ] && sh_path=/bin/bash; fi
uid=$(id -u "$U" 2>/dev/null)
if [ -z "$uid" ]; then
  uid=$(bosun_conf "$STATE/$U.conf" uid)
  if [ -n "$uid" ] && bosun_uid_taken "$uid"; then uid=''; fi
fi
if [ -z "$uid" ]; then uid=$(bosun_pick_uid) || die 11 "no free user id for $U"; fi
grp=$(id -gn "$U" 2>/dev/null)
if [ -z "$grp" ]; then if bosun_have_group users; then grp=users; else grp=$U; fi; fi

tmp=$(mktemp) || die 15 "could not write a temporary file"
printf 'user=%s\nuid=%s\ngroup=%s\nshell=%s\n' "$U" "$uid" "$grp" "$sh_path" > "$tmp" || { rm -f "$tmp"; die 15 "could not record $U"; }
chmod 600 "$tmp" 2>/dev/null
cat "$tmp" > "$STATE/$U.conf" || { rm -f "$tmp"; die 15 "could not record $U in $STATE"; }
rm -f "$tmp"
chmod 600 "$STATE/$U.conf" 2>/dev/null

# A missing go file means Unraid's own boot script is gone; writing one would replace it and could stop the webgui.
[ -f "$GO" ] || die 16 "$GO not found, so the account could not be made to survive a reboot"
if [ ! -f "$CONF/go.orig" ]; then cp -p "$GO" "$CONF/go.orig" || die 16 "could not back up $GO to $CONF/go.orig"; fi
t1=$(mktemp) || die 16 "could not write a temporary file"
t2=$(mktemp) || { rm -f "$t1"; die 16 "could not write a temporary file"; }
awk -v b="$MARK_BEGIN" -v e="$MARK_END" '$0==b {s=1; next} s && $0==e {s=0; next} !s {print}' "$GO" > "$t1" || { rm -f "$t1" "$t2"; die 16 "could not read $GO"; }
pos=$(awk '/emhttp/ {n=NR} END {print n+0}' "$t1")
write_block() {
  printf '%s\n' "$MARK_BEGIN"
  printf '%s\n' '# Recreate the Bosun accounts recorded in /boot/config/bosun (shell-account and service-account).'
  printf '%s\n' 'if [ -f /boot/config/bosun/restore-accounts.sh ]; then /bin/sh /boot/config/bosun/restore-accounts.sh >/dev/null 2>&1; fi'
  printf '%s\n' "$MARK_END"
}
{
  if [ "$pos" -gt 0 ]; then
    if [ "$pos" -gt 1 ]; then head -n $((pos - 1)) "$t1"; fi
    write_block
    tail -n +"$pos" "$t1"
  else
    cat "$t1"
    write_block
  fi
} > "$t2" || { rm -f "$t1" "$t2"; die 16 "could not build $GO"; }
cat "$t2" > "$GO" || { rm -f "$t1" "$t2"; die 16 "could not write $GO"; }
rm -f "$t1" "$t2"

rc=0; bosun_account_create "$U" "$uid" "$grp" "$sh_path" 1 || rc=$?
case "$rc" in
  0) : ;;
  11) die 11 "useradd failed for $U" ;;
  12) die 12 "could not set the password of $U to '*'" ;;
  13) die 13 "could not create $HOME_ROOT/$U in RAM" ;;
  14) die 14 "could not prepare $HOME_ROOT/$U/.ssh" ;;
  *) die 11 "could not create $U (code $rc)" ;;
esac
home=$HOME_ROOT/$U; d=$home/.ssh; ak=$d/authorized_keys
{{#replaceKeys}}printf '%s\n' "$KEY" > "$ak" || die 14 "could not write $ak"{{/replaceKeys}}{{^replaceKeys}}touch "$ak" || die 14 "could not create $ak"; grep -qxF -- "$KEY" "$ak" || printf '%s\n' "$KEY" >> "$ak" || die 14 "could not add the key to $ak"{{/replaceKeys}}
chmod 700 "$d" 2>/dev/null; chmod 600 "$ak" 2>/dev/null
kg=$(id -gn "$U" 2>/dev/null); [ -n "$kg" ] || kg=$grp
chown "$U":"$kg" "$d" "$ak" 2>/dev/null || chown "$U" "$d" "$ak" 2>/dev/null || die 14 "could not set the owner of $ak"
cat "$ak" > "$STATE/$U.authorized_keys" || die 15 "could not record the key of $U in $STATE"
chmod 600 "$STATE/$U.authorized_keys" 2>/dev/null
ph=$(getent passwd "$P" 2>/dev/null | cut -d: -f6); [ -n "$ph" ] && [ -d "$R$ph" ] && chmod go-rwx "$R$ph" 2>/dev/null

if [ ! -f "$SSHD_CONFIG" ]; then
  echo "no sshd_config at $SSHD_CONFIG; left unchanged" >&2; echo BOSUN_SSHD_UNCHANGED
elif bosun_sshd_snapshot && bosun_sshd_allow_user "$U" && bosun_sshd_match_user "$U"; then
  if bosun_sshd_validate; then
    rm -f "$BOSUN_SSHD_BAK"; BOSUN_SSHD_BAK=''
    bosun_sshd_reload
    echo BOSUN_SSHD_RESTRICTED
  else
    bosun_sshd_restore; echo BOSUN_SSHD_UNCHANGED
  fi
else
  bosun_sshd_restore; echo BOSUN_SSHD_UNCHANGED
fi
echo BOSUN_UNRAID_PERSISTED
echo BOSUN_SHELL_OK
