# Unraid support, included by the container, stack and backup scripts (spec scripts.<id>.include). Does nothing on a host that is
# not Unraid.
#
# Unraid keeps its own state in files only root may touch: /boot is a vfat mount owned by root (the dockerMan templates and the
# Compose Manager projects live there) and /var/lib/docker/unraid-* is root-only. Bosun runs as the service account, which has
# passwordless sudo, so every such step goes through uprv: it runs the command directly as root, through `sudo -n` otherwise, and
# when there is no passwordless sudo it says so once and fails, so the caller carries on and the action itself still succeeds.
# The command text is fixed here; names and paths always arrive as "$1", "$2", never inside a shell string.
#
# Unraid's own Docker tab lists every container, but it only offers autostart and update status to containers labelled
# net.unraid.docker.managed=dockerman, only turns the name into an edit link when a template exists as
# /boot/config/plugins/dockerMan/templates-user/my-<name>.xml, and keeps showing "update ready" after a container was updated
# from outside until its update-status file is told. These functions do those three things for containers made here.
#
# Hooks for tests: BOSUN_UNRAID_VERSION_FILE, BOSUN_UNRAID_TEMPLATES, BOSUN_UNRAID_DOCKERMAN, BOSUN_UNRAID_AUTOSTART and
# BOSUN_UNRAID_BOOT (the flash mount), BOSUN_UNRAID_IDENT_CFG (ident.cfg), BOSUN_UNRAID_HOSTNAME and BOSUN_UNRAID_TZ.
# BOSUN_UNRAID_NOSUDO=1 never elevates (the tests run against folders of their own account), BOSUN_UNRAID_PRIV=1 always
# goes through sudo (the service-account path, also when the tests run as root).
# UNRAID_QUIET=1 keeps the skipped line off stdout, for the dataset scripts, whose stdout is JSON.
UNRAID_VERSION_FILE=${BOSUN_UNRAID_VERSION_FILE:-/etc/unraid-version}
UNRAID_TEMPLATES=${BOSUN_UNRAID_TEMPLATES:-/boot/config/plugins/dockerMan/templates-user}
UNRAID_DOCKERMAN=${BOSUN_UNRAID_DOCKERMAN:-/usr/local/emhttp/plugins/dynamix.docker.manager}
UNRAID_MARK='bosun-managed template'
UNRAID_AUTOSTART=${BOSUN_UNRAID_AUTOSTART:-/var/lib/docker/unraid-autostart}
UNRAID_BOOT=${BOSUN_UNRAID_BOOT:-/boot}
UNRAID_IDENT=${BOSUN_UNRAID_IDENT_CFG:-$UNRAID_BOOT/config/ident.cfg}
# 1 when the stack folders are on the flash (see the stack scripts): only root can read and write them.
UNRAID_FLASH=0
UNRAID_SUDO=''; UNRAID_SKIPPED=''; UNRAID_IS=''

upriv_skip() {
  [ -n "$UNRAID_SKIPPED" ] || {
    UNRAID_SKIPPED=1
    [ "${UNRAID_QUIET:-0}" = 1 ] || echo '[step] Unraid integration skipped: the service account needs passwordless sudo'
  }
  return 1
}

upriv_can() {
  case "$UNRAID_SUDO" in yes) return 0 ;; no) return 1 ;; esac
  if command -v sudo >/dev/null 2>&1 && sudo -n true >/dev/null 2>&1; then UNRAID_SUDO=yes; else UNRAID_SUDO=no; fi
  [ "$UNRAID_SUDO" = yes ]
}

# Run a command that needs root: directly as root, else through `sudo -n`. Status 2 means it could not be run at all, because
# the account has no passwordless sudo (the callers then leave the step out, without failing).
uprv() {
  if [ "${BOSUN_UNRAID_NOSUDO:-0}" != 1 ] && { [ "${BOSUN_UNRAID_PRIV:-0}" = 1 ] || [ "$(id -u 2>/dev/null)" != 0 ]; }; then
    upriv_can || { upriv_skip; return 2; }
    sudo -n "$@"
    return $?
  fi
  "$@"
}

# Run a fixed `sh -c` snippet as root, with the values as "$1", "$2".
uprv_sh() { _snip=$1; shift; uprv sh -c "$_snip" sh "$@"; }

# Write the standard input to the root-only file $1: an existing file keeps its owner and mode (a redirect, not an mv).
uprv_write() { uprv_sh 'cat > "$1"' "$1"; }

# The same for the stack folders: with UNRAID_FLASH=1 every file command of the folder goes through uprv, and the compose client
# runs as root too (it has to read the files).
ufl() { if [ "$UNRAID_FLASH" = 1 ]; then uprv "$@"; else "$@"; fi; }
ufl_sh() { if [ "$UNRAID_FLASH" = 1 ]; then uprv_sh "$@"; else _snip=$1; shift; sh -c "$_snip" sh "$@"; fi; }
ufl_write() { ufl_sh 'umask 077; cat > "$1"' "$1"; }

# git in the stack folder: as this account, or as root when the folder is on the flash. $GENV holds the GIT_* settings of the call
# ("NAME=value ..."), $AUTH the credential of the repository, if any. The credential reaches git in the environment; in the
# elevated case, where sudo does not pass the environment on, through a private config file (mode 600, owned by this account,
# removed as soon as git ends). Never in an argument or in the output.
ugit() {
  if [ "$UNRAID_FLASH" != 1 ]; then
    (
      set -f
      export GIT_TERMINAL_PROMPT=0 GIT_ALLOW_PROTOCOL=https ${GENV:-}
      if [ -n "${AUTH:-}" ]; then
        export GIT_CONFIG_COUNT=2 GIT_CONFIG_KEY_0=http.extraHeader GIT_CONFIG_VALUE_0="$AUTH" GIT_CONFIG_KEY_1=http.followRedirects GIT_CONFIG_VALUE_1=false
      fi
      exec git "$@"
    )
    return $?
  fi
  _cfg=''
  if [ -n "${AUTH:-}" ]; then
    _cfg=$(mktemp) || return 1
    { umask 077; printf '[http]\n\textraHeader = %s\n\tfollowRedirects = false\n' "$AUTH" > "$_cfg"; } || { rm -f "$_cfg"; return 1; }
  fi
  _rc=0
  (
    set -f
    if [ -n "$_cfg" ]; then
      uprv env GIT_TERMINAL_PROMPT=0 GIT_ALLOW_PROTOCOL=https ${GENV:-} GIT_CONFIG_GLOBAL="$_cfg" git "$@"
    else
      uprv env GIT_TERMINAL_PROMPT=0 GIT_ALLOW_PROTOCOL=https ${GENV:-} GIT_CONFIG_GLOBAL=/dev/null git "$@"
    fi
  ) || _rc=$?
  [ -z "$_cfg" ] || rm -f "$_cfg"
  return "$_rc"
}

# Unraid is detected without reading the flash: the version file is readable by every account, and the dockerMan plugin, which
# lives on the root-only flash, is checked through uprv. When that check cannot run (no passwordless sudo) the host still is
# Unraid: the steps that need no root go on, and each privileged one says it was skipped.
is_unraid() {
  case "$UNRAID_IS" in yes) return 0 ;; no) return 1 ;; esac
  UNRAID_IS=no
  [ -r "$UNRAID_VERSION_FILE" ] || return 1
  uprv test -d "$UNRAID_DOCKERMAN" 2>/dev/null
  case $? in 0|2) UNRAID_IS=yes ;; *) return 1 ;; esac
  return 0
}

# The host name and timezone Unraid itself puts into every container it creates. The name comes from the host, the
# timezone from ident.cfg, else the zone /etc/localtime points at, else the host's TZ. Both are read, never guessed.
unraid_hostname() {
  _h=${BOSUN_UNRAID_HOSTNAME:-}
  [ -n "$_h" ] || _h=$(hostname 2>/dev/null)
  [ -n "$_h" ] || _h=$(cat /proc/sys/kernel/hostname 2>/dev/null)
  _h=$(printf '%s' "$_h" | tr -d '\r\n' | cut -c1-64)
  case "$_h" in *[!A-Za-z0-9._-]*) _h='' ;; esac
  printf '%s' "$_h"
}

unraid_timezone() {
  _tz=${BOSUN_UNRAID_TZ:-}
  if [ -z "$_tz" ] && [ -r "$UNRAID_IDENT" ]; then
    _tz=$(sed -n 's/^timeZone="\(.*\)"[[:space:]]*$/\1/p' "$UNRAID_IDENT" 2>/dev/null | head -n 1 | tr -d '\r')
  fi
  if [ -z "$_tz" ]; then
    _l=$(readlink /etc/localtime 2>/dev/null)
    case "$_l" in */zoneinfo/*) _tz=${_l#*/zoneinfo/} ;; esac
  fi
  [ -n "$_tz" ] || _tz=${TZ:-}
  case "$_tz" in ''|*[!A-Za-z0-9_+/-]*) _tz='' ;; esac
  printf '%s' "$_tz"
}

# The environment Unraid puts into every container it creates: TZ, HOST_OS, HOST_HOSTNAME and HOST_CONTAINERNAME. Add each
# to the settings on an Unraid host, unless the settings already name that variable. Nothing secret is read.
unraid_inject_env() {
  is_unraid || return 0
  _s=$BOSUN_PARAM_settings
  _cn=$(printf '%s\n' "$_s" | sed -n 's/^name=//p' | head -n 1 | tr -d '\r')
  _tz=$(unraid_timezone); _hn=$(unraid_hostname); _add=''
  for _kv in "TZ=$_tz" "HOST_OS=Unraid" "HOST_HOSTNAME=$_hn" "HOST_CONTAINERNAME=$_cn"; do
    _k=${_kv%%=*}; _v=${_kv#*=}
    [ -n "$_v" ] || continue
    printf '%s\n' "$_s" | grep -q "^env=$_k=" && continue
    _add="${_add}env=${_kv}
"
  done
  [ -z "$_add" ] || BOSUN_PARAM_settings="${_s}
${_add}"
}

# A bind source Docker may create a folder in: under /mnt/user, /mnt/cache, /mnt/disk* or /mnt/<pool>, never /boot and
# never outside /mnt. A path with . or .. components is refused rather than resolved.
unraid_share_path() {
  case "$1" in /mnt/?*) ;; *) return 1 ;; esac
  case "$1" in */../*|*/..|*/./*|*/.|*//*|*/) return 1 ;; esac
  return 0
}

# Does this bind source name a file? Docker makes a folder for a missing source, so a source that ends in a file extension
# (app.db, config.json, settings.yml, ...) must not become a folder.
unraid_file_source() {
  _b=${1##*/}
  case "$_b" in *.*) ;; *) return 1 ;; esac
  case "${_b##*.}" in
    db|db3|sqlite|sqlite3|json|jsonl|conf|cfg|ini|yml|yaml|toml|xml|txt|log|env|properties|crt|key|pem|cert|sock|pid|lock|sh|pl|py|js|sql|ldif|htpasswd) return 0 ;;
  esac
  return 1
}

# Tests map /mnt onto a folder of their own account (BOSUN_UNRAID_MNT_ROOT); the host itself uses /mnt as it is.
unraid_fs_path() { printf '%s%s' "${BOSUN_UNRAID_MNT_ROOT:-}" "$1"; }

# Before `docker create`, on Unraid: create each missing absolute bind source under a /mnt share, so Docker does not make it
# root:root 0755 and SMB users can write into it. Only the folders this call creates are given to nobody:users 0777; an
# existing path is never touched. A source that names a file gets its parent folder, and the missing file is reported.
unraid_prepare_host_paths() {
  is_unraid || return 0
  for _arg in "$@"; do
    case "$_arg" in --volume=*) ;; *) continue ;; esac
    _src=${_arg#--volume=}; _src=${_src%%:*}
    case "$_src" in /*) ;; *) continue ;; esac
    # About 490 of the Community Apps templates write `/mnt/user/appdata/x/`; the trailing slash is not a path component.
    while [ "${_src%/}" != "$_src" ] && [ "$_src" != / ]; do _src=${_src%/}; done
    unraid_share_path "$_src" || continue
    _file=false
    if unraid_file_source "$_src"; then _file=true; _dir=$(dirname "$_src"); else _dir=$_src; fi
    if [ -e "$(unraid_fs_path "$_dir")" ] || [ -L "$(unraid_fs_path "$_dir")" ]; then
      if [ "$_file" = true ] && [ ! -e "$(unraid_fs_path "$_src")" ]; then
        echo "[step] host file $_src does not exist; the container may fail to start"
      fi
      continue
    fi
    # The folders that will be new, deepest first; the chown below never reaches a folder that already existed.
    _new=''; _p=$_dir
    while [ -n "$_p" ] && [ "$_p" != / ] && [ ! -e "$(unraid_fs_path "$_p")" ]; do
      _new="$_p
$_new"
      _p=$(dirname "$_p")
    done
    [ -n "$_new" ] || continue
    uprv mkdir -p "$(unraid_fs_path "$_dir")"
    _rc=$?
    if [ "$_rc" -eq 2 ]; then return 0; elif [ "$_rc" -ne 0 ]; then continue; fi
    while IFS= read -r _d; do
      [ -n "$_d" ] || continue
      uprv chown nobody:users "$(unraid_fs_path "$_d")" 2>/dev/null || true
      uprv chmod 0777 "$(unraid_fs_path "$_d")" 2>/dev/null || true
    done <<EOF
$_new
EOF
    echo "[step] Created the host folder $_dir"
    if [ "$_file" = true ]; then echo "[step] host file $_src does not exist; the container may fail to start"; fi
  done
}

# Run a command that needs root on a host that is not Unraid: directly as root, else through `sudo -n`. Status 1 when
# neither works (the caller then says so and carries on; a missing folder is not worth failing the create).
linux_priv() {
  if [ "${BOSUN_UNRAID_PRIV:-0}" != 1 ] && [ "$(id -u 2>/dev/null)" = 0 ]; then "$@"; return $?; fi
  command -v sudo >/dev/null 2>&1 || return 1
  sudo -n "$@"
}

# On a host that is not Unraid, a missing bind source is made by Docker as root:root 0755, which a container that runs as a
# non-root user cannot write into (filebrowser: "Permission denied", a template's --user=99:100: cannot write). Create each
# missing absolute folder (or the parent of a file source) and give that one folder to the owner the container runs as: the
# settings' numeric `user` (uid or uid:gid), else PUID/PGID, else the settings' user name or the image's Config.User resolved
# with `docker run --entrypoint id`, else leave it to Docker as it is. An existing path is never touched, a system folder is
# refused, and a file source only gets its parent. Mode stays 0755, never 0777; the parents `mkdir -p` makes stay root:root
# 0755, so one app's user cannot rename or delete another app's folders.
#
# The bind sources that need a new folder, one `dir|file|source` per line (BOSUN_LINUX_DIRS), and the warnings for existing
# file sources. Nothing is created here.
linux_paths_scan() {
  BOSUN_LINUX_DIRS=''
  for _arg in "$@"; do
    case "$_arg" in --volume=*) ;; *) continue ;; esac
    _src=${_arg#--volume=}; _src=${_src%%:*}
    case "$_src" in /*) ;; *) continue ;; esac
    while [ "${_src%/}" != "$_src" ] && [ "$_src" != / ]; do _src=${_src%/}; done
    case "$_src" in ''|/|*/../*|*/..|*/./*|*/.|*//*) continue ;; esac
    _file=false
    if unraid_file_source "$_src"; then _file=true; _dir=$(dirname "$_src"); else _dir=$_src; fi
    sensitive "$_dir" && continue
    if [ -e "$_dir" ] || [ -L "$_dir" ]; then
      if [ "$_file" = true ] && [ ! -e "$_src" ]; then
        echo "[step] host file $_src does not exist; the container may fail to start"
      fi
      continue
    fi
    BOSUN_LINUX_DIRS="${BOSUN_LINUX_DIRS}${_dir}|${_file}|${_src}
"
  done
}

# The owner the container really runs as, when the settings and PUID do not say: the settings' user name ($1), else the
# image's Config.User. A number is used as it is; a name is resolved with `docker run --entrypoint id` (the same account the
# container will use), under a 30 s timeout when `timeout` is installed. Status 1 when it cannot be known.
linux_container_owner() {
  _u=${1:-}
  if [ -z "$_u" ]; then
    _u=$($D image inspect --format '{{.Config.User}}' "$S_IMAGE" 2>/dev/null)
    _rc=$?
    _u=$(printf '%s' "$_u" | head -n 1 | tr -d '\r')
    # No user in the image is root, what Docker would do anyway; an inspect that failed is not known.
    [ -n "$_u" ] || { [ "$_rc" -eq 0 ] && { _uid=0; _gid=0; return 0; }; return 1; }
  fi
  case "$_u" in ''|*[[:space:]]*) return 1 ;; esac
  case "$_u" in
    [0-9]*) _uid=${_u%%:*}; case "$_u" in *:*) _gid=${_u#*:} ;; *) _gid=$_uid ;; esac; return 0 ;;
  esac
  _to=''
  command -v timeout >/dev/null 2>&1 && _to='timeout 30'
  _ru=$($_to $D run --rm --network none --entrypoint id --user "$_u" "$S_IMAGE" -u 2>/dev/null | head -n 1 | tr -d '\r')
  _rg=$($_to $D run --rm --network none --entrypoint id --user "$_u" "$S_IMAGE" -g 2>/dev/null | head -n 1 | tr -d '\r')
  case "$_ru" in ''|*[!0-9]*) return 1 ;; esac
  case "$_rg" in ''|*[!0-9]*) return 1 ;; esac
  _uid=$_ru; _gid=$_rg
  return 0
}

linux_prepare_host_paths() {
  is_unraid && return 0
  _usr=$(printf '%s\n' "$SETTINGS" | sed -n 's/^user=//p' | head -n 1 | tr -d '\r')
  _puid=$(printf '%s\n' "$SETTINGS" | sed -n 's/^env=PUID=//p' | head -n 1 | tr -d '\r')
  _pgid=$(printf '%s\n' "$SETTINGS" | sed -n 's/^env=PGID=//p' | head -n 1 | tr -d '\r')
  _uid=''; _gid=''
  case "$_usr" in
    [0-9]*) _uid=${_usr%%:*}; case "$_usr" in *:*) _gid=${_usr#*:} ;; *) _gid=$_uid ;; esac ;;
  esac
  if [ -z "$_uid" ]; then
    case "$_puid" in [0-9]*) _uid=$_puid; case "$_pgid" in [0-9]*) _gid=$_pgid ;; *) _gid=$_puid ;; esac ;; esac
  fi
  case "$_uid" in ''|*[!0-9]*) _uid='' ;; esac
  linux_paths_scan "$@"
  [ -n "$BOSUN_LINUX_DIRS" ] || return 0
  if [ -z "$_uid" ]; then
    if ! linux_container_owner "$_usr"; then
      _first=${BOSUN_LINUX_DIRS%%|*}
      echo "[step] Could not find the user the container runs as; the host folder $_first stays root:root"
      return 0
    fi
  fi
  case "$_uid" in ''|*[!0-9]*) return 0 ;; esac
  case "$_gid" in ''|*[!0-9]*) _gid=$_uid ;; esac
  # root is what Docker would do anyway: nothing to change.
  [ "$_uid" = 0 ] && return 0
  while IFS='|' read -r _dir _file _src; do
    [ -n "$_dir" ] || continue
    if ! linux_priv mkdir -p "$_dir"; then echo "[step] Could not create the host folder $_dir"; continue; fi
    # Only the folder the app uses: a shared parent (/opt/appdata) must stay root:root 0755, or one app's user could
    # rename or delete another app's folders.
    if linux_priv chown "$_uid:$_gid" "$_dir" 2>/dev/null; then
      linux_priv chmod 0755 "$_dir" 2>/dev/null || true
    else
      echo "[step] Could not give the host folder $_dir to $_uid:$_gid"
    fi
    echo "[step] Created the host folder $_dir for user $_uid:$_gid"
    if [ "$_file" = true ]; then echo "[step] host file $_src does not exist; the container may fail to start"; fi
  done <<EOF
$BOSUN_LINUX_DIRS
EOF
}

# A new container on Unraid: add the dockerman label (unless the settings name a manager) and a WebUI label made from the first
# TCP port (unless the settings have one, or the port is one that is not a web page). An icon cannot be guessed; it is kept when
# the settings carry the net.unraid.docker.icon label. Call before the settings are parsed.
unraid_adjust_settings() {
  is_unraid || return 0
  _s=$BOSUN_PARAM_settings; _add=''
  printf '%s\n' "$_s" | grep -q '^label=net\.unraid\.docker\.managed=' || _add="${_add}label=net.unraid.docker.managed=dockerman
"
  # The neutral labels an app source (Community Apps, GitHub) leaves in the settings become Unraid's own, so the Docker tab shows the
  # app's WebUI link and icon. The neutral labels stay (harmless; they are how the same app reads on a host that is not Unraid).
  _gotw=''
  _w=$(printf '%s\n' "$_s" | sed -n 's/^label=bosun\.webui=//p' | head -n 1 | tr -d '\r')
  if [ -n "$_w" ] && ! printf '%s\n' "$_s" | grep -q '^label=net\.unraid\.docker\.webui='; then
    _add="${_add}label=net.unraid.docker.webui=${_w}
"
    _gotw=1
  fi
  _i=$(printf '%s\n' "$_s" | sed -n 's/^label=bosun\.icon=//p' | head -n 1 | tr -d '\r')
  if [ -n "$_i" ] && ! printf '%s\n' "$_s" | grep -q '^label=net\.unraid\.docker\.icon='; then
    _add="${_add}label=net.unraid.docker.icon=${_i}
"
  fi
  if [ -z "$_gotw" ] && ! printf '%s\n' "$_s" | grep -q '^label=net\.unraid\.docker\.webui='; then
    _p=$(printf '%s\n' "$_s" | sed -n 's/^port=//p' | head -n 1 | tr -d '\r')
    if [ -n "$_p" ]; then
      case "$_p" in */*) _proto=${_p##*/}; _p=${_p%/*} ;; *) _proto=tcp ;; esac
      _cp=${_p##*:}
      case "$_proto$_cp" in
        tcp*[!0-9]*|tcp) ;;
        tcp22|tcp25|tcp53|tcp110|tcp143|tcp389|tcp445|tcp465|tcp587|tcp993|tcp995|tcp1433|tcp1883|tcp3306|tcp5432|tcp5672|tcp6379|tcp8883|tcp9092|tcp11211|tcp27017) ;;
        tcp*) _add="${_add}label=net.unraid.docker.webui=http://[IP]:[PORT:${_cp}]/
" ;;
      esac
    fi
  fi
  [ -z "$_add" ] || BOSUN_PARAM_settings="${_s}
${_add}"
  unraid_inject_env
}

unraid_xml_esc() { printf '%s' "$1" | tr -d '\000-\010\013\014\016-\037' | sed -e 's/&/\&amp;/g' -e 's/</\&lt;/g' -e 's/>/\&gt;/g' -e 's/"/\&quot;/g'; }

# The value of label $2 in the inspect output file $1 (one `L|key|value` per line), empty when it is not there.
unraid_label() { awk -v k="L|$2|" 'index($0, k) == 1 { print substr($0, length(k) + 1); exit }' "$1" 2>/dev/null; }

# The name, default and description of one config row: the app source's `bosun.port.<port>.name` and friends when they are
# there, so Unraid's edit form shows the app's own wording instead of "Port 80" with no default.
unraid_row_label() { unraid_label "$_t/all" "$1"; }

# Write the template of the container $1 (its ports, paths, variables and labels, read back from Docker, so it is true to what runs)
# unless a template this code did not write is already there (Unraid's own edits are never overwritten).
unraid_write_template() {
  is_unraid || return 0
  _n=$1; _file="$UNRAID_TEMPLATES/my-$_n.xml"
  case "$_n" in ''|[!a-zA-Z0-9]*|*[!a-zA-Z0-9_.-]*) return 0 ;; esac
  uprv mkdir -p "$UNRAID_TEMPLATES" 2>/dev/null || return 0
  if uprv test -f "$_file" 2>/dev/null && ! uprv grep -q "$UNRAID_MARK" "$_file" 2>/dev/null; then
    echo "[step] Left the existing Unraid template of $_n as it is"; return 0
  fi
  _t=$(mktemp -d) || return 0
  $D inspect --type container --format '{{.Config.Image}}
{{.HostConfig.NetworkMode}}
{{.HostConfig.Privileged}}
{{.Image}}' "$_n" > "$_t/head" 2>/dev/null || { rm -rf "$_t"; return 0; }
  _repo=$(sed -n 1p "$_t/head"); _net=$(sed -n 2p "$_t/head"); _priv=$(sed -n 3p "$_t/head"); _iid=$(sed -n 4p "$_t/head")
  $D inspect --type container --format '{{range $p,$b := .HostConfig.PortBindings}}{{range $b}}P|{{$p}}|{{.HostPort}}
{{end}}{{end}}{{range .Mounts}}{{if eq .Type "bind"}}M|{{.Destination}}|{{if .RW}}rw{{else}}ro{{end}}|{{.Source}}
{{end}}{{end}}{{range .Config.Env}}E|{{.}}
{{end}}{{range $k,$v := .Config.Labels}}L|{{$k}}|{{$v}}
{{end}}' "$_n" > "$_t/all" 2>/dev/null
  # what the image itself brings (its own variables and labels) is not part of the template
  $D image inspect --format '{{range .Config.Env}}E|{{.}}
{{end}}{{range $k,$v := .Config.Labels}}L|{{$k}}|{{$v}}
{{end}}' "$_iid" > "$_t/img" 2>/dev/null
  grep -vxFf "$_t/img" "$_t/all" > "$_t/own" 2>/dev/null || cp "$_t/all" "$_t/own"
  _webui=$(sed -n 's/^L|net\.unraid\.docker\.webui|//p' "$_t/all" | head -n 1)
  _icon=$(sed -n 's/^L|net\.unraid\.docker\.icon|//p' "$_t/all" | head -n 1)
  _overview=$(unraid_label "$_t/all" bosun.overview); [ -n "$_overview" ] || _overview='Created with Bosun.'
  {
    echo '<?xml version="1.0"?>'
    echo "<!-- $UNRAID_MARK: written by Bosun, replaced when Bosun changes this container; Unraid's own edits take it over -->"
    echo '<Container version="2">'
    echo "  <Name>$(unraid_xml_esc "$_n")</Name>"
    echo "  <Repository>$(unraid_xml_esc "$_repo")</Repository>"
    echo "  <Registry>$(unraid_xml_esc "$(unraid_label "$_t/all" bosun.registry)")</Registry>"
    echo "  <Network>$(unraid_xml_esc "$_net")</Network>"
    echo '  <MyIP/>'
    echo '  <Shell>sh</Shell>'
    echo "  <Privileged>$(unraid_xml_esc "$_priv")</Privileged>"
    echo "  <Support>$(unraid_xml_esc "$(unraid_label "$_t/all" bosun.support)")</Support>"
    echo "  <Overview>$(unraid_xml_esc "$_overview")</Overview>"
    # Unraid writes the categories as space-separated entries that each end with a colon ("Productivity: Tools-Utilities:").
    _cats=$(unraid_label "$_t/all" bosun.category)
    _cat=''
    for _c in $_cats; do
      case "$_c" in *:) _cat="$_cat $_c" ;; *) _cat="$_cat $_c:" ;; esac
    done
    echo "  <Category>$(unraid_xml_esc "${_cat# }")</Category>"
    echo "  <WebUI>$(unraid_xml_esc "$_webui")</WebUI>"
    echo "  <TemplateURL>$(unraid_xml_esc "$(unraid_label "$_t/all" bosun.template.url)")</TemplateURL>"
    echo "  <Icon>$(unraid_xml_esc "$_icon")</Icon>"
    echo '  <ExtraParams/>'
    echo '  <PostArgs/>'
    echo '  <CPUset/>'
    echo "  <DateInstalled>$(date +%s)</DateInstalled>"
    echo '  <DonateText/>'
    echo '  <DonateLink/>'
    echo '  <Requires/>'
    while IFS= read -r _l; do
      case "$_l" in
        P\|*) _r=${_l#P|}; _cport=${_r%%|*}; _hport=${_r#*|}; _pt=${_cport%%/*}; _pr=${_cport##*/}
          _pn=$(unraid_row_label "bosun.port.$_pt.name"); [ -n "$_pn" ] || _pn="Port $_pt"
          _pd=$(unraid_row_label "bosun.port.$_pt.default"); _pdesc=$(unraid_row_label "bosun.port.$_pt.desc")
          echo "  <Config Name=\"$(unraid_xml_esc "$_pn")\" Target=\"$(unraid_xml_esc "$_pt")\" Default=\"$(unraid_xml_esc "$_pd")\" Mode=\"$(unraid_xml_esc "$_pr")\" Description=\"$(unraid_xml_esc "$_pdesc")\" Type=\"Port\" Display=\"always\" Required=\"false\" Mask=\"false\">$(unraid_xml_esc "$_hport")</Config>" ;;
        M\|*) _r=${_l#M|}; _dst=${_r%%|*}; _r=${_r#*|}; _mode=${_r%%|*}; _src=${_r#*|}
          _pn=$(unraid_row_label "bosun.path.$_dst.name"); [ -n "$_pn" ] || _pn="Path $_dst"
          _pd=$(unraid_row_label "bosun.path.$_dst.default"); _pdesc=$(unraid_row_label "bosun.path.$_dst.desc")
          echo "  <Config Name=\"$(unraid_xml_esc "$_pn")\" Target=\"$(unraid_xml_esc "$_dst")\" Default=\"$(unraid_xml_esc "$_pd")\" Mode=\"$(unraid_xml_esc "$_mode")\" Description=\"$(unraid_xml_esc "$_pdesc")\" Type=\"Path\" Display=\"always\" Required=\"false\" Mask=\"false\">$(unraid_xml_esc "$_src")</Config>" ;;
        E\|*) _r=${_l#E|}; _k=${_r%%=*}; _v=${_r#*=}
          _pn=$(unraid_row_label "bosun.env.$_k.name"); [ -n "$_pn" ] || _pn=$_k
          _pd=$(unraid_row_label "bosun.env.$_k.default"); _pdesc=$(unraid_row_label "bosun.env.$_k.desc")
          _disp=always; unraid_injected_env "$_k" && _disp=advanced
          echo "  <Config Name=\"$(unraid_xml_esc "$_pn")\" Target=\"$(unraid_xml_esc "$_k")\" Default=\"$(unraid_xml_esc "$_pd")\" Mode=\"\" Description=\"$(unraid_xml_esc "$_pdesc")\" Type=\"Variable\" Display=\"$_disp\" Required=\"false\" Mask=\"false\">$(unraid_xml_esc "$_v")</Config>" ;;
        L\|net.unraid.*) ;;
        L\|bosun.*) _r=${_l#L|}; _k=${_r%%|*}; _v=${_r#*|}
          # The app's metadata labels stay on the template (Bosun reads them back), but never as a row the person sees:
          # advanced-hide keeps them out of Unraid's "Show more settings" too.
          echo "  <Config Name=\"$(unraid_xml_esc "$_k")\" Target=\"$(unraid_xml_esc "$_k")\" Default=\"\" Mode=\"\" Description=\"\" Type=\"Label\" Display=\"advanced-hide\" Required=\"false\" Mask=\"false\">$(unraid_xml_esc "$_v")</Config>" ;;
        L\|*) _r=${_l#L|}; _k=${_r%%|*}; _v=${_r#*|}
          echo "  <Config Name=\"$(unraid_xml_esc "$_k")\" Target=\"$(unraid_xml_esc "$_k")\" Default=\"\" Mode=\"\" Description=\"\" Type=\"Label\" Display=\"always\" Required=\"false\" Mask=\"false\">$(unraid_xml_esc "$_v")</Config>" ;;
      esac
    done < "$_t/own"
    echo '</Container>'
  } > "$_t/xml"
  uprv mkdir -p "$UNRAID_TEMPLATES" 2>/dev/null
  if uprv cp "$_t/xml" "$_file.tmp" 2>/dev/null && uprv mv "$_file.tmp" "$_file" 2>/dev/null; then
    echo "[step] Wrote the Unraid template my-$_n.xml"
  else
    uprv rm -f "$_file.tmp" 2>/dev/null; echo "[step] Could not write the Unraid template of $_n"
  fi
  rm -rf "$_t"
}

# Delete the template of a container this code made (one Unraid took over is kept).
# Remove the template Bosun made for a container that is gone: exactly <templates-user>/my-<name>.xml, nothing else.
# The marker cannot be the test: once the container is edited in Unraid's own Docker tab, Unraid rewrites the template and
# the marker is gone, but the file is still Bosun's. The name is validated (no slash, no leading dot, no "..") and the
# container must no longer exist, so a template of a live container or of another container is never touched.
unraid_remove_template() {
  is_unraid || return 0
  case "$1" in ''|[!a-zA-Z0-9]*|*[!a-zA-Z0-9_.-]*) return 0 ;; esac
  [ "${#1}" -le 128 ] || return 0
  $D inspect --type container "$1" >/dev/null 2>&1 && return 0
  _file="$UNRAID_TEMPLATES/my-$1.xml"
  uprv test -f "$_file" 2>/dev/null || return 0
  uprv rm -f "$_file" 2>/dev/null
}

# An image reference the way Docker and Unraid compare it: no docker.io/ or library/ prefix, and an explicit tag.
unraid_norm_ref() {
  _x=${1#docker.io/}; _x=${_x#library/}
  case "${_x##*/}" in *:*) ;; *) _x="$_x:latest" ;; esac
  printf '%s' "$_x"
}

# Names of the containers (other than $3 and any <name>-bosun-old) that use the image reference $1 but run an image other than
# the id $2: the ones that still need that tag's update. Prints the names separated by spaces, nothing when there are none.
unraid_older_users() {
  _want=$(unraid_norm_ref "$1")
  $D ps -aq 2>/dev/null | while read -r _id; do
    $D inspect --type container --format '{{.Name}} {{.Config.Image}} {{.Image}}' "$_id" 2>/dev/null
  done | while read -r _n _img _iid; do
    _n=${_n#/}
    case "$_n" in "$3"|*-bosun-old) continue ;; esac
    [ "$(unraid_norm_ref "$_img")" = "$_want" ] && [ "$_iid" != "$2" ] && printf '%s ' "$_n"
  done
}

# After the image behind $1 was pulled from outside Unraid: tell Unraid its digest, or its Docker tab keeps saying "update ready".
# Unraid keeps that status per image tag, not per container, so it is only told when no other container still runs an older image
# of the same tag (the one being updated is $2); otherwise the tag keeps saying "update ready", which is true for that container.
unraid_set_update_status() {
  is_unraid || return 0
  _inc="$UNRAID_DOCKERMAN/include/DockerClient.php"
  uprv test -r "$_inc" 2>/dev/null && command -v php >/dev/null 2>&1 || return 0
  _dg=$($D image inspect --format '{{range .RepoDigests}}{{.}}
{{end}}' "$1" 2>/dev/null | sed -n '/@sha256:/{p;q;}')
  _dg=${_dg#*@}
  case "$_dg" in sha256:*) ;; *) return 0 ;; esac
  _cur=$($D image inspect --format '{{.Id}}' "$1" 2>/dev/null)
  _old=$(unraid_older_users "$1" "$_cur" "$2")
  if [ -n "$_old" ]; then
    echo "[step] Left Unraid's update status for $1 as it is: ${_old% } still run an older image"
    return 0
  fi
  uprv php -r '$docroot = dirname(dirname(dirname(dirname($argv[1])))); $_SERVER["DOCUMENT_ROOT"] = $docroot; require_once $argv[1]; (new DockerUpdate())->setUpdateStatus($argv[2], $argv[3]);' "$_inc" "$1" "$_dg" >/dev/null 2>&1 || return 0
  echo "[step] Told Unraid that $1 is up to date"
}

# The autostart list as it is (nothing when there is none).
unraid_autostart_text() { uprv test -f "$UNRAID_AUTOSTART" 2>/dev/null && uprv cat "$UNRAID_AUTOSTART" 2>/dev/null; return 0; }

# Is container $1 on Unraid's autostart list? (An edit form should then show it as kept running, whatever Docker's own policy says.)
unraid_autostart_listed() {
  is_unraid || return 1
  uprv test -f "$UNRAID_AUTOSTART" 2>/dev/null && uprv awk -v n="$1" '$1==n{f=1} END{exit !f}' "$UNRAID_AUTOSTART" 2>/dev/null
}

# Environment variables Unraid puts into every container it creates or updates itself. They are Unraid's, not the user's: an edit
# shows them as read-only and a recreate carries them over instead of saving them as settings.
unraid_injected_env() {
  case "$1" in TZ|HOST_OS|HOST_HOSTNAME|HOST_CONTAINERNAME) return 0 ;; *) return 1 ;; esac
}

# Unraid starts containers after a boot from its own autostart list (one "name [wait seconds]" per line), not from the Docker restart
# policy: it stops every container at shutdown, which `unless-stopped` honours. So a container made here with a restart policy that
# means "keep it running" (always, unless-stopped) is added to that list, and one with any other policy (no, on-failure) is taken off
# it. $1 = container name, $2 = the policy (default: read from the container). An entry Unraid already has keeps its wait time.
unraid_sync_autostart() {
  is_unraid || return 0
  _n=$1
  case "$_n" in ''|[!a-zA-Z0-9]*|*[!a-zA-Z0-9_.-]*) return 0 ;; esac
  uprv test -d "$(dirname "$UNRAID_AUTOSTART")" 2>/dev/null || return 0
  _pol=${2:-$($D inspect --type container --format '{{.HostConfig.RestartPolicy.Name}}' "$_n" 2>/dev/null)}
  case "$_pol" in
    always|unless-stopped)
      unraid_autostart_listed "$_n" && return 0
      _t=$(mktemp) || return 0
      unraid_autostart_text > "$_t"
      printf '%s\n' "$_n" >> "$_t"
      if uprv_write "$UNRAID_AUTOSTART" < "$_t"; then echo "[step] Added $_n to Unraid's autostart list"
      else echo "[step] Could not update Unraid's autostart list"; fi
      rm -f "$_t" ;;
    *) unraid_forget_autostart "$_n" ;;
  esac
}

# Take a container off Unraid's autostart list (it was removed, renamed, or no longer asks to be kept running).
unraid_forget_autostart() {
  is_unraid || return 0
  case "$1" in ''|[!a-zA-Z0-9]*|*[!a-zA-Z0-9_.-]*) return 0 ;; esac
  unraid_autostart_listed "$1" || return 0
  _t=$(mktemp) || return 0
  unraid_autostart_text | awk -v n="$1" '$1!=n' > "$_t"
  if uprv_write "$UNRAID_AUTOSTART" < "$_t"; then echo "[step] Removed $1 from Unraid's autostart list"; fi
  rm -f "$_t"
}
