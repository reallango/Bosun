#!/bin/sh
# Docker (Linux), dataset: the ports an image declares (EXPOSE), each mapped to a random free host port, for the New container dialog:
#   {"fill":{"port":["49321:80/tcp","49322:443/tcp"]},"errors":[],"notes":["The image exposes 80/tcp, 443/tcp"]}
# A host port is free when it is in 49152-65535, nothing on the host listens on it (ss, or netstat when ss is missing), no
# container (running or not) publishes it, and it was not chosen for another port of this answer. A missing image is pulled first;
# when that fails the answer is {"fill":{"port":[]},"errors":["..."],"notes":[]}. An image without exposed ports gives "port":[] and a note.
# Nothing is created or changed on the host (an image may be pulled). Parameter: ref.
fail() { printf 'ERROR: %s\n' "$*"; exit 0; }
ref=$BOSUN_PARAM_ref
case "$ref" in ''|[!a-zA-Z0-9]*|*[!a-zA-Z0-9._/:@-]*) fail 'invalid image reference' ;; esac
[ "${#ref}" -le 255 ] || fail 'invalid image reference'
D=docker; $D ps >/dev/null 2>&1 || { command -v sudo >/dev/null 2>&1 && sudo -n docker ps >/dev/null 2>&1 && D='sudo -n docker'; }
$D ps >/dev/null 2>&1 || fail 'Docker is not available to this account'
tmp=$(mktemp -d) || fail 'cannot create a temporary folder'
trap 'rm -rf "$tmp"' EXIT

# >>> registry login (the same text in the scripts that talk to a registry; a test compares them)
# Bosun resolves the Registry login entries of this server before the script runs. With an "all" use they arrive as
# BOSUN_CRED_REGISTRY_LIST: one line per entry, the fields in order (registry, username, token), tab-separated. With an
# "image" use the one matching entry arrives as BOSUN_CRED_REGISTRY_REGISTRY, _USERNAME and _TOKEN. They are taken out
# of the environment at once. registry_env <image ref>... creates a private DOCKER_CONFIG (mode 700, under this
# account's temp dir) holding only the auths of the registries those images use, plus the account's own non-auth
# settings and its cli-plugins/contexts links, so docker, compose and buildx keep working. The directory is removed on
# exit, failure and timeout. The token never reaches a command line or the output.
REGISTRY_ENTRIES=${BOSUN_CRED_REGISTRY_LIST-}
REGISTRY_ONE=${BOSUN_CRED_REGISTRY_REGISTRY-}
REGISTRY_ONE_USER=${BOSUN_CRED_REGISTRY_USERNAME-}
REGISTRY_ONE_TOKEN=${BOSUN_CRED_REGISTRY_TOKEN-}
unset BOSUN_CRED_REGISTRY_LIST BOSUN_CRED_REGISTRY_REGISTRY BOSUN_CRED_REGISTRY_USERNAME BOSUN_CRED_REGISTRY_TOKEN
REGISTRY_CONFIG=''; REGISTRY_TMP=''
registry_norm() { # canonical registry host: lower case, no scheme or path, Docker Hub aliases to docker.io
  n=$(printf '%s' "$1" | tr 'A-Z' 'a-z')
  n=${n#https://}; n=${n#http://}; n=${n%%/*}; n=${n%/}
  case "$n" in index.docker.io|registry-1.docker.io|registry.hub.docker.com) n=docker.io ;; esac
  printf '%s' "$n"
}
registry_image_host() { # the registry of an image reference (Docker Hub short names mean docker.io)
  r=${1%%@*}
  case "$r" in
    */*) h=${r%%/*}; case "$h" in *.*|*:*|localhost) registry_norm "$h"; return ;; esac ;;
  esac
  printf 'docker.io'
}
registry_auth() { # $1 registry -> the base64 user:token of the matching login (empty when none)
  [ -s "$REGISTRY_TMP" ] || return 0
  want=$(registry_norm "$1")
  tab=$(printf '\t')
  while IFS=$tab read -r r u t; do
    [ -n "$t" ] || continue
    [ "$(registry_norm "$r")" = "$want" ] || continue
    pair="$u:$t"
    if command -v base64 >/dev/null 2>&1; then printf '%s' "$pair" | base64 | tr -d '\n'
    elif command -v openssl >/dev/null 2>&1; then printf '%s' "$pair" | openssl base64 -A
    fi
    return 0
  done < "$REGISTRY_TMP"
}
registry_cleanup() {
  [ -z "$REGISTRY_CONFIG" ] || rm -rf "$REGISTRY_CONFIG"
  REGISTRY_CONFIG=''
  [ -z "$REGISTRY_TMP" ] || rm -f "$REGISTRY_TMP"
  REGISTRY_TMP=''
}
registry_hint() { # a short hint when the registry refused a pull (429 or an auth failure)
  case "$1" in
    *"429"*|*[Tt]oo\ [Mm]any\ [Rr]equests*|*toomanyrequests*|*[Uu]nauthorized*|*"authentication required"*|*"401"*)
      printf ' (add a Registry login under Docker -> Manage -> Credentials)' ;;
  esac
}
registry_json_keep() { # $1 = the account's config.json; prints its members except auths/credsStore/credHelpers
  awk '
    function ws(   c) { while (p <= L) { c = substr(S, p, 1); if (c != " " && c != "\t" && c != "\n" && c != "\r") break; p++ } }
    function jstr(   c, o) {
      o = ""; p++
      while (p <= L) {
        c = substr(S, p, 1)
        if (c == "\\") { o = o c substr(S, p + 1, 1); p += 2; continue }
        p++
        if (c == "\"") break
        o = o c
      }
      return o
    }
    function jval(   c, d, st) {
      ws(); c = substr(S, p, 1)
      if (c == "\"") return "\"" jstr() "\""
      if (c == "{" || c == "[") {
        d = 0; st = p
        while (p <= L) {
          c = substr(S, p, 1)
          if (c == "\"") { jstr(); continue }
          p++
          if (c == "{" || c == "[") d++
          else if (c == "}" || c == "]") { d--; if (d == 0) break }
        }
        return substr(S, st, p - st)
      }
      st = p
      while (p <= L) { c = substr(S, p, 1); if (c == "," || c == "}" || c == "]" || c == " " || c == "\t" || c == "\n" || c == "\r") break; p++ }
      return substr(S, st, p - st)
    }
    { S = S $0 "\n" }
    END {
      L = length(S); p = 1; ws()
      if (substr(S, p, 1) != "{") exit 1
      p++; out = ""; n = 0
      while (p <= L) {
        ws(); c = substr(S, p, 1)
        if (c == "}") break
        if (c != "\"") exit 1
        k = jstr(); ws(); if (substr(S, p, 1) != ":") exit 1; p++
        v = jval()
        if (k != "auths" && k != "credsStore" && k != "credHelpers") { out = out (n ? "," : "") "\"" k "\":" v; n++ }
        ws(); c = substr(S, p, 1)
        if (c == ",") { p++; continue }
        break
      }
      printf "%s", out
    }
  ' "$1" 2>/dev/null
}
registry_env() { # $@ = image references the run will touch (none = every login of this server)
  [ -z "$REGISTRY_CONFIG" ] || return 0
  [ -n "$REGISTRY_ENTRIES" ] || [ -n "$REGISTRY_ONE_TOKEN" ] || return 0
  REGISTRY_TMP=$(mktemp 2>/dev/null) || { REGISTRY_TMP=''; return 0; }
  if [ -n "$REGISTRY_ENTRIES" ]; then printf '%s\n' "$REGISTRY_ENTRIES" > "$REGISTRY_TMP"
  else printf '%s\t%s\t%s\n' "$REGISTRY_ONE" "$REGISTRY_ONE_USER" "$REGISTRY_ONE_TOKEN" > "$REGISTRY_TMP"; fi
  WANT=''
  for r in "$@"; do WANT="$WANT
$(registry_image_host "$r")"; done
  [ -z "$WANT" ] || WANT="$WANT
"
  AUTHF=''; AUTHN=0; SEEN='|'
  TAB=$(printf '\t')
  while IFS=$TAB read -r reg user token; do
    [ -n "$token" ] || continue
    reg=$(registry_norm "$reg")
    if [ -n "$WANT" ]; then case "$WANT" in *"
$reg
"*) ;; *) continue ;; esac; fi
    case "$SEEN" in *"|$reg|"*) continue ;; esac
    SEEN="$SEEN$reg|"
    pair="$user:$token"
    if command -v base64 >/dev/null 2>&1; then b64=$(printf '%s' "$pair" | base64 | tr -d '\n')
    elif command -v openssl >/dev/null 2>&1; then b64=$(printf '%s' "$pair" | openssl base64 -A)
    else b64=''; fi
    [ -n "$b64" ] || continue
    key=$reg; [ "$reg" != docker.io ] || key='https://index.docker.io/v1/'
    [ "$AUTHN" -eq 0 ] || AUTHF="$AUTHF,"
    AUTHF="$AUTHF\"$key\":{\"auth\":\"$b64\"}"; AUTHN=$((AUTHN + 1))
    unset pair b64
  done < "$REGISTRY_TMP"
  if [ "$AUTHN" -eq 0 ]; then rm -f "$REGISTRY_TMP"; REGISTRY_TMP=''; unset REGISTRY_ENTRIES REGISTRY_ONE REGISTRY_ONE_USER REGISTRY_ONE_TOKEN; return 0; fi
  REGISTRY_CONFIG=$(mktemp -d "${TMPDIR:-/tmp}/bosun-docker-config.XXXXXX" 2>/dev/null) || { REGISTRY_CONFIG=''; rm -f "$REGISTRY_TMP"; REGISTRY_TMP=''; unset REGISTRY_ENTRIES REGISTRY_ONE REGISTRY_ONE_USER REGISTRY_ONE_TOKEN; return 0; }
  chmod 700 "$REGISTRY_CONFIG" 2>/dev/null || :
  ORIG=${DOCKER_CONFIG:-$HOME/.docker}
  KEEP=''; [ ! -f "$ORIG/config.json" ] || KEEP=$(registry_json_keep "$ORIG/config.json")
  ( umask 077; { printf '{'; [ -z "$KEEP" ] || printf '%s,' "$KEEP"; printf '"auths":{%s}}' "$AUTHF"; } > "$REGISTRY_CONFIG/config.json" && chmod 600 "$REGISTRY_CONFIG/config.json" ) \
    || { registry_cleanup; return 0; }
  unset AUTHF
  [ ! -d "$ORIG/cli-plugins" ] || ln -s "$ORIG/cli-plugins" "$REGISTRY_CONFIG/cli-plugins" 2>/dev/null || :
  [ ! -d "$ORIG/contexts" ] || ln -s "$ORIG/contexts" "$REGISTRY_CONFIG/contexts" 2>/dev/null || :
  tfile="$REGISTRY_TMP.traps"; trap > "$tfile" 2>/dev/null || :
  prev=$(sed -n "s/^trap -- '\(.*\)' EXIT$/\1/p" "$tfile" | head -n 1)
  if [ -n "$prev" ]; then trap "registry_cleanup; $prev" EXIT; else trap 'registry_cleanup' EXIT; fi
  grep -q ' TERM$' "$tfile" 2>/dev/null || trap 'exit 143' TERM
  grep -q ' INT$' "$tfile" 2>/dev/null || trap 'exit 130' INT
  grep -q ' HUP$' "$tfile" 2>/dev/null || trap 'exit 129' HUP
  rm -f "$tfile"
  rm -f "$REGISTRY_TMP"; REGISTRY_TMP=''
  DOCKER_CONFIG=$REGISTRY_CONFIG; export DOCKER_CONFIG
  D_ORIG=$D
  case "${D:-}" in 'sudo -n docker') D="sudo -n env DOCKER_CONFIG=$REGISTRY_CONFIG docker" ;; esac
  unset REGISTRY_ENTRIES REGISTRY_ONE REGISTRY_ONE_USER REGISTRY_ONE_TOKEN
  return 0
}
# <<< registry login
jmsg() { printf '%s' "$1" | tr '\n\t' '  ' | tr -d '[:cntrl:]' | sed -e 's/\\/\\\\/g' -e 's/"/\\"/g' | cut -c1-400; }
answer_error() { printf '{"fill":{"port":[]},"errors":["%s"],"notes":[]}\n' "$(jmsg "$1")"; exit 0; }

# the image (pulled when missing)
if ! $D image inspect --format '{{.Id}}' "$ref" >/dev/null 2>&1; then
  registry_env "$ref"
  if ! $D pull "$ref" >/dev/null 2>"$tmp/pullerr" < /dev/null; then
    msg=$(tr -d '\r' < "$tmp/pullerr" | sed '/^$/d' | tail -n 1)
    answer_error "The image $ref is not on this host and could not be pulled: $msg$(registry_hint "$msg")"
  fi
fi
# one declared port per line, e.g. 80/tcp (the template prints the keys of the map)
if ! $D image inspect --format '{{range $p, $v := .Config.ExposedPorts}}{{$p}}
{{end}}' "$ref" > "$tmp/exposed" 2>"$tmp/inspecterr"; then
  answer_error "The image $ref could not be inspected: $(tr -d '\r' < "$tmp/inspecterr" | sed '/^$/d' | tail -n 1)"
fi

# ports in use: listening on the host, and published by containers
: > "$tmp/used"
checked=1
if command -v ss >/dev/null 2>&1; then
  ss -ltnuH 2>/dev/null | awk '{ a = $5; sub(/.*:/, "", a); print a }' >> "$tmp/used"
  ss -ltnu 2>/dev/null | awk 'NR > 1 { a = $5; sub(/.*:/, "", a); print a }' >> "$tmp/used"
elif command -v netstat >/dev/null 2>&1; then
  netstat -ltnu 2>/dev/null | awk '$1 ~ /^(tcp|udp)/ { a = $4; sub(/.*:/, "", a); print a }' >> "$tmp/used"
else
  checked=0
fi
ids=$($D ps -aq 2>/dev/null | tr -d '\r' | grep -E '^[0-9a-f]+$')
if [ -n "$ids" ]; then
  # shellcheck disable=SC2086
  set -f; set -- $ids; set +f
  $D inspect --type container --format '{{range $p, $bs := .HostConfig.PortBindings}}{{range $bs}}{{.HostPort}}
{{end}}{{end}}' "$@" 2>/dev/null >> "$tmp/used"
fi
seed=$(od -An -N4 -tu4 /dev/urandom 2>/dev/null | tr -d ' \n')
case "$seed" in ''|*[!0-9]*) seed=$(( $(date +%s) % 100000 * 7919 + $$ )) ;; esac

# the answer: the declared ports in numeric order, each with a random free host port
awk -v seed="$seed" -v checked="$checked" -v ref="$ref" '
  function esc(s) { gsub(/\\/, "\\\\", s); gsub(/"/, "\\\"", s); return s }
  FILENAME == ARGV[1] {
    if ($0 ~ /^[0-9]+\/(tcp|udp|sctp)$/ && !($0 in seen)) { seen[$0] = 1; split($0, p, "/"); n++; port[n] = p[1] + 0; proto[n] = p[2] }
    else if ($0 != "") other = other (other == "" ? "" : ", ") $0
    next
  }
  { if ($0 ~ /^[0-9]+$/) used[$0 + 0] = 1 }
  END {
    # numeric order (the keys of a map come sorted as text)
    for (i = 2; i <= n; i++) { tp = port[i]; tr = proto[i]; j = i - 1; while (j >= 1 && (port[j] > tp || (port[j] == tp && proto[j] > tr))) { port[j + 1] = port[j]; proto[j + 1] = proto[j]; j-- } port[j + 1] = tp; proto[j + 1] = tr }
    srand(seed + 0)
    errs = ""; notes = ""; list = ""; desc = ""
    for (i = 1; i <= n; i++) {
      tries = 0
      do { h = 49152 + int(rand() * 16384); tries++ } while ((h in used) && tries < 20000)
      if (h in used) { errs = errs (errs == "" ? "" : ",") "\"No free host port was found for " port[i] "/" proto[i] ".\""; continue }
      used[h] = 1
      list = list (list == "" ? "" : ",") "\"" h ":" port[i] "/" proto[i] "\""
      desc = desc (desc == "" ? "" : ", ") port[i] "/" proto[i]
    }
    if (n == 0) notes = "\"" esc("The image " ref " does not expose any ports (no EXPOSE).") "\""
    else notes = "\"" esc("The image exposes " desc) "\""
    if (other != "") notes = notes ",\"" esc("Port ranges or unusual declarations were skipped: " other) "\""
    if (checked == 0) notes = notes (notes == "" ? "" : ",") "\"Neither ss nor netstat is installed, so the ports in use on this host could not be checked; only the ports of containers were avoided.\""
    printf "{\"fill\":{\"port\":[%s]},\"errors\":[%s],\"notes\":[%s]}\n", list, errs, notes
  }' "$tmp/exposed" "$tmp/used"
exit 0
