#!/bin/sh
# Docker (Linux): creates and starts a container from the settings blob (one `key=value` per line, see docs/plans/docker-manager.md).
# The blob is data: every line is validated and becomes exactly one argument of `docker create` (nothing is ever run through a
# shell or eval). Risky options (privileged, host namespaces, extra capabilities, devices, host paths such as /etc or the Docker
# socket, host networking) are refused unless the parameter allow_risky is true.
# Parameters: settings (text), allow_risky (true/false).
unraid_adjust_settings
# >>> settings parser (the same text in container_create.sh and container_recreate.sh; a test compares them)
SETTINGS=$BOSUN_PARAM_settings
nl='
'
cr=$(printf '\r')
fail() { printf 'ERROR: %s\n' "$*"; exit 0; }
valid_name() { case "$1" in ''|[!a-zA-Z0-9]*|*[!a-zA-Z0-9_.-]*) return 1 ;; esac; [ "${#1}" -le 128 ]; }
valid_ref() { case "$1" in ''|[!a-zA-Z0-9]*|*[!a-zA-Z0-9._/:@-]*) return 1 ;; esac; [ "${#1}" -le 255 ]; }
is_num() { case "$1" in ''|*[!0-9]*) return 1 ;; esac; [ "${#1}" -le 9 ]; }
is_bytes() { case "$1" in ''|*[!0-9bkmgBKMG]*) return 1 ;; esac; _bd=${1%[bkmgBKMG]}; case "$_bd" in ''|*[!0-9]*) return 1 ;; esac; [ "${#_bd}" -le 18 ]; }
is_abs() { case "$1" in /*) ;; *) return 1 ;; esac; case "$1" in *[[:cntrl:]]*|*:*) return 1 ;; esac; return 0; }
valid_dur() { d1=${1%%[a-z]*}; d2=${1#"$d1"}; is_num "$d1" || return 1; case "$d2" in ns|us|ms|s|m|h) return 0 ;; esac; return 1; }
valid_portnum() { case "$1" in ''|*[!0-9-]*|-*|*-|*-*-*) return 1 ;; esac; [ "${#1}" -le 11 ]; }
RISKY=''
add_risk() { case "$RISKY" in *"$1"*) ;; *) RISKY="${RISKY:+$RISKY, }$1" ;; esac; }
# >>> risk classification (the same text in container_create.sh, container_recreate.sh, inspect.sh, stack_action.sh and
# stack_deploy.sh; a test compares them)
# Only an added capability outside Docker's default set is elevated, and only a security option that weakens isolation is.
# cap_add: ALL is every capability; cap_drop never is. An option this does not know stays elevated (the safe default).
cap_risky() {
  _cap=$(printf '%s' "$1" | tr '[:lower:]' '[:upper:]')
  case "$_cap" in CAP_*) _cap=${_cap#CAP_} ;; esac
  case "$_cap" in ALL) return 0 ;; esac
  for _capd in CHOWN DAC_OVERRIDE FSETID FOWNER MKNOD NET_RAW SETGID SETUID SETFCAP SETPCAP NET_BIND_SERVICE SYS_CHROOT KILL AUDIT_WRITE; do
    [ "$_cap" = "$_capd" ] && return 1
  done
  return 0
}
secopt_risky() {
  _so=$(printf '%s' "$1" | tr '[:upper:]' '[:lower:]')
  case "$_so" in
    *=*) _sok=${_so%%=*}; _sov=${_so#*=} ;;
    *:*) _sok=${_so%%:*}; _sov=${_so#*:} ;;
    *) _sok=$_so; _sov='' ;;
  esac
  case "$_sok" in
    seccomp) case "$_sov" in ''|default) return 1 ;; esac; return 0 ;;
    apparmor) case "$_sov" in unconfined) return 0 ;; esac; return 1 ;;
    label) case "$_sov" in disable) return 0 ;; esac; return 1 ;;
    systempaths) case "$_sov" in unconfined) return 0 ;; esac; return 1 ;;
    no-new-privileges) case "$_sov" in false|0|no) return 0 ;; esac; return 1 ;;
    *) return 0 ;;
  esac
}
# <<< risk classification
# Is this host path (after resolving . and .. in its text) a sensitive one, or inside one? The path arrives in the environment, never in the awk program.
sensitive() {
  P=$1 awk 'BEGIN {
    n = split(ENVIRON["P"], a, "/"); k = 0
    for (i = 1; i <= n; i++) { if (a[i] == "" || a[i] == ".") continue; if (a[i] == "..") { if (k > 0) k--; continue } k++; s[k] = a[i] }
    if (k == 0) exit 0
    p = ""; for (i = 1; i <= k; i++) p = p "/" s[i]
    b = tolower(s[k]); if (b ~ /(docker|containerd|crio|podman)\.sock$/) exit 0
    # The folder itself, anything inside it, or a folder that contains it (mounting /var exposes /var/run/docker.sock).
    n = split("/etc /root /proc /sys /dev /boot /usr /bin /sbin /lib /lib32 /lib64 /libx32 /run /var/run /var/lib/docker /var/lib/containerd /var/lib/kubelet /var/spool/cron", r, " ")
    for (i = 1; i <= n; i++) if (p == r[i] || index(p, r[i] "/") == 1 || index(r[i], p "/") == 1) exit 0
    # Home folders: /home, a whole /home/<user>, or anything hidden in one (.ssh, .bashrc, .config ...).
    if (s[1] == "home" && (k <= 2 || substr(s[3], 1, 1) == ".")) exit 0
    exit 1 }'
}
host_path_risk() {
  if sensitive "$1"; then add_risk "host path $1"; return 0; fi
  hp1=$(readlink -f -- "$1" 2>/dev/null)
  if [ -n "$hp1" ] && [ "$hp1" != "$1" ] && sensitive "$hp1"; then add_risk "host path $1 (is $hp1)"; fi
  return 0
}
# [hostip:]hostport:containerport[/tcp|udp]  (hostport may be empty for a random port; a lone containerport is accepted)
parse_port() {
  pp=$1; pproto=''; phip=''; php=''
  case "$pp" in */tcp|*/udp|*/sctp) pproto=/${pp##*/}; pp=${pp%/*} ;; esac
  case "$pp" in \[*\]:*) phip=${pp%%]:*}]; pp=${pp#*]:} ;; esac
  if [ -z "$phip" ]; then
    case "$pp" in *:*:*:*) return 1 ;; *:*:*) phip=${pp%%:*}; pp=${pp#*:} ;; esac
  else
    case "$pp" in *:*:*) return 1 ;; esac
  fi
  case "$pp" in *:*) php=${pp%%:*}; pcp=${pp#*:} ;; *) pcp=$pp ;; esac
  case "$phip" in
    '') ;;
    \[*\]) ph1=${phip#\[}; ph1=${ph1%\]}; case "$ph1" in ''|*[!0-9a-fA-F:]*) return 1 ;; esac ;;
    *[!0-9.]*|.*|*.|*..*) return 1 ;;
    *.*.*.*.*) return 1 ;;
    *.*.*.*) ;;
    *) return 1 ;;
  esac
  [ -z "$php" ] || valid_portnum "$php" || return 1
  valid_portnum "$pcp" || return 1
  if [ -n "$phip" ]; then PORTARG="$phip:$php:$pcp$pproto"
  elif [ -n "$php" ]; then PORTARG="$php:$pcp$pproto"
  else PORTARG="$pcp$pproto"; fi
  return 0
}
SEEN=' '
once() { case "$SEEN" in *" $1 "*) fail "$1 is given twice" ;; esac; SEEN="$SEEN$1 "; }
# >>> file identity (the same text in container_create.sh and container_recreate.sh; a test compares them)
# The identity keys are read before the other settings, so a plain env=PUID/PGID/UMASK can be dropped and a plain user can be
# refused when the identity sets it. `none` (the default) ignores every identity key: the container behaves as before.
ID_PRESET=''; ID_UID=''; ID_GID=''; ID_UMASK=''; ID_GROUPS=''; ID_MODE=''; ID_DROPPED=''; ID_ACTIVE=0; ID_USE_ENV=0; ID_USE_USER=0
ident_read() {
  # An explicit `none` ignores every identity key, even a stale value an old form left behind.
  _ip=$(printf '%s\n' "$SETTINGS" | sed -n 's/^identity_preset=//p' | head -n 1); _ip=${_ip%"$cr"}
  case "$_ip" in none) return 0 ;; esac
  _il=0
  while IFS= read -r _it; do
    _il=$((_il + 1))
    [ "$_il" -le 500 ] || return 0
    _it=${_it%"$cr"}
    case "$_it" in *=*) ;; *) continue ;; esac
    _ik=${_it%%=*}; _iv=${_it#*=}
    case "$_ik" in
      identity_preset) once identity_preset; [ -n "$_iv" ] || continue
        case "$_iv" in none|unraid|unraid-open|custom) ID_PRESET=$_iv ;; *) fail 'identity_preset: use none, unraid, unraid-open or custom' ;; esac ;;
      identity_uid) once identity_uid; [ -n "$_iv" ] || continue
        case "$_iv" in 0|00|000|0000|00000) fail "root cannot be a file identity; use the container's own settings if you really need root" ;; esac
        ident_id "$_iv" || fail 'identity_uid: use a number from 1 to 65535'
        ID_UID=$_iv ;;
      identity_gid) once identity_gid; [ -n "$_iv" ] || continue
        case "$_iv" in 0|00|000|0000|00000) fail "root cannot be a file identity; use the container's own settings if you really need root" ;; esac
        ident_id "$_iv" || fail 'identity_gid: use a number from 1 to 65535'
        ID_GID=$_iv ;;
      identity_umask) once identity_umask; [ -n "$_iv" ] || continue
        ident_umask "$_iv" || fail 'identity_umask: use 3 or 4 octal digits, such as 002'
        ID_UMASK=$_iv ;;
      identity_groups) once identity_groups; [ -n "$_iv" ] || continue
        _ir=$_iv
        while :; do
          case "$_ir" in *,*) _ig=${_ir%%,*}; _ir=${_ir#*,} ;; *) _ig=$_ir; _ir='' ;; esac
          ident_gid "$_ig" || fail 'identity_groups: use comma-separated numeric group ids (0 to 65535)'
          ID_GROUPS="${ID_GROUPS:+$ID_GROUPS,}$_ig"
          [ -n "$_ir" ] || break
        done ;;
      identity_mode) once identity_mode; [ -n "$_iv" ] || continue
        case "$_iv" in env|user|env+user|groups) ID_MODE=$_iv ;; *) fail 'identity_mode: use env, user, env+user or groups' ;; esac ;;
    esac
  done <<EOS
$SETTINGS
EOS
}
ident_read
ident_resolve() {
  [ -n "$ID_PRESET" ] || ID_PRESET=none
  case "$ID_PRESET" in
    none) ID_ACTIVE=0; return 0 ;;
    unraid|unraid-open)
      ident_preset "$ID_PRESET" || fail 'identity_preset: unknown preset'
      [ -z "$ID_UID" ] || fail 'identity_uid: only the custom preset uses the fields'
      [ -z "$ID_GID" ] || fail 'identity_gid: only the custom preset uses the fields'
      [ -z "$ID_UMASK" ] || fail 'identity_umask: only the custom preset uses the fields'
      ID_UID=$IP_UID; ID_GID=$IP_GID; ID_UMASK=$IP_UMASK ;;
  esac
  [ -n "$ID_MODE" ] || ID_MODE=env
  ID_ACTIVE=1; ID_USE_ENV=0; ID_USE_USER=0
  case "$ID_MODE" in
    env) ID_USE_ENV=1 ;;
    user) ID_USE_USER=1 ;;
    env+user) ID_USE_ENV=1; ID_USE_USER=1 ;;
    groups) ;;
  esac
  if [ "$ID_USE_ENV" -eq 1 ] || [ "$ID_USE_USER" -eq 1 ]; then
    [ -n "$ID_UID" ] || fail 'identity_uid: give the user id of the file identity (or use the groups mode)'
    [ -n "$ID_GID" ] || fail 'identity_gid: give the group id of the file identity (or use the groups mode)'
  fi
  if [ "$ID_MODE" = groups ] && [ -z "$ID_GID" ] && [ -z "$ID_GROUPS" ]; then
    fail 'identity_groups: the groups mode needs identity_gid or identity_groups'
  fi
}
ident_resolve
# <<< file identity
S_RESTART=''; S_NAME=''; S_IMAGE=''; S_NETWORK=''; S_SHM_SET=0; CMDL=''; EPREST=''; EPFIRST=''; EPN=0; EPCLEAR=0; lineno=0; OWN_VOL_NAMES=''
set --
while IFS= read -r line; do
  lineno=$((lineno + 1))
  [ "$lineno" -le 500 ] || fail 'the settings have too many lines (at most 500)'
  line=${line%"$cr"}
  case "$line" in ''|'#'*) continue ;; esac
  case "$line" in *[![:space:]]*) ;; *) continue ;; esac
  [ "${#line}" -le 1000 ] || fail "settings line $lineno is longer than 1000 characters"
  case "$line" in *=*) ;; *) fail "settings line $lineno has no '='" ;; esac
  k=${line%%=*}; v=${line#*=}
  case "$k" in
    name) once name; [ -n "$v" ] || continue
      valid_name "$v" || fail 'name: use letters, digits, _ . - only (at most 128 characters, starting with a letter or digit)'
      S_NAME=$v ;;
    image) once image; [ -n "$v" ] || continue
      valid_ref "$v" || fail 'image: not a valid image reference'
      S_IMAGE=$v ;;
    cmd) [ -z "$v" ] || CMDL="$CMDL+$v$nl" ;;
    entrypoint)
      if [ "$EPN" -eq 0 ]; then
        EPN=1; if [ -z "$v" ]; then EPCLEAR=1; else EPFIRST=$v; fi
      elif [ -n "$v" ]; then
        [ "$EPCLEAR" -eq 0 ] || fail 'entrypoint: an empty first line clears the entrypoint and cannot be followed by arguments'
        EPREST="$EPREST+$v$nl"
      fi ;;
    env) [ -n "$v" ] || continue
      case "$v" in *=*) ;; *) fail 'env: each entry needs the form KEY=value' ;; esac
      case "${v%%=*}" in ''|[!A-Za-z_]*|*[!A-Za-z0-9_.-]*) fail 'env: invalid variable name (letters, digits and _ only, not starting with a digit)' ;; esac
      case "${v%%=*}" in
        PUID) [ "$ID_USE_ENV" -eq 0 ] || { ID_DROPPED="${ID_DROPPED:+$ID_DROPPED, }PUID"; continue; } ;;
        PGID) [ "$ID_USE_ENV" -eq 0 ] || { ID_DROPPED="${ID_DROPPED:+$ID_DROPPED, }PGID"; continue; } ;;
        UMASK) [ "$ID_USE_ENV" -eq 0 ] || [ -z "$ID_UMASK" ] || { ID_DROPPED="${ID_DROPPED:+$ID_DROPPED, }UMASK"; continue; } ;;
      esac
      set -- "$@" "--env=$v" ;;
    port) [ -n "$v" ] || continue
      parse_port "$v" || fail 'port: use [hostip:]hostport:containerport[/tcp|udp]'
      set -- "$@" "--publish=$PORTARG" ;;
    volume) [ -n "$v" ] || continue
      case "$v" in *:*) ;; *) fail 'volume: use source:target[:ro]' ;; esac
      vsrc=${v%%:*}; vrest=${v#*:}; vdst=${vrest%%:*}; vmode=''
      case "$vrest" in *:*) vmode=${vrest#*:} ;; esac
      case "$vmode" in ''|ro|rw) ;; *) fail 'volume: the mode can only be ro or rw' ;; esac
      is_abs "$vdst" || fail 'volume: the target must be an absolute path'
      case "$vsrc" in
        /*) is_abs "$vsrc" || fail 'volume: invalid host path'
          [ "${BOSUN_OWN_PRINCIPAL-}" = '' ] || fail 'own mode creates named volumes only (no host bind mounts)'
          host_path_risk "$vsrc" ;;
        *) valid_name "$vsrc" || fail 'volume: the source must be a volume name or an absolute host path'
          case "$vsrc" in *[!A-Za-z0-9_.-]*) fail 'volume: invalid volume name' ;; esac
          OWN_VOL_NAMES="$OWN_VOL_NAMES$vsrc$own_nl" ;;
      esac
      set -- "$@" "--volume=$v" ;;
    tmpfs) [ -n "$v" ] || continue
      is_abs "${v%%:*}" || fail 'tmpfs: the target must be an absolute path'
      case "$v" in *:*) case "${v#*:}" in *[!A-Za-z0-9=,_.]*) fail 'tmpfs: invalid options' ;; esac ;; esac
      set -- "$@" "--tmpfs=$v" ;;
    label) [ -n "$v" ] || continue
      case "$v" in *=*) ;; *) fail 'label: use key=value' ;; esac
      case "${v%%=*}" in ''|[!A-Za-z0-9]*|*[!A-Za-z0-9_./-]*) fail 'label: invalid key' ;; esac
      case "${v%%=*}" in bosun.own.*) fail "label: the ${own_prefix}* prefix is reserved for Bosun" ;; esac
      set -- "$@" "--label=$v" ;;
    network) once network; [ -n "$v" ] || continue
      case "$v" in bridge|none) ;; host) add_risk 'host network' ;; *) valid_name "$v" || fail 'network: invalid network name' ;; esac
      S_NETWORK=$v; set -- "$@" "--network=$v" ;;
    network_alias) [ -n "$v" ] || continue
      valid_name "$v" || fail 'network_alias: invalid alias'
      set -- "$@" "--network-alias=$v" ;;
    restart) once restart; [ -n "$v" ] || continue
      case "$v" in no|always|unless-stopped|on-failure) ;; on-failure:*) is_num "${v#on-failure:}" || fail 'restart: invalid retry count' ;; *) fail 'restart: use no, always, unless-stopped, on-failure or on-failure:N' ;; esac
      S_RESTART=$v ;;
    hostname) once hostname; [ -n "$v" ] || continue
      valid_name "$v" || fail 'hostname: invalid host name'
      set -- "$@" "--hostname=$v" ;;
    user) once user; [ -n "$v" ] || continue
      [ "$ID_USE_USER" -eq 0 ] || fail 'user: the file identity already sets the user; remove one of them'
      case "$v" in *[!A-Za-z0-9_.:-]*) fail 'user: use a name or uid[:gid]' ;; esac
      set -- "$@" "--user=$v" ;;
    workdir) once workdir; [ -n "$v" ] || continue
      is_abs "$v" || fail 'workdir: must be an absolute path'
      set -- "$@" "--workdir=$v" ;;
    memory) once memory; [ -n "$v" ] || continue
      case "${v%[bkmgBKMG]}" in ''|*[!0-9]*) fail 'memory: use a number with an optional unit, e.g. 512m or 2g' ;; esac
      [ "${#v}" -le 12 ] || fail 'memory: the number is too long'
      case "$v" in *[!0-9]*) ;; *) v="${v}m" ;; esac
      set -- "$@" "--memory=$v" ;;
    cpus) once cpus; [ -n "$v" ] || continue
      case "$v" in
        *.*) is_num "${v%%.*}" && is_num "${v#*.}" || fail 'cpus: use a decimal number, e.g. 1.5' ;;
        *) is_num "$v" || fail 'cpus: use a decimal number, e.g. 1.5' ;;
      esac
      set -- "$@" "--cpus=$v" ;;
    shm_size) once shm_size; S_SHM_SET=1
      # An empty value means Docker's default (64 MB): no flag, and on a recreate the old value is not copied.
      [ -z "$v" ] || { is_bytes "$v" || fail 'shm_size: use a number with an optional unit, e.g. 512m or 2g'; set -- "$@" "--shm-size=$v"; } ;;
    dns) [ -n "$v" ] || continue
      case "$v" in *[!0-9A-Fa-f:.]*) fail 'dns: use an IP address' ;; esac
      set -- "$@" "--dns=$v" ;;
    add_host) [ -n "$v" ] || continue
      case "$v" in *:*) ;; *) fail 'add_host: use host:ip' ;; esac
      case "$v" in *[!A-Za-z0-9._:-]*) fail 'add_host: use host:ip' ;; esac
      set -- "$@" "--add-host=$v" ;;
    log_driver) once log_driver; [ -n "$v" ] || continue
      case "$v" in *[!A-Za-z0-9_.-]*) fail 'log_driver: invalid driver name' ;; esac
      set -- "$@" "--log-driver=$v" ;;
    log_opt) [ -n "$v" ] || continue
      case "$v" in *=*) ;; *) fail 'log_opt: use key=value' ;; esac
      case "${v%%=*}" in ''|*[!A-Za-z0-9_.-]*) fail 'log_opt: invalid key' ;; esac
      set -- "$@" "--log-opt=$v" ;;
    stop_signal) once stop_signal; [ -n "$v" ] || continue
      case "$v" in *[!A-Za-z0-9]*) fail 'stop_signal: use a signal name or number' ;; esac
      set -- "$@" "--stop-signal=$v" ;;
    stop_timeout) once stop_timeout; [ -n "$v" ] || continue
      is_num "$v" || fail 'stop_timeout: use a number of seconds'
      set -- "$@" "--stop-timeout=$v" ;;
    tty|interactive|init|read_only|privileged) once "$k"
      case "$v" in
        true) case "$k" in
            tty) set -- "$@" --tty ;;
            interactive) set -- "$@" --interactive ;;
            init) set -- "$@" --init ;;
            read_only) set -- "$@" --read-only ;;
            privileged) set -- "$@" --privileged; add_risk privileged ;;
          esac ;;
        false|'') ;;
        *) fail "$k: use true or false" ;;
      esac ;;
    health_cmd) once health_cmd; [ -n "$v" ] || continue
      set -- "$@" "--health-cmd=$v" ;;
    health_interval|health_timeout) once "$k"; [ -n "$v" ] || continue
      valid_dur "$v" || fail "$k: use a duration such as 30s or 1m"
      set -- "$@" "--health-${k#health_}=$v" ;;
    health_retries) once health_retries; [ -n "$v" ] || continue
      is_num "$v" || fail 'health_retries: use a number'
      set -- "$@" "--health-retries=$v" ;;
    pid|ipc) once "$k"
      case "$v" in
        host) set -- "$@" "--$k=host"; if [ "$k" = pid ]; then add_risk 'host PID namespace'; else add_risk 'host IPC namespace'; fi ;;
        '') ;;
        *) fail "$k: only host is supported" ;;
      esac ;;
    group_add) [ -n "$v" ] || continue
      ident_group_valid "$v" || fail 'group_add: use a numeric group id or a group name'
      if ident_group_risky "$v"; then add_risk "group $v"; fi
      set -- "$@" "--group-add=$v" ;;
    cap_add) [ -n "$v" ] || continue
      case "$v" in *[!A-Za-z_]*) fail 'cap_add: invalid capability name' ;; esac
      if cap_risky "$v"; then add_risk "capability $v"; fi; set -- "$@" "--cap-add=$v" ;;
    cap_drop) [ -n "$v" ] || continue
      case "$v" in *[!A-Za-z_]*) fail 'cap_drop: invalid capability name' ;; esac
      set -- "$@" "--cap-drop=$v" ;;
    device) [ -n "$v" ] || continue
      case "$v" in /dev/*) ;; *) fail 'device: must start with /dev/' ;; esac
      case "$v" in *[!A-Za-z0-9_./:-]*|*..*) fail 'device: invalid device path' ;; esac
      add_risk "device $v"; set -- "$@" "--device=$v" ;;
    security_opt) [ -n "$v" ] || continue
      case "$v" in *[!A-Za-z0-9_.:=/,@-]*) fail 'security_opt: invalid option' ;; esac
      if secopt_risky "$v"; then add_risk "security option $v"; fi; set -- "$@" "--security-opt=$v" ;;
    sysctl) [ -n "$v" ] || continue
      case "$v" in *=*) ;; *) fail 'sysctl: use key=value' ;; esac
      case "${v%%=*}" in ''|*[!A-Za-z0-9_.]*) fail 'sysctl: invalid key' ;; esac
      case "${v#*=}" in *[[:cntrl:]]*) fail 'sysctl: invalid value' ;; esac
      add_risk "sysctl ${v%%=*}"; set -- "$@" "--sysctl=$v" ;;
    gpus) once gpus; [ -n "$v" ] || continue
      case "$v" in all) ;; *) is_num "$v" || fail 'gpus: use all or a number' ;; esac
      set -- "$@" "--gpus=$v" ;;
    identity_preset|identity_uid|identity_gid|identity_umask|identity_groups|identity_mode) ;;
    *) fail "unknown setting '$(printf '%.40s' "$k")'" ;;
  esac
done <<EOS
$SETTINGS
EOS
if [ "$ID_ACTIVE" -eq 1 ]; then
  [ -z "$ID_DROPPED" ] || echo "[step] The file identity replaces the plain $ID_DROPPED environment variable(s)"
  if [ "$ID_USE_ENV" -eq 1 ]; then
    set -- "$@" "--env=PUID=$ID_UID" "--env=PGID=$ID_GID"
    [ -z "$ID_UMASK" ] || set -- "$@" "--env=UMASK=$ID_UMASK"
  fi
  [ "$ID_USE_USER" -eq 0 ] || set -- "$@" "--user=$ID_UID:$ID_GID"
  _igids=''
  [ "$ID_MODE" = groups ] && [ -n "$ID_GID" ] && _igids=$ID_GID
  [ -z "$ID_GROUPS" ] || _igids="${_igids:+$_igids,}$ID_GROUPS"
  if [ -n "$_igids" ]; then
    _irest=$_igids
    while :; do
      case "$_irest" in *,*) _ig=${_irest%%,*}; _irest=${_irest#*,} ;; *) _ig=$_irest; _irest='' ;; esac
      if ident_group_risky "$_ig"; then add_risk "group $_ig"; fi
      set -- "$@" "--group-add=$_ig"
      [ -n "$_irest" ] || break
    done
  fi
  [ -z "$ID_UID" ] || set -- "$@" "--label=bosun.identity.uid=$ID_UID"
  [ -z "$ID_GID" ] || set -- "$@" "--label=bosun.identity.gid=$ID_GID"
  [ -z "$ID_UMASK" ] || set -- "$@" "--label=bosun.identity.umask=$ID_UMASK"
  [ -z "$ID_GROUPS" ] || set -- "$@" "--label=bosun.identity.groups=$ID_GROUPS"
  set -- "$@" "--label=bosun.identity.mode=$ID_MODE" "--label=bosun.identity.preset=$ID_PRESET"
fi
if [ "$EPCLEAR" -eq 1 ]; then set -- "$@" '--entrypoint='; elif [ -n "$EPFIRST" ]; then set -- "$@" "--entrypoint=$EPFIRST"; fi
# Own mode never creates a privileged or risky container, whatever allow_risky says: docker.privileged is separate.
if [ -n "${BOSUN_OWN_PRINCIPAL-}" ]; then [ -z "$RISKY" ] || own_risky_refuse; fi
case "$BOSUN_PARAM_allow_risky" in
  true) ;;
  *) [ -z "$RISKY" ] || fail "needs elevated container options ($RISKY)" ;;
esac
# <<< settings parser

# Bosun's own labels go last, so a user label of the same key (refused above) could never win: Docker keeps the last
# duplicate. Without a caller identity (a direct script run) nothing is stamped; core always sends one for this action.
own_stamp_args || { [ -z "${BOSUN_OWN_PRINCIPAL-}" ] || fail 'the caller identity is missing'; }
[ -z "$OWN_ARGS" ] || set -- "$@" $OWN_ARGS

[ -n "$S_IMAGE" ] || fail 'image is required'
[ -z "$S_NAME" ] || set -- "$@" "--name=$S_NAME"
[ -z "$S_RESTART" ] || set -- "$@" "--restart=$S_RESTART"
set -- "$@" "$S_IMAGE"
while IFS= read -r c; do
  case "$c" in +*) set -- "$@" "${c#+}" ;; esac
done <<EOS
$EPREST$CMDL
EOS

D=docker; $D ps >/dev/null 2>&1 || { command -v sudo >/dev/null 2>&1 && sudo -n docker ps >/dev/null 2>&1 && D='sudo -n docker'; }
$D ps >/dev/null 2>&1 || { echo 'ERROR: Docker is not available to this account'; exit 0; }
errf=$(mktemp) || fail 'cannot create a temporary file'
trap 'rm -f "$errf"' EXIT

# Docker ends an error with a hint ("See 'docker create --help'."); the line before it is the reason. A hint is only the
# answer when it is all there is.
lastline() {
  _m=$(grep -v "^See '" "$errf" 2>/dev/null | grep -v "^Run '" 2>/dev/null | tail -n 1 | tr -d '\r')
  [ -n "$_m" ] || _m=$(tail -n 1 "$errf" 2>/dev/null | tr -d '\r')
  printf '%s' "$_m" | cut -c1-400
}

# Own mode: a named volume the container mounts must not exist yet or be owned by this caller. A volume that does not
# exist yet is created here WITH the labels, never implicitly by `-v name:/x` (which makes an unlabeled volume); a named
# network must be owned by this caller or be bridge/none. Without this guard one key could mount another key's volume.
own_prepare_references() {
  own_mode || return 0
  while IFS= read -r _rv; do
    [ -n "$_rv" ] || continue
    if $D volume inspect "$_rv" >/dev/null 2>&1; then
      own_guard volume "$_rv"
    else
      own_stamp_args || own_fail 'the caller identity is missing'
      $D volume create $OWN_ARGS "$_rv" >/dev/null 2>"$errf" || fail "the volume $_rv could not be created: $(lastline)"
    fi
  done <<EOS
$OWN_VOL_NAMES
EOS
  case "${S_NETWORK-}" in
    ''|bridge|none) ;;
    *)
      $D network inspect "$S_NETWORK" >/dev/null 2>&1 || own_refuse
      own_guard network "$S_NETWORK" ;;
  esac
  return 0
}

echo 'PROGRESS 1/4'
echo "[step] Checking the image $S_IMAGE"
if ! $D image inspect --format '{{.Id}}' "$S_IMAGE" >/dev/null 2>&1; then
  echo "[step] Pulling $S_IMAGE"; registry_env "$S_IMAGE"; $D pull "$S_IMAGE" >/dev/null 2>"$errf" || { msg=$(lastline); fail "pulling $S_IMAGE failed: $msg$(registry_hint "$msg")"; }
fi
IMGREF=$S_IMAGE
own_refuse_image_labels "$IMGREF"
if [ "$ID_ACTIVE" -eq 1 ]; then
  ident_compat "$IMGREF"
  while IFS= read -r _icr; do [ -z "$_icr" ] || echo "[step] File identity: $_icr"; done <<EOS
$IC_REASONS
EOS
  echo "[step] File identity: the suggested mode is $IC_MODE"
fi
echo 'PROGRESS 2/4'
unraid_prepare_host_paths "$@"
linux_prepare_host_paths "$@"
own_prepare_references
echo "[step] Creating the container"
id=$($D create "$@" 2>"$errf") || fail "creating the container failed: $(lastline)"
id=$(printf '%s\n' "$id" | tail -n 1)
case "$id" in ''|*[!0-9a-f]*) fail 'docker create gave an unexpected answer' ;; esac
echo 'PROGRESS 3/4'
echo '[step] Starting the container'
if ! $D start "$id" >/dev/null 2>"$errf"; then
  msg=$(lastline)
  $D rm -f "$id" >/dev/null 2>&1
  fail "the container could not be started: $msg"
fi
echo 'PROGRESS 4/4'
cname=$($D inspect --format '{{.Name}}' "$id" 2>/dev/null)
cname=${cname#/}
[ -z "$cname" ] || unraid_write_template "$cname"
[ -z "$cname" ] || unraid_sync_autostart "$cname"
echo "DONE created ${cname:-$id}"
exit 0
