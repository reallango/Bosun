# File identity audit (spec: docs/docker-file-identity.md, "Checking"). Included by identity_audit.sh and by the
# actions that start a quick check after they changed a container (control.sh, container_recreate.sh,
# container_update.sh).
#
# It only reads metadata: no file under an audited folder is opened, chowned or chmodded. The marker and the last
# result live in the service account's own state directory ($HOME/.bosun/identity, mode 0700), never in a shared
# folder, because the audit must not write into the folders it inspects.

# Is a value digits only (at most 5, so shell arithmetic cannot overflow)?
ident_audit_num() { case "$1" in ''|*[!0-9]*) return 1 ;; esac; [ "${#1}" -le 5 ]; }

# A JSON string value from docker's {{json}} template: null and "" become an empty string.
ident_audit_unquote() {
  case "$1" in
    ''|null) printf '' ;;
    \"*\") _ia_q=${1#\"}; _ia_q=${_ia_q%\"}; printf '%s' "$_ia_q" ;;
    *) printf '%s' "$1" ;;
  esac
}

# Read a container's file identity labels and its mounts.
#   $1 = container name
#   $2 = file to append one `MNT type<US>name<US>source<US>destination<US>rw` line per mount (or /dev/null)
# Sets IA_UID, IA_GID, IA_UMASK, IA_GROUPS, IA_MODE and IA_PRESET. Returns 1 when docker inspect fails.
ident_audit_read() {
  IA_UID=''; IA_GID=''; IA_UMASK=''; IA_GROUPS=''; IA_MODE=''; IA_PRESET=''
  _ia_us=$(printf '\037')
  _ia_fmt="UID {{json (index .Config.Labels \"bosun.identity.uid\")}}
GID {{json (index .Config.Labels \"bosun.identity.gid\")}}
UMASK {{json (index .Config.Labels \"bosun.identity.umask\")}}
GROUPS {{json (index .Config.Labels \"bosun.identity.groups\")}}
MODE {{json (index .Config.Labels \"bosun.identity.mode\")}}
PRESET {{json (index .Config.Labels \"bosun.identity.preset\")}}
{{range .Mounts}}MNT {{.Type}}${_ia_us}{{.Name}}${_ia_us}{{.Source}}${_ia_us}{{.Destination}}${_ia_us}{{.RW}}
{{end}}"
  _ia_facts=$($D inspect --type container --format "$_ia_fmt" "$1" 2>/dev/null) || return 1
  while IFS= read -r _ia_line; do
    case "$_ia_line" in
      'UID '*) IA_UID=$(ident_audit_unquote "${_ia_line#UID }") ;;
      'GID '*) IA_GID=$(ident_audit_unquote "${_ia_line#GID }") ;;
      'UMASK '*) IA_UMASK=$(ident_audit_unquote "${_ia_line#UMASK }") ;;
      'GROUPS '*) IA_GROUPS=$(ident_audit_unquote "${_ia_line#GROUPS }") ;;
      'MODE '*) IA_MODE=$(ident_audit_unquote "${_ia_line#MODE }") ;;
      'PRESET '*) IA_PRESET=$(ident_audit_unquote "${_ia_line#PRESET }") ;;
      'MNT '*) printf '%s\n' "${_ia_line#MNT }" >> "$2" ;;
    esac
  done <<EOF
$_ia_facts
EOF
  return 0
}

# Run a quick check in the background after an action changed a container. Never slows, fails or changes the action:
# every file descriptor is redirected, the child ignores SIGHUP, and a failure only lands in the action's own output
# (which is discarded here). Containers without an identity are skipped without starting anything.
ident_audit_detach() {
  _id_name=$1
  [ -n "$_id_name" ] || return 0
  # Tests and other callers can turn the automatic check off; the runtime leaves it on.
  [ "${BOSUN_IDENTITY_NO_AUTO:-0}" = 1 ] && return 0
  # Everything, including the label probe, happens in the child: the action itself makes no Docker call and never waits.
  (
    trap '' HUP
    # A test hook: lets a test wait for the detached child without guessing a delay.
    trap '[ -z "${BOSUN_IDENTITY_DONE:-}" ] || : > "$BOSUN_IDENTITY_DONE" 2>/dev/null' EXIT
    _id_pair=$($D inspect --type container --format '{{index .Config.Labels "bosun.identity.uid"}} {{index .Config.Labels "bosun.identity.gid"}}' "$_id_name" 2>/dev/null) || exit 0
    _id_u=${_id_pair%% *}
    _id_g=${_id_pair#* }
    ident_audit_num "$_id_u" || exit 0
    ident_audit_num "$_id_g" || exit 0
    ident_audit_run "$_id_name" quick
  ) </dev/null >/dev/null 2>&1 &
  return 0
}

ident_audit_cleanup() {
  [ -z "$_ar_tmpmarker" ] || rm -f "$_ar_tmpmarker" 2>/dev/null
  [ -z "$_ar_tmplast" ] || rm -f "$_ar_tmplast" 2>/dev/null
  [ -z "$_ar_tmp" ] || rm -rf "$_ar_tmp" 2>/dev/null
  [ -z "${BOSUN_IDENTITY_DONE:-}" ] || : > "$BOSUN_IDENTITY_DONE" 2>/dev/null
}

# Audit one container. $1 = container name, $2 = quick|full. Prints one JSON line and saves it as the last result.
# Returns 0 even when it reports a problem (the line starts with ERROR:), like the other widget scripts.
ident_audit_run() {
  _ar_name=$1
  _ar_mode=${2:-quick}
  _ar_tmp=''; _ar_tmpmarker=''; _ar_tmplast=''
  case "$_ar_name" in ''|[!a-zA-Z0-9]*|*[!a-zA-Z0-9_.-]*) echo 'ERROR: invalid container name'; return 0 ;; esac
  [ "${#_ar_name}" -le 128 ] || { echo 'ERROR: invalid container name'; return 0; }
  case "$_ar_mode" in quick|full) ;; *) echo 'ERROR: the mode must be quick or full'; return 0 ;; esac
  [ -n "${HOME:-}" ] || { echo 'ERROR: HOME is not set, so the state directory is unknown'; return 0; }
  [ -n "${D:-}" ] || { D=docker; $D ps >/dev/null 2>&1 || { command -v sudo >/dev/null 2>&1 && sudo -n docker ps >/dev/null 2>&1 && D='sudo -n docker'; }; }
  $D ps >/dev/null 2>&1 || { echo 'ERROR: Docker is not available to this account'; return 0; }
  _ar_tmp=$(mktemp -d 2>/dev/null) || { echo 'ERROR: cannot create a temporary directory'; return 0; }
  trap 'ident_audit_cleanup' EXIT HUP INT TERM
  umask 077
  _ar_state="$HOME/.bosun/identity"
  mkdir -p "$_ar_state" 2>/dev/null || { echo "ERROR: cannot create the state directory $_ar_state"; return 0; }
  chmod 700 "$_ar_state" 2>/dev/null || true
  _ar_mounts="$_ar_tmp/mounts"
  : > "$_ar_mounts"
  ident_audit_read "$_ar_name" "$_ar_mounts" || { echo "ERROR: the container $_ar_name could not be read"; return 0; }

  # A container without both labels has no identity: say so and write nothing (no marker, no last result).
  if ! ident_audit_num "$IA_UID" || ! ident_audit_num "$IA_GID"; then
    _ar_checked=$(date -u +%Y-%m-%dT%H:%M:%SZ 2>/dev/null)
    printf '{"container":"%s","mode":"%s","checkedAt":"%s","complete":true,"partial":false,"elapsedMs":0,"examined":0,"expected":null,"roots":[],"unreadable":[],"unreadableEntries":0,"allUnreadable":false,"noFolders":false,"counts":{"owner":0,"group":0,"mode":0,"modeWider":0,"modeNarrower":0,"total":0,"info":0},"examples":[],"note":"no file identity on this container","message":"%s has no file identity"}\n' \
      "$_ar_name" "$_ar_mode" "$_ar_checked" "$_ar_name"
    return 0
  fi
  _ar_uid=$IA_UID
  _ar_gid=$IA_GID
  _ar_umask=''
  case "$IA_UMASK" in [0-7][0-7][0-7]|[0-7][0-7][0-7][0-7]) _ar_umask=$IA_UMASK ;; esac

  # Writable bind mounts and named volumes; a bind source that is a file, the Docker socket, or a system path is skipped.
  _ar_roots="$_ar_tmp/roots"
  : > "$_ar_roots"
  while IFS=$_ia_us read -r _ar_mtype _ar_mname _ar_msrc _ar_mdst _ar_mrw; do
    [ "$_ar_mrw" = true ] || continue
    case "$_ar_mtype" in
      bind)
        case "$_ar_msrc" in
          /|/etc|/etc/*|/proc|/proc/*|/sys|/sys/*|/dev|/dev/*|/boot|/boot/*|/run|/run/*|/var/lib/docker|/var/lib/docker/*|/var/run/docker.sock) continue ;;
        esac
        # A bind source that is a regular file is not a folder to audit. If it is neither a folder nor a file for this
        # account (an untraversable parent, a stale path), keep it: the readability gate reports it instead of hiding it.
        [ -f "$_ar_msrc" ] && continue
        _ar_root=$_ar_msrc ;;
      volume)
        # Keep the Mountpoint even when this account cannot see it. Named volumes live under /var/lib/docker, which is
        # root-only; dropping the root would make the result look clean when nothing was checked.
        _ar_root=$($D volume inspect --format '{{.Mountpoint}}' "$_ar_mname" 2>/dev/null) || continue
        [ -n "$_ar_root" ] || continue ;;
      *) continue ;;
    esac
    printf '%s\n' "$_ar_root" >> "$_ar_roots"
  done < "$_ar_mounts"

  # Drop duplicate and nested roots, so a folder mounted twice (or a subfolder of another mount) is examined once.
  sort -u "$_ar_roots" > "$_ar_tmp/roots.u" 2>/dev/null || cp "$_ar_roots" "$_ar_tmp/roots.u"
  : > "$_ar_tmp/roots.final"
  while IFS= read -r _ar_root; do
    [ -n "$_ar_root" ] || continue
    _ar_inside=0
    while IFS= read -r _ar_other; do
      [ "$_ar_root" = "$_ar_other" ] && continue
      case "$_ar_root" in "$_ar_other"/*) _ar_inside=1; break ;; esac
    done < "$_ar_tmp/roots.u"
    [ "$_ar_inside" = 1 ] || printf '%s\n' "$_ar_root" >> "$_ar_tmp/roots.final"
  done < "$_ar_tmp/roots.u"

  # A root the service account cannot read or enter is not scanned: silently treating it as empty would advance the
  # marker and tell the panel everything is fine. Keep the roots it can scan separate and report the others.
  _ar_rootcount=0
  : > "$_ar_tmp/roots.scan"
  : > "$_ar_tmp/unreadable"
  while IFS= read -r _ar_root; do
    [ -n "$_ar_root" ] || continue
    _ar_rootcount=$((_ar_rootcount + 1))
    if [ -r "$_ar_root" ] && [ -x "$_ar_root" ]; then
      printf '%s\n' "$_ar_root" >> "$_ar_tmp/roots.scan"
    else
      printf '%s\n' "$_ar_root" >> "$_ar_tmp/unreadable"
    fi
  done < "$_ar_tmp/roots.final"

  _ar_marker="$_ar_state/$_ar_name.marker"
  _ar_tmpmarker="$_ar_state/.$_ar_name.marker.$$"
  _ar_last="$_ar_state/$_ar_name.last.$_ar_mode.json"
  _ar_tmplast="$_ar_state/.$_ar_name.last.$_ar_mode.$$"
  : > "$_ar_tmpmarker" || { echo 'ERROR: cannot write the state directory'; return 0; }

  # quick: only what is newer than the marker (or the last 24 hours when there is none yet). full: every entry.
  _ar_sel=all
  if [ "$_ar_mode" = quick ]; then
    if [ -f "$_ar_marker" ]; then _ar_sel=newer; else _ar_sel=mtime; fi
  fi
  _ar_wall=120; _ar_maxn=5000000
  [ "$_ar_mode" = quick ] && { _ar_wall=10; _ar_maxn=200000; }
  # Tests and debugging lower the caps; the runtime never sets these, so the real limits stay as documented.
  case "${BOSUN_IDENTITY_WALL_SEC:-}" in ''|*[!0-9]*) ;; *) _ar_wall=$BOSUN_IDENTITY_WALL_SEC ;; esac
  case "${BOSUN_IDENTITY_MAX_ENTRIES:-}" in ''|*[!0-9]*) ;; *) _ar_maxn=$BOSUN_IDENTITY_MAX_ENTRIES ;; esac
  _ar_start=$(date +%s 2>/dev/null)
  case "$_ar_start" in ''|*[!0-9]*) _ar_start=0 ;; esac
  _ar_checked=$(date -u +%Y-%m-%dT%H:%M:%SZ 2>/dev/null)

  # nice/ionice when they work here; BusyBox may have neither, and the check must still run.
  _ar_nice=''; _ar_ionice=''
  command -v nice >/dev/null 2>&1 && nice -n 19 true >/dev/null 2>&1 && _ar_nice='nice -n 19'
  command -v ionice >/dev/null 2>&1 && ionice -c3 true >/dev/null 2>&1 && _ar_ionice='ionice -c3'
  # The awk below stops when records stop arriving; that does not bound a find that is still walking a large tree with
  # few matches. `timeout` bounds each find to the time left in the run; without it, say the wall limit is not enforced.
  _ar_timeout=0
  command -v timeout >/dev/null 2>&1 && timeout 1 true >/dev/null 2>&1 && _ar_timeout=1
  # BusyBox timeout returns 143 (128+SIGTERM) when it stops a command; coreutils returns 124. `--help` tells them apart
  # so a non-timeout failure near the wall limit is not mistaken for a timeout on BusyBox.
  _ar_timeout_busy=0
  [ "$_ar_timeout" = 1 ] && case "$(timeout --help 2>&1)" in *[Bb]usy[Bb]ox*) _ar_timeout_busy=1 ;; esac
  _ar_capped="$_ar_tmp/capped"
  _ar_err="$_ar_tmp/find.err"
  : > "$_ar_capped"; : > "$_ar_err"
  _ar_scan() {
    while IFS= read -r _ar_root; do
      [ -n "$_ar_root" ] || continue
      _ar_now=$(date +%s 2>/dev/null)
      case "$_ar_now" in ''|*[!0-9]*) _ar_now=$_ar_start ;; esac
      _ar_left=$((_ar_wall - (_ar_now - _ar_start)))
      if [ "$_ar_left" -le 0 ]; then printf 'time\n' > "$_ar_capped"; return 0; fi
      case "$_ar_sel" in
        newer) set -- -xdev -newer "$_ar_marker" -exec stat -c 'BOSUN %u %g %a %f %n' {} + ;;
        mtime) set -- -xdev -mtime -1 -exec stat -c 'BOSUN %u %g %a %f %n' {} + ;;
        *) set -- -xdev -exec stat -c 'BOSUN %u %g %a %f %n' {} + ;;
      esac
      if [ "$_ar_timeout" = 1 ]; then
        # Run find through a small sh so only find's stderr reaches find.err; timeout's own "Terminated" noise goes to
        # /dev/null. The inner shell execs find, so timeout still signals the walker itself.
        BOSUN_IDENT_ERR="$_ar_err" timeout "$_ar_left" sh -c 'exec "$@" 2>>"$BOSUN_IDENT_ERR"' sh \
          $_ar_nice $_ar_ionice find "$_ar_root" "$@" 2>/dev/null
        _ar_st=$?
        _ar_end=$(date +%s 2>/dev/null)
        case "$_ar_end" in ''|*[!0-9]*) _ar_end=$_ar_now ;; esac
        _ar_used=$((_ar_end - _ar_now))
        [ "$_ar_used" -ge 0 ] || _ar_used=0
        _ar_timed=0
        case "$_ar_st" in 124|137|143) _ar_timed=1 ;; esac
        if [ "$_ar_timed" = 0 ] && [ "$_ar_timeout_busy" = 1 ] && [ "$_ar_used" -ge "$_ar_left" ] &&
           [ "$_ar_st" != 0 ] && [ "$_ar_st" != 1 ]; then _ar_timed=1; fi
        if [ "$_ar_timed" = 1 ]; then printf 'time\n' > "$_ar_capped"; return 0; fi
      else
        $_ar_nice $_ar_ionice find "$_ar_root" "$@" 2>>"$_ar_err"
      fi
    done < "$_ar_tmp/roots.scan"
  }
  # BusyBox awk has no systime(); the shell clock is the portable source for elapsedMs. The group writes the elapsed
  # value after the scan returns, and the awk END reads it, so the record stream is not buffered on disk.
  _ar_scan_timed() {
    _ar_scan
    _ar_finish=$(date +%s 2>/dev/null)
    case "$_ar_finish" in ''|*[!0-9]*) _ar_finish=$_ar_start ;; esac
    _ar_elapsed=$((_ar_finish - _ar_start))
    [ "$_ar_elapsed" -ge 0 ] || _ar_elapsed=0
    printf '%s\n' "$_ar_elapsed" > "$_ar_tmp/elapsed"
  }
  _ar_now_ok=1
  awk 'BEGIN { if (systime() <= 0) exit 1 }' >/dev/null 2>&1 || _ar_now_ok=0

  _ar_unread_count=$(wc -l < "$_ar_tmp/unreadable" 2>/dev/null | tr -d ' ')
  case "$_ar_unread_count" in ''|*[!0-9]*) _ar_unread_count=0 ;; esac
  _ar_all_unreadable=false
  [ "$_ar_rootcount" -gt 0 ] && [ "$_ar_unread_count" -eq "$_ar_rootcount" ] && _ar_all_unreadable=true
  _ar_nofolders=false
  [ "$_ar_rootcount" -eq 0 ] && _ar_nofolders=true

  _ar_result=$(_ar_scan_timed | awk \
    -v container="$_ar_name" -v mode="$_ar_mode" -v checked="$_ar_checked" -v start="$_ar_start" \
    -v wall="$_ar_wall" -v maxn="$_ar_maxn" -v now_ok="$_ar_now_ok" -v elapsedf="$_ar_tmp/elapsed" \
    -v uid="$_ar_uid" -v gid="$_ar_gid" -v umask="$_ar_umask" \
    -v emode="$IA_MODE" -v epreset="$IA_PRESET" -v rootsf="$_ar_tmp/roots.final" \
    -v unreadablef="$_ar_tmp/unreadable" -v cappedf="$_ar_capped" -v errf="$_ar_err" \
    -v rootcount="$_ar_rootcount" -v allunreadable="$_ar_all_unreadable" -v nofolders="$_ar_nofolders" \
    -v has_timeout="$_ar_timeout" '
    function jesc(s,   o, i, c) {
      o = ""
      for (i = 1; i <= length(s); i++) {
        c = substr(s, i, 1)
        if (c == "\\") o = o "\\\\"
        else if (c == "\"") o = o "\\\""
        else if (c == "\n") o = o "\\n"
        else if (c == "\t") o = o "\\t"
        else if (c == "\r") o = o "\\r"
        else if (c == "\b") o = o "\\b"
        else if (c == "\f") o = o "\\f"
        else if (c in CTRL) o = o CTRL[c]
        else o = o c
      }
      return o
    }
    function band(a, b,   r, v) {
      r = 0; v = 1
      while (a > 0 || b > 0) { if (a % 2 == 1 && b % 2 == 1) r += v; a = int(a / 2); b = int(b / 2); v *= 2 }
      return r
    }
    function flush(   p1, p2, p3, p4, rest, u, g, mo, ftype, path, kinds, owner, group, badmode, eg, eo, expmode, wider, narrower, private, part, summary, isinfo) {
      if (rec == "") return
      if (capped != "") { rec = ""; return }
      if (examined >= maxn) { capped = "entry"; rec = ""; return }
      if (now_ok == 1 && examined % 64 == 0 && systime() - start >= wall) { capped = "time"; rec = ""; return }
      p1 = index(rec, " "); if (p1 == 0) { rec = ""; return }
      u = substr(rec, 1, p1 - 1)
      rest = substr(rec, p1 + 1)
      p2 = index(rest, " "); if (p2 == 0) { rec = ""; return }
      g = substr(rest, 1, p2 - 1)
      rest = substr(rest, p2 + 1)
      p3 = index(rest, " "); if (p3 == 0) { rec = ""; return }
      mo = substr(rest, 1, p3 - 1)
      rest = substr(rest, p3 + 1)
      p4 = index(rest, " "); if (p4 == 0) { rec = ""; return }
      ftype = substr(rest, 1, p4 - 1)
      path = substr(rest, p4 + 1)
      examined++
      owner = (u + 0 != uid + 0)
      group = (g + 0 != gid + 0)
      badmode = 0; eg = ""; eo = ""; expmode = ""; wider = 0; narrower = 0
      mo3 = mo
      if (length(mo3) > 3) mo3 = substr(mo3, length(mo3) - 2)
      while (length(mo3) < 3) mo3 = "0" mo3
      private = 0
      if (umask != "") {
        um3 = umask
        if (length(um3) == 4) um3 = substr(um3, 2, 3)
        if (mo3 ~ /^[0-7][0-7][0-7]$/ && um3 ~ /^[0-7][0-7][0-7]$/) {
          od = substr(mo3, 1, 1) + 0
          gd = substr(mo3, 2, 1) + 0
          wd = substr(mo3, 3, 1) + 0
          # A secret key and similar private files are deliberately 0600/0400/0700. A directory is not exempt.
          if (substr(ftype, 1, 1) != "4" && gd == 0 && wd == 0) private = 1
          if (!private) {
            eg = band(od, 7 - (substr(um3, 2, 1) + 0))
            eo = band(od, 7 - (substr(um3, 3, 1) + 0))
            expmode = "0" od eg eo
            if (gd != eg || wd != eo) {
              badmode = 1
              if (band(gd, 7 - eg) != 0 || band(wd, 7 - eo) != 0) wider = 1
              else narrower = 1
            }
          }
        }
      }
      if (!owner && !group && !badmode) { rec = ""; return }
      isinfo = (!owner && !group && badmode && !wider)
      if (owner || group || (badmode && wider)) total++
      kinds = ""
      summary = ""
      if (owner) { ownercount++; kinds = "\"owner\""; summary = "owner " u ", expected " uid }
      if (group) { groupcount++; kinds = kinds (kinds == "" ? "" : ",") "\"group\""; summary = summary (summary == "" ? "" : "; ") "group " g ", expected " gid }
      if (badmode) {
        if (wider) { modewider++; modecount++ } else { modenarrower++; modecount++ }
        if (isinfo) infocount++
        kinds = kinds (kinds == "" ? "" : ",") "\"mode\""
        part = "mode 0" mo3 ", expected " expmode " (" (wider ? "wider" : "narrower") ")"
        summary = summary (summary == "" ? "" : "; ") part
      }
      p = path
      if (length(p) > 500) p = substr(p, 1, 497) "..."
      if (isinfo) {
        if (ixn < 5) { ixn++; IX[ixn] = "{\"path\":\"" jesc(p) "\",\"uid\":" (u + 0) ",\"gid\":" (g + 0) ",\"mode\":\"0" mo3 "\",\"kinds\":[" kinds "],\"modeNote\":\"narrower\",\"summary\":\"" jesc(summary) "\",\"info\":true}" }
      } else if (exn < 25) {
        exn++; MX[exn] = "{\"path\":\"" jesc(p) "\",\"uid\":" (u + 0) ",\"gid\":" (g + 0) ",\"mode\":\"0" mo3 "\",\"kinds\":[" kinds "],\"modeNote\":\"" (badmode ? "wider" : "") "\",\"summary\":\"" jesc(summary) "\"}"
      }
      rec = ""
    }
    BEGIN {
      for (i = 1; i < 32; i++) CTRL[sprintf("%c", i)] = sprintf("\\u%04x", i)
      CTRL[sprintf("%c", 127)] = "\\u007f"
      examined = 0; ownercount = 0; groupcount = 0; modecount = 0; modewider = 0; modenarrower = 0; infocount = 0; total = 0; exn = 0; ixn = 0; capped = ""; rec = ""
      roots = ""
      while ((getline r < rootsf) > 0) { if (r == "") continue; roots = roots (roots == "" ? "" : ",") "\"" jesc(r) "\"" }
      close(rootsf)
      unreadable = ""; unreadable_count = 0
      while ((getline r < unreadablef) > 0) {
        if (r == "") continue
        unreadable_count++
        if (unreadable_count <= 25) unreadable = unreadable (unreadable == "" ? "" : ",") "\"" jesc(r) "\""
      }
      close(unreadablef)
    }
    {
      if (substr($0, 1, 6) == "BOSUN ") { flush(); if (capped != "") exit; rec = substr($0, 7); next }
      if (rec != "") rec = rec "\n" $0
    }
    END {
      flush()
      getline c < cappedf; close(cappedf); if (c == "time") capped = "time"
      unreadable_entries = 0
      while ((getline l < errf) > 0) {
        l = tolower(l)
        if (l ~ /permission denied/ || l ~ /cannot read/ || l ~ /can.t open/ || l ~ /cannot open/) unreadable_entries++
      }
      close(errf)
      partial = (unreadable_count > 0 || unreadable_entries > 0)
      note = ""
      if (umask == "") note = "no umask set: the mode is not checked"
      if (capped == "time") note = note (note == "" ? "" : "; ") "stopped at the time limit"
      if (capped == "entry") note = note (note == "" ? "" : "; ") "stopped at the entry limit"
      if (unreadable_count > 0) note = note (note == "" ? "" : "; ") unreadable_count " folder(s) could not be read by the Bosun account, so they were not checked"
      if (unreadable_entries > 0) note = note (note == "" ? "" : "; ") unreadable_entries " entr" (unreadable_entries == 1 ? "y" : "ies") " could not be read by the Bosun account, so they were not checked"
      if (has_timeout == 0) note = note (note == "" ? "" : "; ") "the host has no timeout command, so the wall-clock limit is not enforced"
      if (nofolders == "true") note = note (note == "" ? "" : "; ") "this container has no writable folders to check"
      msg = "checked " container " (" mode "): "
      if (nofolders == "true") msg = msg "no writable folders to check"
      else if (total > 0) msg = msg total (total == 1 ? " mismatch" : " mismatches") " in " examined (examined == 1 ? " entry" : " entries")
      else msg = msg "no mismatches in " examined (examined == 1 ? " entry" : " entries")
      if (infocount > 0) msg = msg "; " infocount " stricter than expected (informational)"
      if (capped == "time") msg = msg " (stopped at the time limit)"
      if (capped == "entry") msg = msg " (stopped at the entry limit)"
      if (partial) msg = msg " (some folders or entries were unreadable)"
      el = 0
      getline el < elapsedf; close(elapsedf)
      if (el == "" || el !~ /^[0-9]+$/) el = 0
      el = el * 1000
      printf "{\"container\":\"%s\",\"mode\":\"%s\",\"checkedAt\":\"%s\",\"complete\":%s,\"partial\":%s,\"elapsedMs\":%d,\"examined\":%d,\"expected\":{\"uid\":%d,\"gid\":%d,\"umask\":%s,\"mode\":\"%s\",\"preset\":\"%s\"},\"roots\":[%s],\"unreadable\":[%s],\"unreadableEntries\":%d,\"allUnreadable\":%s,\"noFolders\":%s,\"counts\":{\"owner\":%d,\"group\":%d,\"mode\":%d,\"modeWider\":%d,\"modeNarrower\":%d,\"total\":%d,\"info\":%d},\"examples\":[%s],\"note\":%s,\"message\":\"%s\"}\n", \
        jesc(container), mode, checked, (capped == "" ? "true" : "false"), (partial ? "true" : "false"), el, examined, uid + 0, gid + 0, \
        (umask == "" ? "null" : "\"" umask "\""), jesc(emode), jesc(epreset), roots, unreadable, unreadable_entries, allunreadable, \
        nofolders, ownercount, groupcount, modecount, modewider, modenarrower, total, infocount, join_examples(), (note == "" ? "null" : "\"" jesc(note) "\""), jesc(msg)
    }
    function join_examples(   i, s, n) {
      s = ""
      n = 0
      for (i = 1; i <= exn; i++) { s = s (n++ > 0 ? "," : "") MX[i] }
      for (i = 1; i <= ixn && n < 25; i++) { s = s (n++ > 0 ? "," : "") IX[i] }
      return s
    }
  ' 2>/dev/null)

  if [ -z "$_ar_result" ]; then
    echo "ERROR: the check of $_ar_name did not produce a result"
    return 0
  fi
  case "$_ar_result" in
    # A partial scan must be repeated: the unreadable part was never checked, so its files must stay newer than the marker.
    *'"complete":true,"partial":false'*) mv -f "$_ar_tmpmarker" "$_ar_marker" 2>/dev/null || true ;;
  esac
  printf '%s\n' "$_ar_result" > "$_ar_tmplast" 2>/dev/null && mv -f "$_ar_tmplast" "$_ar_last" 2>/dev/null
  printf '%s\n' "$_ar_result"
  return 0
}
