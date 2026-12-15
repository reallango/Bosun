U={{account:shq}}; KEY={{publicKey:shq}}
# The service account is the same non-root account the other platforms use: passwordless sudo and the docker group,
# created in RAM like everything else on Unraid. This step is the last of the service-account actions, so it also
# saves the source of truth on the flash (/boot, vfat, root-only) and installs the boot hook that rebuilds the
# accounts after a reboot: /boot/config/bosun/restore-accounts.sh, called from the BOSUN-ACCOUNTS block of
# /boot/config/go. It runs after sshd is up, so the account is back before a session can start.
R=${BOSUN_ROOT:-}
CONF=$R/boot/config/bosun; STATE=$CONF/service-account
GO=$R/boot/config/go; RESTORE=$CONF/restore-accounts.sh
SSHD_CONFIG=$R/etc/ssh/sshd_config

home=$(getent passwd "$U" 2>/dev/null | cut -d: -f6)
[ -n "$home" ] || { echo "no home directory for $U" >&2; exit 1; }
d=$home/.ssh
# /root/.ssh is a symlink into /boot/config/ssh/root; write through it rather than replacing it.
if [ -L "$d" ]; then d=$(readlink -f "$d" 2>/dev/null); [ -n "$d" ] || { echo "$home/.ssh is a broken symlink" >&2; exit 1; }; fi
mkdir -p "$d" || exit 1
ak=$d/authorized_keys
touch "$ak" || exit 1
grep -qxF -- "$KEY" "$ak" || printf '%s\n' "$KEY" >> "$ak" || exit 1
chmod 700 "$d" 2>/dev/null; chmod 600 "$ak" 2>/dev/null
g=$(id -gn "$U" 2>/dev/null); [ -n "$g" ] || g=$U
chown "$U":"$g" "$d" "$ak" 2>/dev/null || chown "$U" "$d" "$ak" 2>/dev/null

mkdir -p "$STATE" || { echo "could not create $STATE (is /boot writable?)" >&2; exit 1; }
uid=$(id -u "$U" 2>/dev/null)
shell=$(getent passwd "$U" 2>/dev/null | cut -d: -f7)
groups=''
for grp in wheel docker; do
  if id -nG "$U" 2>/dev/null | tr ' ' '\n' | grep -qx -- "$grp"; then groups=${groups:+$groups,}$grp; fi
done
printf '%s\n' "$KEY" > "$STATE/$U.authorized_keys.tmp" && cat "$STATE/$U.authorized_keys.tmp" > "$STATE/$U.authorized_keys" || { rm -f "$STATE/$U.authorized_keys.tmp"; echo "could not save the key of $U to $STATE" >&2; exit 1; }
rm -f "$STATE/$U.authorized_keys.tmp"
chmod 600 "$STATE/$U.authorized_keys" 2>/dev/null
printf 'kind=service\nuser=%s\nuid=%s\ngroup=%s\nshell=%s\ngroups=%s\n' "$U" "$uid" "$g" "$shell" "$groups" > "$STATE/$U.conf.tmp" && cat "$STATE/$U.conf.tmp" > "$STATE/$U.conf" || { rm -f "$STATE/$U.conf.tmp"; echo "could not record $U in $STATE" >&2; exit 1; }
rm -f "$STATE/$U.conf.tmp"
chmod 600 "$STATE/$U.conf" 2>/dev/null

cat > "$RESTORE" <<'BOSUN_RESTORE_EOF'
#!/bin/sh
# Bosun: rebuild the accounts recorded in /boot/config/bosun on this Unraid host after a reboot.
#
# Unraid runs from RAM: /etc/passwd, /etc/group, /etc/sudoers.d, /home and /etc/ssh/sshd_config are rebuilt at every
# boot. The flash keeps the source of truth and this script, called from the BOSUN-ACCOUNTS block of
# /boot/config/go after sshd is up, recreates:
#   shell-account/<user>.conf    a non-admin shell account (kind absent or "shell")
#   service-account/<user>.conf  the non-root service account (kind=service), with <user>.authorized_keys and
#                                <user>.sudoers next to it
# The provisioning scripts source it (BOSUN_ACCOUNTS_LIB=1) so both paths run the same code. It is safe to run twice
# and nothing in it is fatal: a missing piece is logged to /var/log/bosun-accounts.log and skipped.
R=${BOSUN_ROOT:-}
ETC=$R/etc; BOOT=$R/boot; HOME_ROOT=$R/home
CONF=$BOOT/config/bosun
SHELL_STATE=$CONF/shell-account; SERVICE_STATE=$CONF/service-account
SSHD_CONFIG=$ETC/ssh/sshd_config; LOG=$R/var/log/bosun-accounts.log
GO=$BOOT/config/go
MARK_BEGIN='# BOSUN-ACCOUNTS-BEGIN'; MARK_END='# BOSUN-ACCOUNTS-END'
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

bosun_in_group() { id -nG "$1" 2>/dev/null | tr ' ' '\n' | grep -qx -- "$2"; }

# $5 is 1 for the shell account, which must never keep an admin-like group; the service account keeps them.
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
  _g=$(id -gn "$_u" 2>/dev/null); [ -n "$_g" ] || _g=users
  chown "$_u":"$_g" "$_home" "$_home/.ssh" 2>/dev/null || chown "$_u" "$_home" "$_home/.ssh" 2>/dev/null || return 14
  return 0
}

bosun_install_keys() {
  _u=$1; _state=$2; _home=$HOME_ROOT/$_u; _ak=$_home/.ssh/authorized_keys; _src=$_state/$_u.authorized_keys
  mkdir -p "$_home/.ssh" || return 14
  if [ -f "$_src" ]; then cat "$_src" > "$_ak" || return 14; else : > "$_ak" || return 14; fi
  chmod 700 "$_home/.ssh" 2>/dev/null
  chmod 600 "$_ak" 2>/dev/null
  _g=$(id -gn "$_u" 2>/dev/null); [ -n "$_g" ] || _g=users
  chown "$_u":"$_g" "$_home/.ssh" "$_ak" 2>/dev/null || chown "$_u" "$_home/.ssh" "$_ak" 2>/dev/null || return 14
  return 0
}

# /etc/sudoers.d is rebuilt at every boot, so the saved rule is reinstalled - but only when visudo accepts it.
bosun_install_sudoers() {
  _u=$1; _src=$SERVICE_STATE/$_u.sudoers
  [ -f "$_src" ] || return 0
  command -v visudo >/dev/null 2>&1 || return 1
  _t=$(mktemp) || return 1
  cat "$_src" > "$_t" || { rm -f "$_t"; return 1; }
  visudo -cf "$_t" >/dev/null 2>&1 || { rm -f "$_t"; return 1; }
  mkdir -p "$ETC/sudoers.d" || { rm -f "$_t"; return 1; }
  cp "$_t" "$ETC/sudoers.d/zz-bosun-$_u" && chmod 440 "$ETC/sudoers.d/zz-bosun-$_u" && chown root:root "$ETC/sudoers.d/zz-bosun-$_u" 2>/dev/null
  _rc=$?
  rm -f "$_t"
  return $_rc
}

bosun_sshd_bin() {
  if [ -n "${BOSUN_SSHD_BIN:-}" ]; then echo "$BOSUN_SSHD_BIN"; return 0; fi
  command -v sshd 2>/dev/null || echo "$R/usr/sbin/sshd"
}

# Unraid's sshd_config lists "AllowUsers root", so every account needs its name there. Only a file that already
# restricts logins is edited: adding AllowUsers to a host that has none could lock other accounts out.
bosun_sshd_allow_user() {
  if ! grep -qiE '^[[:space:]]*AllowUsers([[:space:]]|$)' "$SSHD_CONFIG" 2>/dev/null; then BOSUN_NO_ALLOWUSERS=1; return 0; fi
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

bosun_hook_block() {
  printf '%s\n' "$MARK_BEGIN"
  printf '%s\n' '# Recreate the Bosun accounts recorded in /boot/config/bosun (shell-account and service-account).'
  printf '%s\n' 'if [ -f /boot/config/bosun/restore-accounts.sh ]; then /bin/sh /boot/config/bosun/restore-accounts.sh >/dev/null 2>&1; fi'
  printf '%s\n' "$MARK_END"
}

# One marked block in /boot/config/go, before the final emhttp line, with a one-time backup of the original.
bosun_install_hook() {
  [ -f "$GO" ] || return 1
  [ -f "$CONF/go.orig" ] || cp -p "$GO" "$CONF/go.orig" || return 1
  _t1=$(mktemp) || return 1
  _t2=$(mktemp) || { rm -f "$_t1"; return 1; }
  awk -v b="$MARK_BEGIN" -v e="$MARK_END" '$0==b {s=1; next} s && $0==e {s=0; next} !s {print}' "$GO" > "$_t1" || { rm -f "$_t1" "$_t2"; return 1; }
  _pos=$(awk '/emhttp/ {n=NR} END {print n+0}' "$_t1")
  {
    if [ "$_pos" -gt 0 ]; then
      if [ "$_pos" -gt 1 ]; then head -n $((_pos - 1)) "$_t1"; fi
      bosun_hook_block
      tail -n +"$_pos" "$_t1"
    else
      cat "$_t1"
      bosun_hook_block
    fi
  } > "$_t2" || { rm -f "$_t1" "$_t2"; return 1; }
  cat "$_t2" > "$GO" || { rm -f "$_t1" "$_t2"; return 1; }
  rm -f "$_t1" "$_t2"
  return 0
}

# Prints "<kind> <user>" when the account is back, so the caller knows which names to add to sshd.
bosun_restore_account() {
  _c=$1
  _u=$(bosun_conf "$_c" user)
  case "$_u" in ''|*[!a-z0-9_-]*) bosun_log "skip $_c: no usable user= line"; return 1 ;; esac
  _kind=$(bosun_conf "$_c" kind); [ -n "$_kind" ] || _kind=shell
  _strip=0; [ "$_kind" = shell ] && _strip=1
  if ! bosun_account_create "$_u" "$(bosun_conf "$_c" uid)" "$(bosun_conf "$_c" group)" "$(bosun_conf "$_c" shell)" "$_strip"; then
    bosun_log "could not restore $_u (code $?)"; return 1
  fi
  _groups=$(bosun_conf "$_c" groups)
  if [ -n "$_groups" ]; then
    _ifs=$IFS; IFS=,
    for _g in $_groups; do
      if [ -n "$_g" ] && bosun_have_group "$_g"; then usermod -aG "$_g" "$_u" >/dev/null 2>&1; fi
    done
    IFS=$_ifs
  fi
  if [ "$_kind" = service ]; then
    if ! bosun_install_keys "$_u" "$SERVICE_STATE"; then bosun_log "could not install the key of $_u"; return 1; fi
    if [ -f "$SERVICE_STATE/$_u.sudoers" ]; then
      if bosun_install_sudoers "$_u"; then bosun_log "installed the sudo rule of $_u"
      else bosun_log "the sudo rule of $_u was NOT installed (visudo rejected it or visudo is missing)"; fi
    fi
  else
    if ! bosun_install_keys "$_u" "$SHELL_STATE"; then bosun_log "could not install the key of $_u"; return 1; fi
  fi
  echo "$_kind $_u"
  return 0
}

bosun_restore_main() {
  mkdir -p "$SHELL_STATE" "$SERVICE_STATE" 2>/dev/null
  bosun_log "restore: start"
  _restored=''
  for _c in "$SERVICE_STATE"/*.conf "$SHELL_STATE"/*.conf; do
    [ -f "$_c" ] || continue
    _line=$(bosun_restore_account "$_c")
    if [ -n "$_line" ]; then _restored="$_restored $_line"; bosun_log "restored $_line"; fi
  done
  if [ -z "$_restored" ]; then bosun_log "restore: no accounts"; return 0; fi
  if [ ! -f "$SSHD_CONFIG" ]; then bosun_log "sshd: $SSHD_CONFIG not found"; return 0; fi
  if ! bosun_sshd_snapshot; then bosun_log "sshd: could not save sshd_config, left unchanged"; return 0; fi
  BOSUN_NO_ALLOWUSERS=''
  for _c in "$SERVICE_STATE"/*.conf "$SHELL_STATE"/*.conf; do
    [ -f "$_c" ] || continue
    _u=$(bosun_conf "$_c" user); [ -n "$_u" ] || continue
    case " $_restored " in *" $_u "*) ;; *) continue ;; esac
    _kind=$(bosun_conf "$_c" kind); [ -n "$_kind" ] || _kind=shell
    bosun_sshd_allow_user "$_u" || bosun_log "sshd: could not add $_u to AllowUsers"
    if [ "$_kind" = shell ]; then
      bosun_sshd_match_user "$_u" || bosun_log "sshd: could not add the Match block for $_u"
    fi
  done
  if [ -n "$BOSUN_NO_ALLOWUSERS" ]; then
    bosun_sshd_restore
    bosun_log "sshd: no AllowUsers line, left unchanged"
    bosun_log "restore: done"
    return 0
  fi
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
[ -s "$RESTORE" ] || { echo "could not write $RESTORE (is /boot writable?)" >&2; exit 1; }
chmod 755 "$RESTORE" 2>/dev/null
BOSUN_ACCOUNTS_LIB=1; export BOSUN_ACCOUNTS_LIB
. "$RESTORE" || { echo "could not load $RESTORE" >&2; exit 1; }

# The key Bosun installed when this host was added as root is labelled "<host>-root". On Unraid it lives in /root/.ssh,
# a symlink into /boot/config/ssh/root, so it outlives the record Bosun keeps: the host keeps a root login long after
# the account is no longer used. Only that exact comment is removed, and only once sshd accepts the service account.
ROOT_LABEL={{hostname:shq}}
ROOT_LABEL="$ROOT_LABEL-root"
bosun_root_key_prune() {
  BOSUN_ROOT_REMOVED=0
  _rh=$(getent passwd root 2>/dev/null | cut -d: -f6)
  [ -n "$_rh" ] || return 0
  _rd=$_rh/.ssh
  if [ -L "$_rd" ]; then _rd=$(readlink -f "$_rd" 2>/dev/null); [ -n "$_rd" ] || return 0; fi
  _rak=$_rd/authorized_keys
  [ -f "$_rak" ] || return 0
  _t=$(mktemp) || return 1
  awk -v l="$ROOT_LABEL" 'NF >= 3 && $NF == l { next } { print }' "$_rak" > "$_t" || { rm -f "$_t"; return 1; }
  _before=$(grep -c . "$_rak"); _after=$(grep -c . "$_t")
  BOSUN_ROOT_REMOVED=$(( _before - _after ))
  if [ "$BOSUN_ROOT_REMOVED" -gt 0 ]; then
    if ! cp -p "$_rak" "$_rak.bosun-bak"; then rm -f "$_t"; BOSUN_ROOT_REMOVED=0; return 1; fi
    # Keep a missing final newline missing, and keep the file's trailing newline when it has one.
    if [ -n "$(tail -c 1 "$_rak" 2>/dev/null)" ]; then printf '%s' "$(cat "$_t")" > "$_rak" || { rm -f "$_t"; return 1; }
    else cat "$_t" > "$_rak" || { rm -f "$_t"; return 1; }; fi
  fi
  rm -f "$_t"
  return 0
}

if bosun_install_hook; then echo "BOSUN_UNRAID_PERSISTED=$CONF"; else echo "could not install the boot hook in $GO" >&2; echo "BOSUN_UNRAID_NO_HOOK=$GO"; fi

BOSUN_NO_ALLOWUSERS=''; BOSUN_SSHD_OK=0
if [ ! -f "$SSHD_CONFIG" ]; then
  echo "no sshd_config at $SSHD_CONFIG; left unchanged" >&2; echo BOSUN_SSHD_UNCHANGED
elif bosun_sshd_snapshot && bosun_sshd_allow_user "$U"; then
  if [ -n "$BOSUN_NO_ALLOWUSERS" ]; then
    bosun_sshd_restore; echo BOSUN_SSHD_UNCHANGED
  elif bosun_sshd_validate; then
    rm -f "$BOSUN_SSHD_BAK"; BOSUN_SSHD_BAK=''
    bosun_sshd_reload
    BOSUN_SSHD_OK=1
    echo BOSUN_SSHD_ADDED
  else
    bosun_sshd_restore; echo BOSUN_SSHD_UNCHANGED
  fi
else
  bosun_sshd_restore; echo BOSUN_SSHD_UNCHANGED
fi

if [ "$BOSUN_SSHD_OK" = 1 ]; then
  if bosun_root_key_prune; then
    echo "BOSUN_ROOT_KEYS=$BOSUN_ROOT_REMOVED"
    if [ "$BOSUN_ROOT_REMOVED" -gt 0 ]; then echo "BOSUN_REMOVED=$BOSUN_ROOT_REMOVED"; fi
  else
    echo BOSUN_ROOT_KEYS_FAILED
  fi
else
  echo BOSUN_ROOT_KEYS_DEFERRED
fi
echo "BOSUN_KEY_INSTALLED=$ak"
