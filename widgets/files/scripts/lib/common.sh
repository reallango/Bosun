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

die() {
  msg=$1
  printf '{"error":%s}\n' "$(json_str "$msg")"
  printf 'ERROR: %s\n' "$msg" >&2
  exit 1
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

file_size() { if [ "$STAT_FMT" = c ]; then stat -c '%s' "$1" 2>/dev/null; else stat -f '%z' "$1" 2>/dev/null; fi; }
file_mtime() { if [ "$STAT_FMT" = c ]; then stat -c '%Y' "$1" 2>/dev/null; else stat -f '%m' "$1" 2>/dev/null; fi; }
file_mode() { if [ "$STAT_FMT" = c ]; then stat -c '%a' "$1" 2>/dev/null; else stat -f '%Lp' "$1" 2>/dev/null; fi; }
file_owner() { if [ "$STAT_FMT" = c ]; then stat -c '%U' "$1" 2>/dev/null; else stat -f '%Su' "$1" 2>/dev/null; fi; }
file_group() { if [ "$STAT_FMT" = c ]; then stat -c '%G' "$1" 2>/dev/null; else stat -f '%Sg' "$1" 2>/dev/null; fi; }
file_dev() { if [ "$STAT_FMT" = c ]; then stat -c '%d' "$1" 2>/dev/null; else stat -f '%d' "$1" 2>/dev/null; fi; }

hash_file() {
  if command -v sha256sum >/dev/null 2>&1; then sha256sum -- "$1" 2>/dev/null | cut -d' ' -f1
  elif command -v shasum >/dev/null 2>&1; then shasum -a 256 -- "$1" 2>/dev/null | cut -d' ' -f1
  elif command -v sha256 >/dev/null 2>&1; then sha256 -q -- "$1" 2>/dev/null
  elif command -v openssl >/dev/null 2>&1; then openssl dgst -sha256 -- "$1" 2>/dev/null | sed 's/.*= //'
  elif command -v busybox >/dev/null 2>&1; then busybox sha256sum -- "$1" 2>/dev/null | cut -d' ' -f1
  else return 1
  fi
}

# A safe Content-Type from the extension, refined by `file --mime-type` when present. HTML is never served as HTML.
mime_type() {
  f=$1
  case "${f##*.}" in
    png) t=image/png ;; jpg|jpeg) t=image/jpeg ;; gif) t=image/gif ;; webp) t=image/webp ;; svg) t=image/svg+xml ;;
    pdf) t=application/pdf ;; txt|log|md|conf|ini|cfg|yml|yaml|json|xml|csv|sh|py|js|ts|css|html|htm) t=text/plain ;;
    tar) t=application/x-tar ;; gz|tgz) t=application/gzip ;; xz|txz) t=application/x-xz ;; zip) t=application/zip ;;
    *) t=application/octet-stream ;;
  esac
  if command -v file >/dev/null 2>&1; then
    ft=$(file --mime-type -b -- "$f" 2>/dev/null)
    case "$ft" in text/html|application/xhtml+xml|image/svg+xml) ft=text/plain ;; esac
    [ -n "$ft" ] && t=$ft
  fi
  printf '%s' "$t"
}

# Sets $jail from the action's parameter (default /) and makes sure it is a real folder.
setup_jail() {
  jail=${BOSUN_PARAM_jail:-/}
  case "$jail" in /*) ;; *) die "the allowed folder must be an absolute path" ;; esac
  j=$(real_path "$jail")
  [ -n "$j" ] || die "the allowed folder does not exist"
  [ -d "$j" ] || die "the allowed folder is not a folder"
  jail=$j
}

jail_ok() {
  p=$1
  if [ "$jail" = / ]; then case "$p" in /*) return 0 ;; esac; return 1; fi
  case "$p" in "$jail"|"$jail"/*) return 0 ;; esac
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
  jail_ok "$PARENT" || { ERR="$p is outside the allowed folder"; return 1; }
  return 0
}

# Lstat semantics: keep the final component even when it is a symlink. Sets CHECKED and ITEM_LINK.
check_item() {
  # The jail root itself has no parent inside the jail; it is a valid item to inspect (destructive guards refuse it).
  if [ ! -L "$1" ] && [ -d "$1" ] && [ "$(real_path "$1")" = "$jail" ]; then
    CHECKED=$jail; ITEM_LINK=false; return 0
  fi
  parent_of "$1" || return 1
  CHECKED="$PARENT/$BASE"
  if [ ! -e "$CHECKED" ] && [ ! -L "$CHECKED" ]; then ERR="$1 does not exist"; return 1; fi
  ITEM_LINK=false
  [ -L "$CHECKED" ] && ITEM_LINK=true
  return 0
}

# Follow semantics: resolve the final component and jail-check the target. Sets CHECKED.
check_follow() {
  # Resolve first: a path may name the jail root itself or use a symlinked prefix (/tmp -> /private/tmp).
  CHECKED=$(real_path "$1")
  if [ -n "$CHECKED" ] && jail_ok "$CHECKED"; then
    [ -e "$CHECKED" ] || { ERR="$1 does not exist"; return 1; }
    return 0
  fi
  parent_of "$1" || return 1
  candidate="$PARENT/$BASE"
  [ -e "$candidate" ] || { ERR="$1 does not exist"; return 1; }
  CHECKED=$(real_path "$candidate")
  [ -n "$CHECKED" ] || { ERR="$1 cannot be resolved"; return 1; }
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
  if [ -d "$p" ] && [ ! -L "$p" ] && [ "$(file_dev "$p")" != "$(file_dev "$parent")" ]; then
    ERR="refusing to change a mount point"; return 1
  fi
  return 0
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
  printf '}\n'
}
# <<< common helpers (JSON, UTF-8 names, jail, stat)
