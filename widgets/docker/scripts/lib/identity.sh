# File identity (spec: docs/docker-file-identity.md). Included by container_create.sh, container_recreate.sh, inspect.sh,
# identity_check.sh, stack_deploy.sh and stack_action.sh.
#
# A file identity says which user and group the files a container writes should belong to, and with which umask. It is only a
# set of settings for NEW writes: nothing here ever chowns or chmods a file that exists. Docker has no umask flag, so the umask
# is passed as the UMASK environment variable (LinuxServer-style images honour it) and PUID/PGID likewise. Images that start as
# root and do not read PUID/PGID cannot be made to write as another user; for those only group access can be arranged.
#
# The presets are the single source of truth: the manifest select offers the same values and labels.
#   unraid       uid 99, gid 100, umask 002   nobody:users, group-writable
#   unraid-open  uid 99, gid 100, umask 000   nobody:users, open like a public share
#   custom       the values typed in the form

# $1 = preset. Sets IP_UID, IP_GID, IP_UMASK and IP_LABEL; returns 1 for a preset that is not one of the two Unraid ones.
ident_preset() {
  case "$1" in
    unraid) IP_UID=99; IP_GID=100; IP_UMASK=002; IP_LABEL='Unraid: nobody:users (99:100), group-writable (umask 002)' ;;
    unraid-open) IP_UID=99; IP_GID=100; IP_UMASK=000; IP_LABEL='Unraid: nobody:users, open like a public share (umask 000)' ;;
    *) return 1 ;;
  esac
  return 0
}

# The label of a preset (empty for an unknown one), for a form or a message.
ident_preset_label() { if ident_preset "$1"; then printf '%s' "$IP_LABEL"; fi; }

# Digits only, at most 5 (so a value cannot overflow the shell's arithmetic).
ident_num() { case "$1" in ''|*[!0-9]*) return 1 ;; esac; [ "${#1}" -le 5 ]; }

# A uid or gid: 1-65535. 0 (root) is refused by the callers with their own message.
ident_id() { ident_num "$1" && [ "$1" -ge 1 ] && [ "$1" -le 65535 ]; }

# A supplementary gid: 0-65535 (0 is allowed here but is a privilege escalation, see ident_group_risky).
ident_gid() { ident_num "$1" && [ "$1" -le 65535 ]; }

# A umask: 3 or 4 octal digits, such as 002 or 0022.
ident_umask() { case "$1" in [0-7][0-7][0-7]|[0-7][0-7][0-7][0-7]) return 0 ;; esac; return 1; }

# A plain group_add entry: a numeric gid (0-65535) or a group name.
ident_group_valid() {
  case "$1" in
    ''|*[!A-Za-z0-9_.-]*|[!A-Za-z_]*) ident_num "$1" && [ "$1" -le 65535 ] ;;
    *) return 0 ;;
  esac
}

# Is this group one that gives a container more access than it should have? gid 0 (root's group) and the groups that usually
# own the Docker socket or the host's administration files are a privilege escalation, exactly like an extra capability.
ident_group_risky() {
  _ig=$(printf '%s' "$1" | tr 'A-Z' 'a-z')
  case "$_ig" in 0|root|docker|sudo|wheel|adm|disk) return 0 ;; esac
  case "$_ig" in ''|*[!0-9]*) return 1 ;; esac
  [ "${#_ig}" -le 5 ] && [ "$_ig" -eq 0 ]
}

# The compatibility heuristics of identity_check.sh and the notes the create/recreate job prints. $1 = image reference.
# Sets IC_LOCAL (true/false), IC_USER (Config.User), IC_ROOT (true/false), IC_PUID (yes|likely|no|unknown), IC_VENDOR,
# IC_MODE (env|user|groups|unknown) and IC_REASONS (one reason per line, empty when there is nothing to say).
#  - a vendor label or build_version that names LinuxServer, or PUID/PGID in the image's environment: the image reads
#    PUID/PGID, so the env mode works (honorsPuid yes)
#  - a non-empty Config.User that is not root/0: the image already runs as that user (honorsPuid no, user mode)
#  - otherwise it starts as root and does not read PUID/PGID: only group access can be arranged (groups mode)
ident_compat() {
  _icimg=$1
  IC_LOCAL=false; IC_USER=''; IC_ROOT=false; IC_PUID=unknown; IC_VENDOR=''; IC_MODE=unknown; IC_REASONS=''
  if ! $D image inspect --format '{{.Id}}' "$_icimg" >/dev/null 2>&1; then
    IC_REASONS='the image is not on this host; pull it to check'
    return 0
  fi
  IC_LOCAL=true
  _icfacts=$($D image inspect --format 'U|{{.Config.User}}
{{range .Config.Env}}E|{{.}}
{{end}}{{range $k, $v := .Config.Labels}}L|{{$k}}|{{$v}}
{{end}}' "$_icimg" 2>/dev/null)
  _icls=''
  while IFS= read -r _icl; do
    case "$_icl" in
      U\|*) IC_USER=${_icl#U|} ;;
      E\|*) case "${_icl#E|}" in PUID=*|PGID=*) _icls=env ;; esac ;;
      L\|*)
        _icr=${_icl#L|}; _ick=${_icr%%|*}; _icv=${_icr#*|}
        case "$_ick" in
          org.opencontainers.image.vendor) [ -z "$_icv" ] || IC_VENDOR=$_icv
            case "$(printf '%s' "$_icv" | tr 'A-Z' 'a-z')" in *linuxserver*) _icls=vendor ;; esac ;;
          build_version) case "$(printf '%s' "$_icv" | tr 'A-Z' 'a-z')" in *linuxserver*) _icls=build ;; esac
            [ -n "$IC_VENDOR" ] || IC_VENDOR=$_icv ;;
        esac ;;
    esac
  done <<EOF
$_icfacts
EOF
  # A non-empty user that is not root runs as that user already.
  case "$IC_USER" in ''|0|0:*|root|root:*) IC_ROOT=true ;; *) IC_ROOT=false ;; esac
  if [ -n "$_icls" ]; then
    IC_PUID=yes; IC_MODE=env
    case "$_icls" in
      vendor) IC_REASONS='the image names LinuxServer as its vendor, so it reads PUID and PGID from the environment' ;;
      build) IC_REASONS='the image was built by LinuxServer.io, so it reads PUID and PGID from the environment' ;;
      env) IC_REASONS='the image already has PUID and PGID in its environment, so it reads them' ;;
    esac
    [ "$IC_ROOT" = false ] || IC_REASONS="$IC_REASONS
it still starts as root until PUID and PGID are set"
    return 0
  fi
  if [ "$IC_ROOT" = false ]; then
    IC_PUID=no; IC_MODE=user
    case "$IC_USER" in
      *[!0-9:]*) IC_REASONS="the image already runs as the user $IC_USER, so the user mode fits it" ;;
      *) IC_REASONS="the image already runs as uid $IC_USER, so the user mode fits it" ;;
    esac
    return 0
  fi
  IC_PUID=no; IC_MODE=groups
  IC_REASONS='starts as root and does not read PUID/PGID: user may break it; only group access can be arranged'
}
