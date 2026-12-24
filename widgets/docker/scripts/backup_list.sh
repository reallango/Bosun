#!/bin/sh
# Docker (Linux): lists the backups of containers and stacks. It prints the snapshots with their time, size, what they
# included and the pinned image version, and the state of the repository. It only reads the repository: it never
# restores or deletes a backup, never stops, starts or recreates a container, and it reads no mode parameter.
# Parameters: kind, destination.
# The destination the status refers to: the entry's name (the same one the Destinations table shows), else the path.
BACKUP_DESTINATION_NAME=${BOSUN_CRED_BACKUP_DESTINATION_NAME-}
unset BOSUN_CRED_BACKUP_DESTINATION_NAME
restic_destination_name() { printf '%s' "${BACKUP_DESTINATION_NAME:-$BACKUP_REPOSITORY}"; }
kind=${BOSUN_PARAM_kind:-all}
case "$kind" in all|container|stack) ;; *) fail 'kind must be all, container or stack' ;; esac
jstr() { V=$1 awk 'BEGIN { s = ENVIRON["V"]; o = ""; n = length(s); for (i = 1; i <= n; i++) { c = substr(s, i, 1); if (c == "\\") o = o "\\\\"; else if (c == "\"") o = o "\\\""; else if (c < " " || c == "\177") o = o ""; else o = o c } printf "\"%s\"", o }'; }
docker_cmd
if ! $D ps >/dev/null 2>&1; then
  printf '{"status":{"configured":%s,"initialised":false,"repository":%s,"snapshots":0,"size":"","size_bytes":0,"state":"Unavailable","message":"Docker is not available to this account","destination":%s,"destination_name":%s},"rows":[]}\n' \
    "$(restic_configured && echo true || echo false)" "$(jstr "$BACKUP_REPOSITORY")" "$(jstr "$BACKUP_REPOSITORY")" "$(jstr "$(restic_destination_name)")"
  exit 0
fi
human_bytes() { B=$1 awk 'BEGIN { b = ENVIRON["B"] + 0; split("B KiB MiB GiB TiB PiB", u, " "); i = 1; while (b >= 1024 && i < 6) { b = b / 1024; i++ } if (i == 1) printf "%d %s", b, u[i]; else printf "%.1f %s", b, u[i] }'; }
tmp=$(mktemp -d) || fail 'cannot create a temporary folder'
trap 'rm -rf "$tmp"; restic_cleanup' EXIT

# ---- list ----------------------------------------------------------------------------------------------------
configured=false; initialised=false; state='Not configured'; message='Set the backup destination and password in Docker -> Manage -> Backups -> Destinations, then initialise the repository.'
size_bytes=0; snapshots=0; rows='[]'; errf="$tmp/err"; : > "$errf"
if restic_configured; then
  configured=true; state='Not initialised'; message='The repository is not initialised yet: open Backups and run Initialise repository.'
  # A problem preparing the repository (a folder that cannot be created) is reported as the list's status, not as a failure.
  exec 3>&1
  fail() {
    printf '{"status":{"configured":true,"initialised":false,"repository":%s,"snapshots":0,"size":"","size_bytes":0,"state":"Problem","message":%s,"destination":%s,"destination_name":%s},"rows":[]}\n' \
      "$(jstr "$BACKUP_REPOSITORY")" "$(jstr "$*")" "$(jstr "$BACKUP_REPOSITORY")" "$(jstr "$(restic_destination_name)")" >&3
    exit 0
  }
  if restic_prepare >/dev/null 2>"$errf"; then
    if restic_run -r "$RESTIC_REPO_ARG" cat config >/dev/null 2>"$errf"; then
      initialised=true; state='Ready'; message=''
      jsn=$(restic_run -r "$RESTIC_REPO_ARG" snapshots --json 2>"$errf")
      if [ -n "$jsn" ]; then
        snapshots=$(printf '%s' "$jsn" | grep -o '"short_id"' | wc -l | tr -d ' ')
        rows=$(printf '%s' "$jsn" | awk -v kindfilter="$kind" -v dest="$BACKUP_REPOSITORY" -v destid="$BACKUP_DESTINATION_ID" '
          function esc(s,   o, n, k, c) { o = ""; n = length(s); for (k = 1; k <= n; k++) { c = substr(s, k, 1); if (c == "\\") o = o "\\\\"; else if (c == "\"") o = o "\\\""; else if (c < " " || c == "\177") o = o ""; else o = o c } return o }
          function field(s, nm,   re, x) { re = "\"" nm "\"[ \t]*:[ \t]*\"([^\"]*)\""; if (!match(s, re)) return ""; x = substr(s, RSTART, RLENGTH); sub(/^[^:]*:[ \t]*"/, "", x); sub(/"$/, "", x); return x }
          function taglist(s,   x) { if (!match(s, /"tags"[ \t]*:[ \t]*\[[^]]*\]/)) return ""; x = substr(s, RSTART, RLENGTH); sub(/^[^[]*\[/, "", x); sub(/\].*$/, "", x); gsub(/"/, "", x); gsub(/,/, " ", x); return x }
          function human(b,   i, u) { split("B KiB MiB GiB TiB PiB", u, " "); i = 1; while (b >= 1024 && i < 6) { b /= 1024; i++ } return (i == 1) ? sprintf("%d %s", b, u[i]) : sprintf("%.1f %s", b, u[i]) }
          function process(o,   id, sid, time, host, tl, n, a, i, t, kd, cname, sname, inc, pin, ver, by, ad, fl, nm, cf, sf, bb, sz, ab, adz, sa, fls, nf, fa) {
            id = field(o, "id"); if (id == "") return
            sid = field(o, "short_id"); time = field(o, "time"); host = field(o, "hostname"); tl = taglist(o)
            if (tl !~ /bosun:/) return
            n = split(tl, a, " "); kd = ""; cname = ""; sname = ""; inc = ""; pin = ""; ver = ""; by = ""; ad = ""; fl = ""
            for (i = 1; i <= n; i++) {
              t = a[i]; if (t == "") continue
              if (index(t, "bosun:kind=") == 1) kd = substr(t, 12)
              else if (index(t, "bosun:container=") == 1) cname = substr(t, 17)
              else if (index(t, "bosun:stack=") == 1) sname = substr(t, 13)
              else if (t == "bosun:volumes=1") inc = inc (inc == "" ? "" : ", ") "volumes"
              else if (t == "bosun:binds=1") inc = inc (inc == "" ? "" : ", ") "mapped folders"
              else if (t == "bosun:files=1") inc = inc (inc == "" ? "" : ", ") "stack files"
              else if (t == "bosun:image=1") inc = inc (inc == "" ? "" : ", ") "image"
              else if (index(t, "bosun:pinned=") == 1) pin = pin (pin == "" ? "" : ", ") substr(t, 14)
              else if (index(t, "bosun:version=") == 1) ver = ver (ver == "" ? "" : ", ") substr(t, 15)
              else if (index(t, "bosun:bytes=") == 1) by = substr(t, 13)
              else if (index(t, "bosun:added_files=") == 1) fl = substr(t, 19)
              else if (index(t, "bosun:added=") == 1) ad = substr(t, 13)
            }
            if (kindfilter != "all" && kd != kindfilter) return
            nm = (kd == "stack") ? sname : cname
            if (nm == "") return
            cf = (kd == "stack") ? ("stack:" nm) : cname
            sf = (kd == "stack") ? nm : sname
            bb = (by ~ /^[0-9]+$/) ? by + 0 : 0
            sz = (bb > 0) ? human(bb) : ""
            ab = (ad ~ /^[0-9]+$/) ? ad + 0 : 0
            adz = (ad ~ /^[0-9]+$/) ? human(ab) : ""
            sa = sz
            if (adz != "") sa = (sa == "" ? "" : sa " · ") "added " adz
            fls = ""
            if (fl != "") { nf = split(fl, fa, "/"); if (nf == 3) fls = fa[1] " new, " fa[2] " changed, " fa[3] " unchanged" }
            nrows++
            rows[nrows] = sprintf("{\"id\":\"%s\",\"short\":\"%s\",\"time\":\"%s\",\"kind\":\"%s\",\"name\":\"%s\",\"container\":\"%s\",\"stack\":\"%s\",\"size_bytes\":%.0f,\"size\":\"%s\",\"added_bytes\":%.0f,\"added\":\"%s\",\"size_added\":\"%s\",\"files\":\"%s\",\"included\":\"%s\",\"pinned_ref\":\"%s\",\"pinned_version\":\"%s\",\"hostname\":\"%s\",\"destination\":\"%s\",\"destination_id\":\"%s\"}", esc(id), esc(sid), esc(time), esc(kd), esc(nm), esc(cf), esc(sf), bb, esc(sz), ab, esc(adz), esc(sa), esc(fls), esc(inc), esc(pin), esc(ver), esc(host), esc(dest), esc(destid))
          }
          { buf = buf $0 "\n" }
          END {
            s = buf; n = length(s); d = 0; o = ""
            for (i = 1; i <= n; i++) { c = substr(s, i, 1); if (c == "{") { d++; if (d == 1) { o = "{"; continue } } if (d >= 1) o = o c; if (c == "}") { d--; if (d == 0) { process(o); o = "" } } }
            printf "["
            for (i = nrows; i >= 1; i--) printf "%s%s", (i == nrows ? "" : ","), rows[i]
            print "]"
          }')
      fi
      st=$(restic_run -r "$RESTIC_REPO_ARG" stats --mode raw-data --json 2>/dev/null)
      size_bytes=$(printf '%s' "$st" | sed -n 's/.*"total_size"[[:space:]]*:[[:space:]]*\([0-9][0-9]*\).*/\1/p' | head -n 1)
      case "$size_bytes" in ''|*[!0-9]*) size_bytes=0 ;; esac
    else
      state='Unavailable'
      msg=$(lastline "$errf")
      message=${msg:-'the backup repository could not be reached'}
    fi
  else
    state='Unavailable'
    msg=$(lastline "$errf")
    message=${msg:-'the backup destination is not valid'}
  fi
fi
size=''; [ "$size_bytes" -le 0 ] || size=$(human_bytes "$size_bytes")
case "$rows" in \[*\]) ;; *) rows='[]' ;; esac
printf '{"status":{"configured":%s,"initialised":%s,"repository":%s,"snapshots":%d,"size":%s,"size_bytes":%d,"state":%s,"message":%s,"destination":%s,"destination_name":%s},"rows":%s}\n' \
  "$configured" "$initialised" "$(jstr "$BACKUP_REPOSITORY")" "$snapshots" "$(jstr "$size")" "$size_bytes" "$(jstr "$state")" "$(jstr "$message")" "$(jstr "$BACKUP_REPOSITORY")" "$(jstr "$(restic_destination_name)")" "$rows"
exit 0
