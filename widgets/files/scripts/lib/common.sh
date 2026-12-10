# shellcheck shell=sh
# >>> common helpers (JSON, UTF-8 names, jail, stat)
# shellcheck disable=SC2034
# Shared by every File Manager script. It only uses POSIX sh and tools present in BusyBox (Alpine), Debian and
# other GNU systems. No helper evals a name; every path is quoted and every operation checks the jail first.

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

if stat -c '%s' / >/dev/null 2>&1; then STAT_FMT=c; else STAT_FMT=f; fi

file_size() { if [ "$STAT_FMT" = c ]; then stat -c '%s' "$1" 2>/dev/null; else stat -f '%z' "$1" 2>/dev/null; fi; }
file_mtime() { if [ "$STAT_FMT" = c ]; then stat -c '%Y' "$1" 2>/dev/null; else stat -f '%m' "$1" 2>/dev/null; fi; }
file_mode() { if [ "$STAT_FMT" = c ]; then stat -c '%a' "$1" 2>/dev/null; else stat -f '%Lp' "$1" 2>/dev/null; fi; }
file_owner() { if [ "$STAT_FMT" = c ]; then stat -c '%U' "$1" 2>/dev/null; else stat -f '%Su' "$1" 2>/dev/null; fi; }
file_group() { if [ "$STAT_FMT" = c ]; then stat -c '%G' "$1" 2>/dev/null; else stat -f '%Sg' "$1" 2>/dev/null; fi; }
file_dev() { if [ "$STAT_FMT" = c ]; then stat -c '%d' "$1" 2>/dev/null; else stat -f '%d' "$1" 2>/dev/null; fi; }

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

# Sets $CHECKED to the real path of an existing path, or sets $ERR and returns 1.
check_existing() {
  p=$1
  [ -n "$p" ] || { ERR="a path is required"; return 1; }
  case "$p" in /*) ;; *) ERR="the path must be absolute"; return 1 ;; esac
  rp=$(real_path "$p")
  [ -n "$rp" ] || { ERR="$p does not exist"; return 1; }
  jail_ok "$rp" || { ERR="$p is outside the allowed folder"; return 1; }
  CHECKED=$rp
  return 0
}

# Sets $CHECKED to the real parent joined with the new name; the destination itself may not exist yet.
check_dest() {
  p=$1
  case "$p" in /*) ;; *) ERR="the path must be absolute"; return 1 ;; esac
  parent=$(dirname "$p")
  base=$(basename "$p")
  case "$base" in ''|.|..) ERR="invalid name"; return 1 ;; esac
  rp=$(real_path "$parent")
  [ -n "$rp" ] || { ERR="the destination folder does not exist"; return 1; }
  jail_ok "$rp" || { ERR="$parent is outside the allowed folder"; return 1; }
  if [ "$rp" = / ]; then CHECKED="/$base"; else CHECKED="$rp/$base"; fi
  return 0
}

valid_name() {
  n=$1
  [ -n "$n" ] || return 1
  case "$n" in .|..) return 1 ;; */*) return 1 ;; esac
  [ "${#n}" -le 255 ] || return 1
  return 0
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
