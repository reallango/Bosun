# shellcheck shell=sh
# >>> common helpers (JSON, UTF-8 names, jail, stat)
# shellcheck disable=SC2034
# Shared by every File Manager script. It only uses POSIX sh and tools present in BusyBox (Alpine), Debian and
# other GNU systems. No helper evals a name; every path is quoted and every operation checks the jail first.
# Path checks keep the final component: a symlink is an item in its own right for lstat operations (delete, rename,
# move, copy, chmod), and is followed only where reading its contents is the explicit intent (read/download/stat).

# JSON-escape the bytes on stdin. Valid UTF-8 passes through; control characters become \u00XX.
json_escape() {
  od -An -v -tx1 | LC_ALL=C awk '
    BEGIN { for (i = 0; i < 256; i++) h[sprintf("%02x", i)] = i }
    { for (i = 1; i <= NF; i++) b[++n] = h[$i] }
    END {
      for (i = 1; i <= n; i++) {
        c = b[i]
        if (c == 34) printf "\\\""
        else if (c == 92) printf "\\\\"
        else if (c == 8) printf "\\b"
        else if (c == 9) printf "\\t"
        else if (c == 10) printf "\\n"
        else if (c == 12) printf "\\f"
        else if (c == 13) printf "\\r"
        else if (c < 32 || c == 127) printf "\\u%04x", c
        else printf "%c", c
      }
    }'
}

# A JSON string (with the quotes) for one argument.
json_str() { printf '"%s"' "$(printf '%s' "$1" | json_escape)"; }

# Replace bytes that are not valid UTF-8 with "?", so a hostile name cannot break the JSON.
utf8_sanitize() {
  od -An -v -tx1 | LC_ALL=C awk '
    BEGIN { for (i = 0; i < 256; i++) h[sprintf("%02x", i)] = i }
    { for (i = 1; i <= NF; i++) b[++n] = h[$i] }
    END {
      i = 1
      while (i <= n) {
        c = b[i]
        if (c < 128) { printf "%c", c; i++; continue }
        need = 0
        if (c >= 194 && c <= 223) need = 1
        else if (c >= 224 && c <= 239) need = 2
        else if (c >= 240 && c <= 244) need = 3
        if (need == 0) { printf "?"; i++; continue }
        ok = 1
        for (j = 1; j <= need; j++) if (i + j > n || b[i + j] < 128 || b[i + j] > 191) ok = 0
        if (ok && need == 2) { if (c == 224 && b[i + 1] < 160) ok = 0; if (c == 237 && b[i + 1] >= 160) ok = 0 }
        if (ok && need == 3) { if (c == 240 && b[i + 1] < 144) ok = 0; if (c == 244 && b[i + 1] >= 144) ok = 0 }
        if (ok) { for (j = 0; j <= need; j++) printf "%c", b[i + j]; i += need + 1 }
        else { printf "?"; i++ }
      }
    }'
}

b64() {
  if command -v base64 >/dev/null 2>&1; then printf '%s' "$1" | base64 | tr -d '\n'
  else printf '%s' "$1" | openssl base64 -A
  fi
}

unb64() {
  if command -v base64 >/dev/null 2>&1; then base64 -d
  else openssl base64 -d -A
  fi
}

# Collect the destination items an action created or moved for the ownership post step. Each path is one JSON string;
# the result's `touched` array carries them to core, which re-encodes them for the service account.
touched=
touched_add() {
  [ -n "$touched" ] && touched="$touched,"
  touched="$touched$(json_str "$1")"
}

die_code() {
  code=$1
  msg=$2
  printf '{"error":%s}\n' "$(json_str "$msg")"
  printf 'ERROR: %s\n' "$msg" >&2
  exit "$code"
}

die() {
  die_code 1 "$1"
}

# The account this script runs as. `service` is the privileged service account, not root: every operation that
# needs root goes through `sudo -n`, and a host without passwordless sudo fails with a clear message.
is_elevated() { [ "${BOSUN_AS:-shell}" = service ]; }

require_sudo() {
  command -v sudo >/dev/null 2>&1 || die "elevated mode needs sudo, but sudo is not installed on the host"
  sudo -n true 2>/dev/null || die "elevated mode needs passwordless sudo (sudo -n), which this account does not have"
}

# Run a command as root in elevated mode, and as the current account otherwise.
priv() {
  if is_elevated; then require_sudo; sudo -n "$@"; else "$@"; fi
}

# Run a small sh command with one argument as root in elevated mode. The command text is fixed here, never built
# from a file name; the name reaches it as "$1".
priv_sh() {
  if is_elevated; then require_sudo; sudo -n sh -c "$1" sh "$2"; else sh -c "$1" sh "$2"; fi
}

# Remove a temporary file or folder a killed job left behind. Only names made by mktemp (six random characters),
# owned by this account (root in elevated mode), and older than the age limit are touched. A cancel can SIGKILL a
# script before its EXIT trap runs, so the next listing/archive/write/upload in the folder reaps it.
reap_stale_temps() {
  dir=$1
  pattern=$2
  minutes=${3:-60}
  owner=$(id -u)
  if is_elevated; then owner=0; fi
  find "$dir" -maxdepth 1 -name "$pattern" -user "$owner" -mmin +"$minutes" -print 2>/dev/null | while IFS= read -r stale; do
    priv rm -rf -- "$stale"
  done || true
}

# A job's temporary name carries its id, so a later listing can remove it when that job is no longer running. The job's
# pid file is written by core; a missing or dead pid means a SIGKILLed script left the temp behind.
job_suffix() {
  case "${BOSUN_JOB_ID:-}" in
    ''|*[!A-Za-z0-9-]*) printf '' ;;
    *) printf '.%s' "$BOSUN_JOB_ID" ;;
  esac
}

reap_dead_job_temps() {
  dir=$1
  kind=$2
  owner=$(id -u)
  if is_elevated; then owner=0; fi
  find "$dir" -maxdepth 1 -name ".bosun-$kind.*.??????" -user "$owner" -print 2>/dev/null | while IFS= read -r stale; do
    base=${stale##*/}
    job=${base#.bosun-"$kind".}
    job=${job%.??????}
    case "$job" in
      ????????-????-????-????-????????????) ;;
      *) continue ;;
    esac
    pidfile="$HOME/.bosun-job-$job.pid"
    [ -f "$pidfile" ] || pidfile="/tmp/bosun-job-$job.pid"
    if [ -f "$pidfile" ]; then
      pid=$(cat "$pidfile" 2>/dev/null)
      case "$pid" in
        ''|*[!0-9]*|0*) ;;
        *) if kill -0 "$pid" 2>/dev/null; then continue; fi ;;
      esac
    fi
    priv rm -rf -- "$stale"
  done || true
}

# A byte budget for JSON output. Core passes its stdout cap in BOSUN_MAX_OUTPUT_BYTES; keep a margin so the closing
# JSON is never clipped by that cap. Scripts called directly fall back to the default 256 KiB cap.
output_budget() {
  b=${BOSUN_MAX_OUTPUT_BYTES:-262144}
  case "$b" in ''|*[!0-9]*) b=262144 ;; esac
  b=$((b - 4096))
  [ "$b" -ge 4096 ] || b=4096
  printf '%s' "$b"
}

# Count stat records (RS = 0x1f) without being confused by newlines inside a name.
count_records() {
  LC_ALL=C awk -v rec="$LIST_REC" -v soh="$LIST_SOH" 'BEGIN { RS = rec } (substr($0, 1, 1) == soh || substr($0, 1, 1) == "\n" && substr($0, 2, 1) == soh) { n++ } END { print n + 0 }' "$1" 2>/dev/null
}

real_path() {
  if command -v realpath >/dev/null 2>&1; then realpath "$1" 2>/dev/null
  else readlink -f "$1" 2>/dev/null
  fi
}

# Member names from an uncompressed tar, read from its 512-byte headers. BusyBox tar strips a leading "../" from its
# own -t output, so the safety check cannot rely on that output alone; this reads the stored name before tar does.
tar_member_names() {
  f=$1
  n=0
  while :; do
    h=$(dd if="$f" bs=1 skip=$((n * 512)) count=100 2>/dev/null | tr '\000' '\n')
    [ -n "$h" ] || break
    printf '%s\n' "$h"
    sz=$(dd if="$f" bs=1 skip=$((n * 512 + 124)) count=12 2>/dev/null | tr -d '\000 ')
    case "$sz" in ''|*[!0-7]*) break ;; esac
    n=$((n + 1 + (0$sz + 511) / 512))
  done
}

if stat -c '%s' / >/dev/null 2>&1; then STAT_FMT=c; else STAT_FMT=f; fi

# The item an action just wrote can sit in a folder the service account cannot enter. Read its metadata through the
# same sudo as the write when passwordless sudo is available; a script that must keep working without sudo
# (apply_ownership) overrides these helpers after its own check.
if is_elevated && command -v sudo >/dev/null 2>&1 && sudo -n true 2>/dev/null; then READ_AS_ROOT=true; else READ_AS_ROOT=false; fi
read_cmd() { if [ "$READ_AS_ROOT" = true ]; then sudo -n "$@"; else "$@"; fi; }
stat_read() { # $1 = GNU format, $2 = BSD format, $3 = path
  if [ "$STAT_FMT" = c ]; then read_cmd stat -c "$1" "$3" 2>/dev/null; else read_cmd stat -f "$2" "$3" 2>/dev/null; fi
}

file_size() { stat_read '%s' '%z' "$1"; }
file_mtime() { stat_read '%Y' '%m' "$1"; }
file_mode() { stat_read '%a' '%Lp' "$1"; }
file_owner() { stat_read '%U' '%Su' "$1"; }
file_group() { stat_read '%G' '%Sg' "$1"; }
file_dev() { stat_read '%d' '%d' "$1"; }
file_inode() { stat_read '%d:%i' '%d:%i' "$1"; }
file_nlink() { stat_read '%h' '%l' "$1"; }

# Result values for the JSON. A read that still fails becomes 0 (numbers) or "" (text) and records a warning, so a
# result is never invalid JSON and never claims a success it could not confirm.
stat_warning=
stat_unreadable() { [ -n "$stat_warning" ] || stat_warning="the item's details could not be read"; }
stat_result() { # $1 = value, $2 = number|text
  STAT_VALUE=$1
  if [ "$2" = number ]; then
    case "$STAT_VALUE" in ''|*[!0-9]*) STAT_VALUE=0; stat_unreadable ;; esac
  elif [ -z "$STAT_VALUE" ]; then stat_unreadable
  fi
}
stat_size() { stat_result "$(file_size "$1")" number; }
stat_mtime() { stat_result "$(file_mtime "$1")" number; }
stat_mode() { stat_result "$(file_mode "$1")" text; }
stat_owner() { stat_result "$(file_owner "$1")" text; }
stat_group() { stat_result "$(file_group "$1")" text; }
stat_hash() { stat_result "$(hash_file "$1")" text; }

# Existence tests for the path checks. A script that can look as root (apply_ownership with passwordless sudo)
# overrides them, so an item inside a folder the current account cannot enter is still inspected.
path_exists() { [ -e "$1" ]; }
path_is_link() { [ -L "$1" ]; }
path_is_dir() { [ -d "$1" ]; }
path_is_file() { [ -f "$1" ]; }

# The mode a newly created file gets: 0666 with the process umask applied (usually 644). An overwritten file keeps
# its old mode instead; upload.sh chooses between the two.
default_file_mode() {
  u=$(umask)
  case "$u" in ''|*[!0-7]*) printf '644' ;; *) printf '%03o' $(( 0666 & ~0$u )) ;; esac
}

hash_file() {
  # A name with a newline makes sha256sum print a second line and prefix the digest with a backslash; keep the
  # digest line only, without that escape.
  if _h=$(command -v sha256sum); then read_cmd "$_h" -- "$1" 2>/dev/null | cut -d' ' -f1 | head -n 1 | sed 's/^\\//'
  elif _h=$(command -v shasum); then read_cmd "$_h" -a 256 -- "$1" 2>/dev/null | cut -d' ' -f1 | head -n 1 | sed 's/^\\//'
  elif _h=$(command -v sha256); then read_cmd "$_h" -q -- "$1" 2>/dev/null | head -n 1 | sed 's/^\\//'
  elif _h=$(command -v openssl); then read_cmd "$_h" dgst -sha256 -- "$1" 2>/dev/null | sed 's/.*= //' | head -n 1 | sed 's/^\\//'
  elif _h=$(command -v busybox); then read_cmd "$_h" sha256sum -- "$1" 2>/dev/null | cut -d' ' -f1 | head -n 1 | sed 's/^\\//'
  else return 1
  fi
}

# A safe Content-Type from the extension, refined by `file --mime-type` when present. HTML is never served as HTML.
mime_type() {
  f=$1; as_root=${2:-}
  case "${f##*.}" in
    png) t=image/png ;; jpg|jpeg) t=image/jpeg ;; gif) t=image/gif ;; webp) t=image/webp ;; svg) t=image/svg+xml ;;
    pdf) t=application/pdf ;; txt|log|md|conf|ini|cfg|yml|yaml|json|xml|csv|sh|py|js|ts|css|html|htm) t=text/plain ;;
    tar) t=application/x-tar ;; gz|tgz) t=application/gzip ;; xz|txz) t=application/x-xz ;; zip) t=application/zip ;;
    *) t=application/octet-stream ;;
  esac
  if command -v file >/dev/null 2>&1; then
    if [ -n "$as_root" ]; then ft=$(priv file --mime-type -b -- "$f" 2>/dev/null)
    else ft=$(file --mime-type -b -- "$f" 2>/dev/null)
    fi
    case "$ft" in text/html|application/xhtml+xml|image/svg+xml) ft=text/plain ;; esac
    [ -n "$ft" ] && t=$ft
  fi
  printf '%s' "$t"
}

# /boot is the Unraid flash drive. The ordinary file operations run as the shell account (or the service account for
# an elevated view) and must not reach it: only the read-only boot scripts (list_boot, info_boot, read_boot,
# download_boot) may, and core gates those on files.boot.
refuse_boot_view() {
  unraid_host || return 0
  br=${BOSUN_BOOT_DIR:-/boot}
  case "$1" in "$br"|"$br"/*) ERR="the Unraid flash drive (/boot) is only available through the read-only flash drive view"; return 1 ;; esac
  return 0
}

# Sets $jail from the action's parameter (default /) and makes sure it is a real folder.
setup_jail() {
  jail=${BOSUN_PARAM_jail:-/}
  case "$jail" in /*) ;; *) die "the allowed folder must be an absolute path" ;; esac
  j=$(real_path "$jail")
  [ -n "$j" ] || die "the allowed folder does not exist"
  [ -d "$j" ] || die "the allowed folder is not a folder"
  jail=$j
  refuse_boot_view "$jail" || die "$ERR"
}

jail_ok() {
  _jp=$1
  if [ "$jail" = / ]; then case "$_jp" in /*) return 0 ;; esac; return 1; fi
  case "$_jp" in "$jail"|"$jail"/*) return 0 ;; esac
  return 1
}

# Split an absolute path into PARENT (realpath of its parent) and BASE (the final component, kept as-is).
parent_of() {
  p=$1
  [ -n "$p" ] || { ERR="a path is required"; return 1; }
  case "$p" in /*) ;; *) ERR="the path must be absolute"; return 1 ;; esac
  PARENT=$(real_path "$(dirname -- "$p")")
  BASE=$(basename -- "$p")
  [ -n "$PARENT" ] || { ERR="the parent folder does not exist"; return 1; }
  case "$BASE" in ''|.|..) ERR="invalid name"; return 1 ;; esac
  refuse_boot_view "$PARENT" || return 1
  refuse_boot_view "$PARENT/$BASE" || return 1
  jail_ok "$PARENT" || { ERR="$p is outside the allowed folder"; return 1; }
  return 0
}

# Lstat semantics: keep the final component even when it is a symlink. Sets CHECKED and ITEM_LINK.
check_item() {
  # The jail root itself has no parent inside the jail; it is a valid item to inspect (destructive guards refuse it).
  if ! path_is_link "$1" && path_is_dir "$1" && [ "$(real_path "$1")" = "$jail" ]; then
    CHECKED=$jail; ITEM_LINK=false; return 0
  fi
  parent_of "$1" || return 1
  CHECKED="$PARENT/$BASE"
  if ! path_exists "$CHECKED" && ! path_is_link "$CHECKED"; then ERR="$1 does not exist"; return 1; fi
  ITEM_LINK=false
  path_is_link "$CHECKED" && ITEM_LINK=true
  return 0
}

# Follow semantics: resolve the final component and jail-check the target. Sets CHECKED.
check_follow() {
  # Resolve first: a path may name the jail root itself or use a symlinked prefix (/tmp -> /private/tmp).
  CHECKED=$(real_path "$1")
  if [ -n "$CHECKED" ] && jail_ok "$CHECKED"; then
    refuse_boot_view "$CHECKED" || return 1
    [ -e "$CHECKED" ] || { ERR="$1 does not exist"; return 1; }
    return 0
  fi
  parent_of "$1" || return 1
  candidate="$PARENT/$BASE"
  [ -e "$candidate" ] || {
    if [ -d "$PARENT" ] && [ ! -x "$PARENT" ]; then ERR="permission denied"; else ERR="$1 does not exist"; fi
    return 1
  }
  CHECKED=$(real_path "$candidate")
  [ -n "$CHECKED" ] || { ERR="$1 cannot be resolved"; return 1; }
  refuse_boot_view "$CHECKED" || return 1
  jail_ok "$CHECKED" || { ERR="$1 is outside the allowed folder"; return 1; }
  return 0
}

# Kept as the follow variant for datasets that read a path (list, roots, read, download, archive listing).
check_existing() { check_follow "$@"; }

# Sets CHECKED to the real parent joined with a new name; the destination itself may not exist yet.
check_dest() {
  # A destination that already is the jail root is valid; a new name is checked through its real parent.
  if [ -d "$1" ] && [ "$(real_path "$1")" = "$jail" ]; then CHECKED=$jail; return 0; fi
  parent_of "$1" || return 1
  CHECKED="$PARENT/$BASE"
  if [ -e "$CHECKED" ] || [ -L "$CHECKED" ]; then
    _rp=$(real_path "$CHECKED")
    [ -n "$_rp" ] && { refuse_boot_view "$_rp" || return 1; }
  fi
  return 0
}

# Refuse destructive operations on /, the jail root, an ancestor of the jail, a mount point and the account's home
# when the jail is that home. Call after setup_jail and check_item, with the item path in $1.
refuse_destructive() {
  p=$1
  [ "$p" = / ] && { ERR="refusing to change /"; return 1; }
  [ "$p" = "$jail" ] && { ERR="refusing to change the allowed folder itself"; return 1; }
  if [ "$jail" != / ]; then
    case "$jail" in "$p"/*) ERR="refusing to change an ancestor of the allowed folder"; return 1 ;; esac
  fi
  if [ -n "${HOME:-}" ] && [ "$p" = "$HOME" ]; then
    ERR="refusing to change the account's home folder"; return 1
  fi
  parent=$(dirname -- "$p")
  if path_is_dir "$p" && ! path_is_link "$p" && [ "$(file_dev "$p")" != "$(file_dev "$parent")" ]; then
    ERR="refusing to change a mount point"; return 1
  fi
  return 0
}

# Refuse a destination that would replace the source itself: the same item, an ancestor of it (the destination
# contains the source), a path inside it, or another name for the same file. A real path catches a symlinked parent
# and a symlink to the source; the device and inode catch a hard link. Call before anything is removed.
refuse_self_replace() { # $1 source, $2 destination, $3 verb for the message
  _s=$1; _d=$2; _v=${3:-changed}
  _rs=$(real_path "$_s"); [ -n "$_rs" ] || _rs=$_s
  _rd=$(real_path "$_d"); [ -n "$_rd" ] || _rd=$_d
  case "$_rs" in //*) _rs=${_rs#/} ;; esac
  case "$_rd" in //*) _rd=${_rd#/} ;; esac
  if [ "$_rs" = "$_rd" ]; then ERR="the destination is the same file as the source"; return 1; fi
  case "$_rs" in "$_rd"/*) ERR="the destination contains the item being $_v"; return 1 ;; esac
  case "$_rd" in "$_rs"/*) ERR="a folder cannot be $_v into itself"; return 1 ;; esac
  if [ -e "$_d" ] || [ -L "$_d" ]; then
    _is=$(file_inode "$_s"); _id=$(file_inode "$_d")
    if [ -n "$_is" ] && [ "$_is" = "$_id" ]; then ERR="the destination is the same file as the source"; return 1; fi
  fi
  return 0
}

# Signal and EXIT cleanup. More than one helper may need to undo something (a replacement aside, a temporary file),
# so hooks are registered by name and one trap runs them all; a later helper no longer hides an earlier trap.
BOSUN_CLEANUP_HOOKS=

cleanup_add() { # $1 function name, registered once
  case " $BOSUN_CLEANUP_HOOKS " in
    *" $1 "*) ;;
    *) BOSUN_CLEANUP_HOOKS="$BOSUN_CLEANUP_HOOKS $1" ;;
  esac
}

cleanup_run() {
  for _hook in $BOSUN_CLEANUP_HOOKS; do "$_hook"; done
}

cleanup_trap() { trap 'cleanup_run; exit 1' 1 2 15; trap 'cleanup_run' 0; }

# Replace an existing destination without ever losing it. The old item is renamed aside in its own folder, the new
# one takes its place, and the aside copy is deleted only once the replacement is in place. A failed move is never
# deleted: it may hold the only copy of files the move already removed from the source, so it is kept under a
# "(partial)" name (or where it is) and the old item is put back. A copy leaves the source untouched, so its partial
# destination can be removed.
REPLACE_ASIDE=
REPLACE_DEST=
REPLACE_ACTIVE=
REPLACE_MODE=copy
REPLACE_NOTE=

replace_aside_name() { # $1 destination; sets REPLACE_ASIDE to a free sibling name
  _dir=${1%/*}
  [ -n "$_dir" ] || _dir=/
  _i=0
  while [ "$_i" -lt 100 ]; do
    _i=$((_i + 1))
    _cand="$_dir/.bosun-replace.$$.$_i"
    if [ ! -e "$_cand" ] && [ ! -L "$_cand" ]; then REPLACE_ASIDE=$_cand; return 0; fi
  done
  ERR="cannot replace the destination"
  return 1
}

replace_sibling_name() { # $1 destination, $2 label; sets REPLACE_NAME to a free sibling
  _dir=${1%/*}
  [ -n "$_dir" ] || _dir=/
  _base=${1##*/}
  _n=0
  REPLACE_NAME="$_dir/$_base ($2)"
  while [ -e "$REPLACE_NAME" ] || [ -L "$REPLACE_NAME" ]; do
    _n=$((_n + 1))
    [ "$_n" -gt 999 ] && return 1
    REPLACE_NAME="$_dir/$_base ($2 $_n)"
  done
  return 0
}

replace_begin() { # $1 existing destination
  replace_aside_name "$1" || return 1
  REPLACE_DEST=$1
  if ! priv mv -- "$1" "$REPLACE_ASIDE"; then
    REPLACE_ASIDE=
    ERR="cannot replace the destination"
    return 1
  fi
  return 0
}

replace_commit() {
  REPLACE_ACTIVE=
  REPLACE_DEST=
  [ -n "$REPLACE_ASIDE" ] || return 0
  _a=$REPLACE_ASIDE
  REPLACE_ASIDE=
  if [ -d "$_a" ] && [ ! -L "$_a" ]; then priv rm -rf -- "$_a" || true
  else priv rm -f -- "$_a" || true
  fi
}

# Undo a failed placement. A move keeps the new destination, because a cross-device move can copy everything and then
# fail while removing the source. If the old item was moved aside, the partial copy is renamed to a free "(partial)"
# name and the old item goes back to its name. A copy only removes its partial destination when an old item was moved
# aside; with nothing aside, what was copied is left for the person and the error is reported.
replace_abandon() { # $1 move|copy; sets REPLACE_NOTE
  _mode=${1:-copy}
  _dest=$REPLACE_DEST
  _aside=$REPLACE_ASIDE
  REPLACE_ACTIVE=
  REPLACE_ASIDE=
  REPLACE_DEST=
  REPLACE_NOTE=
  _partial=
  _old=
  _has_dest=false
  if [ -n "$_dest" ]; then
    if [ -e "$_dest" ] || [ -L "$_dest" ]; then _has_dest=true; fi
  fi
  if [ "$_mode" = copy ]; then
    if [ -n "$_aside" ] && [ "$_has_dest" = true ]; then
      if ! priv rm -rf -- "$_dest" >/dev/null 2>&1; then _partial=$_dest; fi
    fi
  else
    if [ "$_has_dest" = true ]; then
      _partial=$_dest
      if [ -n "$_aside" ] && replace_sibling_name "$_dest" partial; then
        if priv mv -- "$_dest" "$REPLACE_NAME" >/dev/null 2>&1; then _partial=$REPLACE_NAME; fi
      fi
    fi
  fi
  if [ -n "$_aside" ]; then
    if [ -z "$_dest" ]; then _old="kept at $_aside"
    elif [ -n "$_partial" ] && [ "$_partial" = "$_dest" ]; then _old="kept at $_aside"
    elif priv mv -- "$_aside" "$_dest" >/dev/null 2>&1; then _old="restored to $_dest"
    else _old="kept at $_aside"
    fi
  fi
  if [ -n "$_partial" ]; then REPLACE_NOTE="the partial copy was kept at $_partial"; fi
  if [ -n "$_old" ]; then
    if [ -n "$REPLACE_NOTE" ]; then REPLACE_NOTE="$REPLACE_NOTE; the old item was $_old"
    else REPLACE_NOTE="the old item was $_old"; fi
  fi
}

replace_restore() {
  [ -n "$REPLACE_ACTIVE" ] || return 0
  replace_abandon "${REPLACE_MODE:-copy}"
}

replace_cleanup() { replace_restore; }
replace_trap() { cleanup_add replace_cleanup; cleanup_trap; }

# True when the caller sent one source path (`path`), rather than the newline-separated `paths` list. A single path may
# contain a newline itself, so the scripts use this instead of trying to split `paths`.
single_source_path() {
  [ -n "${BOSUN_PARAM_path:-}" ] || return 1
  [ -z "${BOSUN_PARAM_paths:-}" ] && return 0
  [ "$BOSUN_PARAM_path" = "$BOSUN_PARAM_paths" ]
}

valid_name() {
  n=$1
  [ -n "$n" ] || return 1
  case "$n" in .|..) return 1 ;; */*) return 1 ;; esac
  [ "${#n}" -le 255 ] || return 1
  return 0
}

# A free name in $1 for $2, used by the "keep both" conflict choice: "name (1).ext".
unique_path() {
  d=$1; n=$2; base=$n; ext=
  case "$n" in *.*) base=${n%.*}; ext=.${n##*.} ;; esac
  i=1
  while [ -e "$d/$n" ] || [ -L "$d/$n" ]; do
    n="$base ($i)$ext"; i=$((i + 1))
    [ "$i" -gt 999 ] && return 1
  done
  printf '%s' "$n"
}

# One row of a listing. $p is an existing path; $LIST_DIR is the folder it came from (for the mount check).
emit_item() {
  p=$1
  raw=${p##*/}
  name=$(printf '%s' "$raw" | utf8_sanitize)
  invalid=false
  [ "$name" = "$raw" ] || invalid=true
  if [ "$invalid" = true ]; then name="$name~$(printf '%s' "$raw" | cksum | cut -d' ' -f1)"; fi
  if [ -L "$p" ]; then
    kind="link"; target=$(readlink "$p" 2>/dev/null); broken=false; [ -e "$p" ] || broken=true
  elif [ -d "$p" ]; then kind="dir"; target=; broken=false
  elif [ -f "$p" ]; then kind="file"; target=; broken=false
  else kind="other"; target=; broken=false
  fi
  hidden=false; case "$raw" in .*) hidden=true ;; esac
  mount=false
  if [ "$kind" = dir ] && [ -n "$LIST_DIR" ] && [ "$p" != "$LIST_DIR" ]; then
    [ "$(file_dev "$p")" != "$(file_dev "$LIST_DIR")" ] && mount=true
  fi
  size=0; [ "$kind" = file ] && size=$(file_size "$p")
  mtime=$(file_mtime "$p"); mode=$(file_mode "$p"); owner=$(file_owner "$p"); group=$(file_group "$p")
  printf '{"name":%s,"name_b64":"%s","kind":"%s","size":%s,"modified":%s,"mode":%s,"owner":%s,"group":%s' \
    "$(json_str "$name")" "$(b64 "$raw")" "$kind" "${size:-0}" "${mtime:-0}" \
    "$(json_str "${mode:-}")" "$(json_str "${owner:-}")" "$(json_str "${group:-}")"
  [ -n "$target" ] && printf ',"target":%s' "$(json_str "$target")"
  [ "$hidden" = true ] && printf ',"hidden":true'
  [ "$mount" = true ] && printf ',"mount":true'
  [ "$broken" = true ] && printf ',"broken":true'
  [ "$invalid" = true ] && printf ',"invalid":true'
  [ -n "${LIST_PATH:-}" ] && [ "$invalid" = false ] && printf ',"path":%s' "$(json_str "$LIST_PATH")"
  printf '}\n'
}

# A listing is one stat pass over the folder and one awk pass over its records. The stat fields are separated by
# US (0x1f) and records by RS (0x1e), so a name with a newline stays inside one record; a name that contains either
# byte makes awk fail and the caller falls back to the older per-item path. The awk program does the JSON escape,
# UTF-8 check, base64, link target and mount check in the same pass.
LIST_SEP=$(printf '\036')
LIST_REC=$(printf '\037')
LIST_SOH=$(printf '\001')
LIST_FMT="${LIST_SOH}%n${LIST_SEP}%s${LIST_SEP}%Y${LIST_SEP}%a${LIST_SEP}%U${LIST_SEP}%G${LIST_SEP}%F${LIST_SEP}%d${LIST_SEP}%N${LIST_REC}"

if [ -z "${LIST_AWK:-}" ]; then
  LIST_AWK=$(cat <<'BOSUN_LIST_AWK'
BEGIN {
  RS = rec
  for (i = 1; i < 256; i++) ord[sprintf("%c", i)] = i
  b64chars = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/"
  if (blocked_inodes != "") {
    # RS is the record marker (\\036) for the listing; read the inode file by newline instead.
    saved_rs = RS; RS = "\n"
    while ((getline line < blocked_inodes) > 0) { sub(/\r$/, "", line); if (line != "") blocked[line] = 1 }
    close(blocked_inodes); RS = saved_rs
  }
  if (block_specs != "") nspec = split(block_specs, specarr, "\n")
}
# A shell glob with only * and ? (the block list uses no character classes).
function fnmatch(p, s,   i,j,star,mark) {
  i = 1; j = 1; star = 0; mark = 0
  while (j <= length(s)) {
    if (i <= length(p) && (substr(p, i, 1) == "?" || substr(p, i, 1) == substr(s, j, 1))) { i++; j++; continue }
    if (i <= length(p) && substr(p, i, 1) == "*") { star = i; mark = j; i++; continue }
    if (star) { i = star + 1; mark++; j = mark; continue }
    return 0
  }
  while (i <= length(p) && substr(p, i, 1) == "*") i++
  return i > length(p)
}
function glob_match(pat, r,   pd,pb,rd,rb) {
  if (index(pat, "/") > 0) {
    pd = pat; sub(/\/[^\/]*$/, "", pd); pb = pat; sub(/^.*\//, "", pb)
    rd = r; sub(/\/[^\/]*$/, "", rd); rb = r; sub(/^.*\//, "", rb)
    if (rd != pd) return 0
    return fnmatch(pb, rb)
  }
  rb = r; sub(/^.*\//, "", rb)
  return fnmatch(pat, rb)
}
# The same rules as boot_name_blocked in the shell, for the listing: vfat is case-insensitive, so lower-case first.
function boot_blocked_name(rel,   r,base,rest,i,spec,kind,pat) {
  r = tolower(rel)
  for (i = 1; i <= nspec; i++) {
    spec = specarr[i]
    if (spec == "") continue
    kind = substr(spec, 1, 1); pat = substr(spec, 3)
    if (kind == "f") { if (r == pat) return 1 }
    else if (kind == "d") { if (r == pat || index(r, pat "/") == 1) return 1 }
    else if (kind == "g") { if (glob_match(pat, r)) return 1 }
    else if (kind == "n") {
      rest = r
      while (rest != "") {
        base = rest; sub(/\/.*/, "", base)
        if (index(base, pat) > 0) return 1
        if (index(rest, "/") == 0) break
        sub(/^[^\/]*\//, "", rest)
      }
    }
  }
  return 0
}
function b64(s,   n,i,a,b,c,out) {
  n = length(s); out = ""
  for (i = 1; i <= n; i += 3) {
    a = ord[substr(s, i, 1)]
    b = (i + 1 <= n) ? ord[substr(s, i + 1, 1)] : 0
    c = (i + 2 <= n) ? ord[substr(s, i + 2, 1)] : 0
    out = out substr(b64chars, int(a / 4) + 1, 1) substr(b64chars, (a % 4) * 16 + int(b / 16) + 1, 1)
    out = out ((i + 1 <= n) ? substr(b64chars, (b % 16) * 4 + int(c / 64) + 1, 1) : "=")
    out = out ((i + 2 <= n) ? substr(b64chars, c % 64 + 1, 1) : "=")
  }
  return out
}
function utf8ok(s,   i,n,c,need,j,v,ok) {
  n = length(s); i = 1
  while (i <= n) {
    c = ord[substr(s, i, 1)]
    if (c < 128) { i++; continue }
    need = 0
    if (c >= 194 && c <= 223) need = 1
    else if (c >= 224 && c <= 239) need = 2
    else if (c >= 240 && c <= 244) need = 3
    if (need == 0) return 0
    ok = 1
    for (j = 1; j <= need; j++) {
      if (i + j > n) { ok = 0; break }
      v = ord[substr(s, i + j, 1)]
      if (v < 128 || v > 191) { ok = 0; break }
    }
    if (ok && need == 2) {
      v = ord[substr(s, i + 1, 1)]
      if ((c == 224 && v < 160) || (c == 237 && v >= 160)) ok = 0
    }
    if (ok && need == 3) {
      v = ord[substr(s, i + 1, 1)]
      if ((c == 240 && v < 144) || (c == 244 && v >= 144)) ok = 0
    }
    if (!ok) return 0
    i += need + 1
  }
  return 1
}
function sanitize(s,   i,n,c,need,j,v,ok,out) {
  n = length(s); i = 1; out = ""
  while (i <= n) {
    c = ord[substr(s, i, 1)]
    if (c < 128) { out = out substr(s, i, 1); i++; continue }
    need = 0
    if (c >= 194 && c <= 223) need = 1
    else if (c >= 224 && c <= 239) need = 2
    else if (c >= 240 && c <= 244) need = 3
    ok = need > 0
    if (ok) for (j = 1; j <= need; j++) {
      if (i + j > n) { ok = 0; break }
      v = ord[substr(s, i + j, 1)]
      if (v < 128 || v > 191) { ok = 0; break }
    }
    if (ok && need == 2) { v = ord[substr(s, i + 1, 1)]; if ((c == 224 && v < 160) || (c == 237 && v >= 160)) ok = 0 }
    if (ok && need == 3) { v = ord[substr(s, i + 1, 1)]; if ((c == 240 && v < 144) || (c == 244 && v >= 144)) ok = 0 }
    if (ok) { for (j = 0; j <= need; j++) out = out substr(s, i + j, 1); i += need + 1 }
    else { out = out "?"; i++ }
  }
  return out
}
function jesc(s,   i,n,c,out) {
  n = length(s); out = ""
  for (i = 1; i <= n; i++) {
    c = ord[substr(s, i, 1)]
    if (c == 34) out = out "\\\""
    else if (c == 92) out = out "\\\\"
    else if (c == 8) out = out "\\b"
    else if (c == 9) out = out "\\t"
    else if (c == 10) out = out "\\n"
    else if (c == 12) out = out "\\f"
    else if (c == 13) out = out "\\r"
    else if (c < 32 || c == 127) out = out sprintf("\\u%04x", c)
    else out = out substr(s, i, 1)
  }
  return out
}
function jq(s) { return "\"" jesc(s) "\"" }
function shq(s) { gsub(/'/, "'\\''", s); return "'" s "'" }
function cksumof(s,   cmd,line,a) {
  cmd = "printf '%s' " shq(s) " | cksum"
  if ((cmd | getline line) <= 0) { close(cmd); return "0" }
  close(cmd); split(line, a, " "); return a[1]
}
{
  rec = $0
  if (substr(rec, 1, 1) == "\n") rec = substr(rec, 2)
  # stat writes one newline after the last record; RS leaves it as an empty final record.
  if (rec == "") next
  if (substr(rec, 1, 1) != soh) { bad = 1; exit 3 }
  rec = substr(rec, 2)
  nf = split(rec, f, sep)
  if (nf != target_field) { bad = 1; exit 3 }
  full = f[1]; raw = full; sub(/^.*\//, "", raw)
  ft = f[7]; kind = "other"
  if (ft == "directory") kind = "dir"
  else if (ft == "regular file" || ft == "regular empty file") kind = "file"
  else if (ft == "symbolic link") kind = "link"
  else if (ft == "fifo" || ft == "socket" || ft == "character special file" || ft == "block special file") kind = "other"
  if (want_kind != "any" && kind != want_kind) next
  size = (kind == "file") ? (f[2] + 0) : 0
  mtime = f[3] + 0
  if (kind == "file") {
    if (min_size > 0 && size < min_size) next
    if (max_size > 0 && size > max_size) next
  }
  if (since > 0 && mtime < since) next
  if (limit > 0 && emitted >= limit) { more = 1; exit 42 }
  disp = raw; invalid = 0
  if (!utf8ok(raw)) { disp = sanitize(raw) "~" cksumof(raw); invalid = 1 }
  target = ""; broken = 0
  if (kind == "link") {
    target = f[target_field]
    sub(/^.* -> /, "", target)
    if (substr(target, 1, 1) == "'" || substr(target, 1, 1) == "\"") target = substr(target, 2)
    if (substr(target, length(target), 1) == "'" || substr(target, length(target), 1) == "\"") target = substr(target, 1, length(target) - 1)
    broken = (system("test -e " shq(full)) != 0) ? 1 : 0
  }
  row = sprintf("{\"name\":%s,\"name_b64\":\"%s\",\"kind\":\"%s\",\"size\":%s,\"modified\":%s,\"mode\":%s,\"owner\":%s,\"group\":%s", jq(disp), b64(raw), kind, size, mtime, jq(f[4]), jq(f[5]), jq(f[6]))
  if (mode == "search" && utf8ok(full)) row = row sprintf(",\"path\":%s", jq(full))
  if (target != "") row = row sprintf(",\"target\":%s", jq(target))
  if (substr(raw, 1, 1) == ".") row = row ",\"hidden\":true"
  if (kind == "dir" && full != dir && f[8] != parent_dev) row = row ",\"mount\":true"
  if (broken) row = row ",\"broken\":true"
  if (invalid) row = row ",\"invalid\":true"
  if (inode_field > 0) {
    rel = full
    if (boot_root != "" && substr(rel, 1, length(boot_root) + 1) == boot_root "/") rel = substr(rel, length(boot_root) + 2)
    if (boot_blocked_name(rel) || (f[inode_field] in blocked)) row = row ",\"blocked\":true"
  }
  row = row "}"
  if (max_bytes > 0 && bytes + length(row) + (emitted ? 1 : 0) > max_bytes) { more = 1; exit 42 }
  if (emitted++) printf ","
  printf "%s", row
  bytes += length(row) + (emitted > 1 ? 1 : 0)
  if (mode != "list" && limit > 0 && emitted % 100 == 0) printf "PROGRESS %d/%d\n", emitted, limit > "/dev/stderr"
}
END { if (bad) exit 3 }
BOSUN_LIST_AWK
)
fi

# Emit comma-separated JSON items from stat records on stdin. $1 dir, $2 parent device, $3 kind filter (any/file/dir/link),
# $4 min size, $5 max size, $6 modified since, $7 limit (0 = none), $8 mode (list or search).
# Exit 42 means the list hit its limit with more entries waiting; exit 3 means a record could not be parsed.
emit_stat_items() {
  dir=$1; parent_dev=$2; want_kind=$3; min_size=$4; max_size=$5; since=$6; limit=$7; mode=$8; max_bytes=${9:-0}
  LC_ALL=C awk -v dir="$dir" -v parent_dev="$parent_dev" -v want_kind="$want_kind" \
    -v min_size="$min_size" -v max_size="$max_size" -v since="$since" -v limit="$limit" -v mode="$mode" \
    -v max_bytes="$max_bytes" -v sep="$LIST_SEP" -v rec="$LIST_REC" -v soh="$LIST_SOH" \
    -v target_field=9 -v inode_field=0 "$LIST_AWK"
}

# The flash drive listing adds the device and inode (%d:%i) before the link target, so the same awk can mark a
# blocked name or a blocked inode (a vfat short-name alias resolves to the same inode).
BOOT_LIST_FMT="${LIST_SOH}%n${LIST_SEP}%s${LIST_SEP}%Y${LIST_SEP}%a${LIST_SEP}%U${LIST_SEP}%G${LIST_SEP}%F${LIST_SEP}%d${LIST_SEP}%d:%i${LIST_SEP}%N${LIST_REC}"

# $1 dir, $2 parent device, $3 limit, $4 max bytes. BOOT_ROOT, BOOT_BLOCKED_INODES and BOOT_BLOCKED must be set.
emit_boot_stat_items() {
  dir=$1; parent_dev=$2; limit=$3; max_bytes=$4
  LC_ALL=C awk -v dir="$dir" -v parent_dev="$parent_dev" -v want_kind=any \
    -v min_size=0 -v max_size=0 -v since=0 -v limit="$limit" -v mode=list \
    -v max_bytes="$max_bytes" -v sep="$LIST_SEP" -v rec="$LIST_REC" -v soh="$LIST_SOH" \
    -v target_field=10 -v inode_field=9 -v boot_root="$BOOT_ROOT" \
    -v blocked_inodes="$BOOT_BLOCKED_INODES" -v block_specs="$BOOT_BLOCKED" "$LIST_AWK"
}

# ---- Unraid ----------------------------------------------------------------------------------------------------
# Unraid runs from RAM and installs /etc/unraid-version; the flash drive is the only persistent disk. Tests point
# BOSUN_UNRAID_VERSION_FILE, BOSUN_UNRAID_STATE_DIR and BOSUN_UNRAID_MNT at a fake tree.
unraid_host() { [ -f "${BOSUN_UNRAID_VERSION_FILE:-/etc/unraid-version}" ]; }

# started | stopped | unknown, from var.ini. mdState is STARTED while the array runs and fsState is Started once
# its filesystems are mounted; an unreadable state file leaves the answer unknown.
unraid_array_state() {
  if [ -n "${BOSUN_UNRAID_STATE_DIR:-}" ]; then
    ini=$BOSUN_UNRAID_STATE_DIR/var.ini
  else
    ini=/usr/local/emhttp/state/var.ini
    [ -r "$ini" ] || ini=/var/local/emhttp/var.ini
  fi
  [ -r "$ini" ] || { printf 'unknown'; return 0; }
  md=$(sed -n 's/^[[:space:]]*mdState="\([^"]*\)".*/\1/p' "$ini" 2>/dev/null | head -n 1)
  fs=$(sed -n 's/^[[:space:]]*fsState="\([^"]*\)".*/\1/p' "$ini" 2>/dev/null | head -n 1)
  [ -n "$md" ] || { printf 'unknown'; return 0; }
  if [ "$md" = STARTED ] && [ "$fs" = Started ]; then printf 'started'; else printf 'stopped'; fi
}

# The Unraid view a path belongs to: user (/mnt/user, /mnt/user0), array (/mnt/diskN or a pool mount), or other.
unraid_view() {
  mnt=${BOSUN_UNRAID_MNT:-/mnt}
  case "$1" in
    "$mnt"/user|"$mnt"/user/*|"$mnt"/user0|"$mnt"/user0/*) printf 'user'; return 0 ;;
  esac
  case "$1" in
    "$mnt"/*) ;;
    *) printf 'other'; return 0 ;;
  esac
  rest=${1#"$mnt"/}
  first=${rest%%/*}
  case "$first" in
    ''|disks|remotes|addons|rootshare) printf 'other'; return 0 ;;
  esac
  printf 'array'
}

# A copy or move that reaches one file through /mnt/user and /mnt/diskN at the same time is the Unraid data-loss trap.
refuse_mixed_views() {
  unraid_host || return 0
  _sv=$(unraid_view "$1"); _dv=$(unraid_view "$2")
  if { [ "$_sv" = user ] && [ "$_dv" = array ]; } || { [ "$_sv" = array ] && [ "$_dv" = user ]; }; then
    ERR="Do not mix /mnt/user and /mnt/diskN paths in one copy or move: Unraid can lose data when the same file is reached through both."
    return 1
  fi
  return 0
}

# Is the folder a mount point? Tests list the folders they want treated as mounts in BOSUN_UNRAID_MOUNTS.
is_mount_point() {
  if [ -n "${BOSUN_UNRAID_MOUNTS:-}" ]; then
    _old_ifs=$IFS; IFS='
'
    for _mp in $BOSUN_UNRAID_MOUNTS; do
      if [ "$_mp" = "$1" ]; then IFS=$_old_ifs; return 0; fi
    done
    IFS=$_old_ifs
    return 1
  fi
  if command -v mountpoint >/dev/null 2>&1; then
    mountpoint -q "$1" >/dev/null 2>&1 && return 0
    return 1
  fi
  _dev=$(file_dev "$1"); _parent_dev=$(file_dev "$(dirname -- "$1")")
  [ -n "$_dev" ] && [ -n "$_parent_dev" ] && [ "$_dev" != "$_parent_dev" ]
}

# ---- Unraid flash drive (/boot) ---------------------------------------------------------------------------------
# The flash drive is vfat: root-only, case-insensitive, and it resolves 8.3 short-name aliases. A name check alone
# is bypassable, so every blocked path that exists is also recorded by device and inode, and a request is refused
# when its canonical target (or any directory above it) has one of those inodes. Every read goes through `priv`
# (`sudo -n` in the service account), never through a root SSH login. Names only: content is never logged.
#
# One list, in one place: f = exact file, d = directory tree, g = glob (anywhere, or a path with a folder), n = a
# case-insensitive substring of the file name. Matching is case-insensitive because vfat is.
BOOT_BLOCKED='f:config/shadow
f:config/passwd
f:config/smbpasswd
f:config/group
d:config/ssh
d:config/wireguard
d:config/ssl
d:config/plugins/dynamix.my.servers
d:config/plugins/dockerman/templates-user
d:config/plugins/compose.manager
d:config/rclone
g:*.key
g:*.tdb
g:*.pem
g:*.crt
g:*.p12
g:*.pfx
g:*.env
g:.env
g:myservers.cfg
g:id_rsa*
g:id_ed25519*
g:id_ecdsa*
g:id_dsa*
g:ssh_host_*
n:password
n:passwd
n:secret
n:token
n:credential
n:apikey
n:api_key
n:private'

# Resolve a path as the service account: /boot is root-only, so even readlink -f must run through sudo -n.
boot_real_path() {
  priv_sh 'if command -v realpath >/dev/null 2>&1; then realpath "$1" 2>/dev/null; else readlink -f "$1" 2>/dev/null; fi' "$1"
}

boot_root_path() {
  b=${BOSUN_BOOT_DIR:-/boot}
  b=$(boot_real_path "$b") || return 1
  [ -n "$b" ] && boot_is_dir "$b" || return 1
  printf '%s' "$b"
}

# Refuse anything that is not an Unraid host, then record the inodes of the blocked paths that exist.
boot_setup() {
  is_elevated || die "reading /boot needs the service account"
  unraid_host || die "not an Unraid host: /boot is the Unraid flash drive"
  BOOT_ROOT=$(boot_root_path) || die "/boot is not available on this host"
  boot_prepare
}

# vfat ignores trailing dots and spaces and collapses //; strip them before comparing, and refuse any .. component.
boot_norm() {
  p=$1
  [ -n "$p" ] || { ERR="a path is required"; return 1; }
  case "$p" in /*) ;; *) ERR="the path must be absolute"; return 1 ;; esac
  case "/$p/" in */../*) ERR="$p is outside /boot"; return 1 ;; esac
  p=$(printf '%s' "$p" | sed -e 's/[. ]\{1,\}\([/]\)/\1/g' -e 's/[. ]\{1,\}$//' -e 's#//*#/#g')
  [ -n "$p" ] || p=/
  case "/$p/" in */../*) ERR="$p is outside /boot"; return 1 ;; esac
  BOOT_NORM=$p
  return 0
}

boot_under() { [ "$1" = "$BOOT_ROOT" ] && return 0; case "$1" in "$BOOT_ROOT"/*) return 0 ;; esac; return 1; }
boot_rel() { case "$1" in "$BOOT_ROOT") printf '' ;; "$BOOT_ROOT"/*) printf '%s' "${1#"$BOOT_ROOT"/}" ;; *) return 1 ;; esac; }
boot_lower() { printf '%s' "$1" | tr 'ABCDEFGHIJKLMNOPQRSTUVWXYZ' 'abcdefghijklmnopqrstuvwxyz'; }

boot_glob() {
  pat=$1; r=$2
  case "$pat" in
    */*) pd=${pat%/*}; pb=${pat##*/}; rd=${r%/*}; rb=${r##*/}
         [ "$rd" = "$pd" ] || return 1
         case "$rb" in $pb) return 0 ;; esac ;;
    *) case "${r##*/}" in $pat) return 0 ;; esac ;;
  esac
  return 1
}

boot_name_blocked() {
  r=$(boot_lower "$1")
  rest=$r
  while IFS= read -r spec; do
    [ -n "$spec" ] || continue
    kind=${spec%%:*}; pat=${spec#*:}
    case "$kind" in
      f) [ "$r" = "$pat" ] && return 0 ;;
      d) case "$r" in "$pat"|"$pat"/*) return 0 ;; esac ;;
      g) boot_glob "$pat" "$r" && return 0 ;;
      n)
        # A sensitive word anywhere in a component blocks it and everything under it (a token/ folder).
        rest=$r
        while [ -n "$rest" ]; do
          base=${rest%%/*}
          case "$base" in *"$pat"*) return 0 ;; esac
          case "$rest" in */*) rest=${rest#*/} ;; *) rest= ;; esac
        done ;;
    esac
  done <<EOF
$BOOT_BLOCKED
EOF
  return 1
}

# One root pass records every blocked inode that exists, including glob matches anywhere under /boot.
boot_cleanup() { rm -f "$BOOT_BLOCKED_INODES"; }

boot_prepare() {
  BOOT_BLOCKED_INODES=$(mktemp 2>/dev/null) || die "cannot write a temporary file"
  cleanup_add boot_cleanup
  cleanup_trap
  # The list holds globs; keep the shell from expanding them while it splits the lines into arguments.
  set -f
  priv sh -c '
    root=$1; shift
    for spec in "$@"; do
      kind=${spec%%:*}; pat=${spec#*:}
      case "$kind" in
        f|d)
          p=$root/$pat
          if [ -e "$p" ] || [ -L "$p" ]; then stat -c "%d:%i" -- "$p" 2>/dev/null; fi ;;
        g)
          case "$pat" in
            */*)
              for p in "$root"/$pat; do
                if [ -e "$p" ] || [ -L "$p" ]; then stat -c "%d:%i" -- "$p" 2>/dev/null; fi
              done ;;
            *)
              find "$root" -name "$pat" -print 2>/dev/null | while IFS= read -r p; do
                stat -c "%d:%i" -- "$p" 2>/dev/null
              done ;;
          esac ;;
        n)
          # Record a component whose name contains the word, so its short 8.3 alias resolves to the same inode.
          find "$root" -print 2>/dev/null | while IFS= read -r p; do
            b=${p##*/}
            b=$(printf '%s' "$b" | tr 'ABCDEFGHIJKLMNOPQRSTUVWXYZ' 'abcdefghijklmnopqrstuvwxyz')
            case "$b" in *"$pat"*) stat -c "%d:%i" -- "$p" 2>/dev/null ;; esac
          done ;;
      esac
    done
  ' sh "$BOOT_ROOT" $BOOT_BLOCKED > "$BOOT_BLOCKED_INODES" || true
  set +f
}

boot_inode_blocked() {
  [ -n "$1" ] || return 1
  [ -s "$BOOT_BLOCKED_INODES" ] || return 1
  LC_ALL=C grep -qxF "$1" "$BOOT_BLOCKED_INODES" 2>/dev/null
}

boot_stat_ino() { priv stat -c '%d:%i' -- "$1" 2>/dev/null; }
boot_stat() { priv stat -c "$1" -- "$2" 2>/dev/null; }
boot_is_file() { priv sh -c '[ -f "$1" ]' sh "$1"; }
boot_is_dir() { priv sh -c '[ -d "$1" ]' sh "$1"; }
boot_can_list() { priv sh -c '[ -r "$1" ] && [ -x "$1" ]' sh "$1"; }

# A blocked directory is matched by its own inode; a file inside it by the inode of any directory above it.
boot_ancestor_blocked() {
  p=$1
  while [ "$p" != "$BOOT_ROOT" ] && [ "$p" != / ]; do
    p=$(dirname -- "$p")
    ino=$(boot_stat_ino "$p") || continue
    boot_inode_blocked "$ino" && return 0
  done
  return 1
}

# Canonicalise, stay under /boot, then check the requested name, the resolved name, the target inode and every
# directory above it. Sets BOOT_PATH on success.
boot_check_path() {
  raw=$1
  boot_norm "$raw" || return 1
  norm=$BOOT_NORM
  # Check the requested name before touching the filesystem: a blocked name must answer the same whether the file
  # exists or not, and the service account may not even be able to stat it.
  req_rel=$(boot_rel "$norm" 2>/dev/null) || { ERR="$raw is outside /boot"; return 1; }
  if [ -n "$req_rel" ] && boot_name_blocked "$req_rel"; then
    ERR="blocked: sensitive file"
    return 1
  fi
  canon=$(boot_real_path "$norm") || { ERR="$raw does not exist"; return 1; }
  [ -n "$canon" ] || { ERR="$raw does not exist"; return 1; }
  boot_under "$canon" || { ERR="$raw is outside /boot"; return 1; }
  rel=$(boot_rel "$canon") || { ERR="$raw is outside /boot"; return 1; }
  if boot_name_blocked "$rel"; then
    ERR="blocked: sensitive file"
    return 1
  fi
  ino=$(boot_stat_ino "$canon") || { ERR="$raw does not exist"; return 1; }
  if boot_inode_blocked "$ino" || boot_ancestor_blocked "$canon"; then
    ERR="blocked: sensitive file"
    return 1
  fi
  BOOT_PATH=$canon
  return 0
}

boot_hash_file() {
  f=$1
  if command -v sha256sum >/dev/null 2>&1; then priv sha256sum -- "$f" 2>/dev/null | cut -d' ' -f1
  elif command -v shasum >/dev/null 2>&1; then priv shasum -a 256 -- "$f" 2>/dev/null | cut -d' ' -f1
  elif command -v sha256 >/dev/null 2>&1; then priv sha256 -q -- "$f" 2>/dev/null
  elif command -v openssl >/dev/null 2>&1; then priv openssl dgst -sha256 -- "$f" 2>/dev/null | sed 's/.*= //'
  elif command -v busybox >/dev/null 2>&1; then priv busybox sha256sum -- "$f" 2>/dev/null | cut -d' ' -f1
  else return 1
  fi
}

# One root `find` pass with the boot stat format (the inode is field 9, the link target field 10).
boot_list_dir() {
  priv find "$1" -mindepth 1 -maxdepth 1 -exec stat -c "$BOOT_LIST_FMT" -- {} + 2>/dev/null
}

# <<< common helpers (JSON, UTF-8 names, jail, stat)
