#!/bin/sh
# Docker (Linux): the summary numbers of the dashboard widget, as `dotted.key=value` lines (a state probe).
# The Docker version, the number of compose stacks, how many containers run and how many are healthy, containers in an
# error state and their average uptime, and how many images have a newer tag in their registry. Nothing is pulled or
# restarted; a registry that cannot be read is counted as unknown instead of as an update.
D=docker; $D ps >/dev/null 2>&1 || { command -v sudo >/dev/null 2>&1 && sudo -n docker ps >/dev/null 2>&1 && D='sudo -n docker'; }
if ! $D ps >/dev/null 2>&1; then echo 'docker.available=false'; exit 0; fi
echo 'docker.available=true'

version=$($D version --format '{{.Server.Version}}' 2>/dev/null | head -n 1 | tr -d '\r')
[ -n "$version" ] && printf 'docker.version=%s\n' "$version"

# One line per container: state, status, compose project. `docker ps` prints the health and the exit code inside Status
# ("Up 3 hours (healthy)", "Exited (1) 2 days ago", "Restarting (1) ...").
$D ps -a --no-trunc --format '{{.ID}}|{{.State}}|{{.Status}}|{{.Label "com.docker.compose.project"}}' 2>/dev/null | tr -d '\r' | awk -F '|' '
  function health(s) { if (s ~ /\(healthy\)/) return "healthy"; if (s ~ /\(unhealthy\)/) return "unhealthy"; if (s ~ /\(health: starting\)/) return "starting"; return "" }
  function exit_code(s) { if (match(s, /\([0-9]+\)/)) return substr(s, RSTART + 1, RLENGTH - 2) + 0; return 0 }
  $1 == "" { next }
  {
    total++
    if ($2 == "running") running++
    h = health($3)
    if (h != "") { health_total++; if (h == "healthy") healthy++ }
    e = ($2 == "restarting" || $2 == "dead") ? 1 : (($2 == "exited" && exit_code($3) != 0) ? 1 : 0)
    if (h == "unhealthy") e = 1
    if (e) errors++
    if ($4 != "") stacks[$4] = 1
  }
  END {
    stopped = total - running
    n = 0; for (s in stacks) n++
    printf "docker.total=%d\n", total
    printf "docker.running=%d\n", running
    printf "docker.stopped=%d\n", stopped
    printf "docker.stacks=%d\n", n
    printf "docker.split=%d running · %d stopped\n", running, stopped
    printf "docker.errors=%d\n", errors
    printf "docker.health_total=%d\n", health_total
    printf "docker.healthy=%d\n", healthy
    if (total > 0) {
      printf "docker.running_pct=%d\n", (running * 100 / total) + 0.5
      printf "docker.stopped_pct=%d\n", (stopped * 100 / total) + 0.5
    }
    if (health_total > 0) printf "docker.healthy_pct=%d\n", (healthy * 100 / health_total) + 0.5
  }'

# The average uptime of the running containers, in seconds (the time since each one started).
# Docker prints RFC3339Nano (2026-11-28T04:12:33.123456789Z); busybox date has no -d for that, so strip the
# fraction and Z, try busybox -D, then GNU -d.
epoch() {
  s=${1%%.*}; s=${s%Z}
  date -u -D '%Y-%m-%dT%H:%M:%S' -d "$s" +%s 2>/dev/null ||
    date -u -d "${s}Z" +%s 2>/dev/null
}
now=$(date +%s 2>/dev/null)
if [ -n "$now" ]; then
  sum=0; n=0
  for id in $($D ps -q 2>/dev/null); do
    started=$($D inspect --format '{{.State.StartedAt}}' "$id" 2>/dev/null | tr -d '\r')
    [ -n "$started" ] || continue
    t=$(epoch "$started")
    [ -n "$t" ] || continue
    [ "$t" -le "$now" ] || continue
    sum=$((sum + now - t)); n=$((n + 1))
  done
  [ "$n" -gt 0 ] && printf 'docker.avg_uptime=%d\n' $((sum / n))
fi

# How many containers use an image whose tag points to a newer digest in its registry. The comparison mirrors the
# `image_updates` dataset (`docker buildx imagetools` when it is there, otherwise `docker manifest inspect -v`, whose
# Ref carries the index digest of a multi-architecture tag); a lookup that fails is counted as unknown, never as an
# update. An image created from an id or pinned by digest, and a locally built image, are left out.
tmp=$(mktemp -d 2>/dev/null) || exit 0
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
# >>> registry budget (the same text in image_updates.sh and summary.sh; a test compares them)
# Bosun reserves a share of each registry's rate limit in rqlite (one third of the limit, shared by every server and
# node) and passes it as registry_budget: one `registry<TAB>login<TAB>allowance` line per registry. registry_cache
# carries the digests other hosts looked up within the dataset's cache time. A lookup is spent from the allowance; when
# none is left the reference keeps its last answer and the note says it was not checked. registry_probe reads the
# rate-limit headers with one HEAD when curl is available. Nothing here prints a token.
REGISTRY_BUDGET=${BOSUN_PARAM_registry_budget-}
REGISTRY_CACHE=${BOSUN_PARAM_registry_cache-}
REGISTRY_NOW=${BOSUN_PARAM_registry_now:-0}
REGISTRY_TTL=${BOSUN_PARAM_registry_ttl:-0}
REGISTRY_PROBE=${BOSUN_PARAM_registry_probe:-false}
REGISTRY_BUDGET_DIR=''
REGISTRY_HEADERS=''
REGISTRY_SKIPPED=0
REGISTRY_RATE_LIMITED=0
REGISTRY_RATE_LIMITED_AT=''
REGISTRY_TAB=$(printf '\t')
budget_init() { # $1 = a temp dir
  REGISTRY_BUDGET_DIR=$1
  : > "$REGISTRY_BUDGET_DIR/budget"
  : > "$REGISTRY_BUDGET_DIR/budget.initial"
  if [ -n "$REGISTRY_BUDGET" ]; then
    printf '%s\n' "$REGISTRY_BUDGET" > "$REGISTRY_BUDGET_DIR/budget"
    cp "$REGISTRY_BUDGET_DIR/budget" "$REGISTRY_BUDGET_DIR/budget.initial"
  fi
  : > "$REGISTRY_BUDGET_DIR/cache"
  [ -z "$REGISTRY_CACHE" ] || printf '%s\n' "$REGISTRY_CACHE" > "$REGISTRY_BUDGET_DIR/cache"
  : > "$REGISTRY_BUDGET_DIR/digests"
}
budget_unlimited() { [ ! -s "$REGISTRY_BUDGET_DIR/budget.initial" ]; }
budget_allow() { # $1 registry; prints the remaining allowance (empty = this registry is not budgeted)
  budget_unlimited && { printf ''; return; }
  awk -F '\t' -v r="$1" '$1==r {print $3; exit}' "$REGISTRY_BUDGET_DIR/budget"
}
budget_login() { # $1 registry; the login key the server used for it
  awk -F '\t' -v r="$1" '$1==r {print $2; exit}' "$REGISTRY_BUDGET_DIR/budget.initial"
}
budget_take() { # $1 registry; 0 when a lookup is allowed (and is counted)
  budget_unlimited && return 0
  n=$(budget_allow "$1")
  [ -n "$n" ] || return 0
  case "$n" in *[!0-9]*) return 1 ;; esac
  [ "$n" -gt 0 ] || return 1
  awk -F '\t' -v r="$1" 'BEGIN{OFS="\t"} $1==r {$3=$3-1} {print}' "$REGISTRY_BUDGET_DIR/budget" > "$REGISTRY_BUDGET_DIR/budget.new" && mv "$REGISTRY_BUDGET_DIR/budget.new" "$REGISTRY_BUDGET_DIR/budget"
  return 0
}
budget_cached() { # $1 ref; sets CACHED_DIGEST and CACHED_AT ("" when none)
  CACHED_DIGEST=''; CACHED_AT=''
  [ -s "$REGISTRY_BUDGET_DIR/cache" ] || return 0
  line=$(awk -F '\t' -v f="$1" '$2==f {print $3"\t"$4; exit}' "$REGISTRY_BUDGET_DIR/cache")
  [ -z "$line" ] || { CACHED_DIGEST=${line%%"$REGISTRY_TAB"*}; CACHED_AT=${line#*"$REGISTRY_TAB"}; }
}
budget_skip() { # a reference was not looked up for budget
  REGISTRY_SKIPPED=$((REGISTRY_SKIPPED + 1))
  REGISTRY_RATE_LIMITED=1
  [ -n "$REGISTRY_RATE_LIMITED_AT" ] || REGISTRY_RATE_LIMITED_AT=$(date -u +%Y-%m-%dT%H:%M:%SZ 2>/dev/null || printf '%s' "$REGISTRY_NOW")
}
budget_skip_note() { # $1 ref
  budget_cached "$1"
  if [ -n "$CACHED_AT" ]; then printf 'not checked: keeping under Docker Hub rate limit (last checked %s)' "$CACHED_AT"
  else printf 'not checked: keeping under Docker Hub rate limit'; fi
}
budget_rate_limited() { REGISTRY_RATE_LIMITED=1; [ -n "$REGISTRY_RATE_LIMITED_AT" ] || REGISTRY_RATE_LIMITED_AT=$(date -u +%Y-%m-%dT%H:%M:%SZ 2>/dev/null || printf '%s' "$REGISTRY_NOW"); }
budget_probe() { # $1 registry, $2 ref; sets PROBE_DIGEST and PROBE_STATUS; reads the rate-limit headers with one HEAD
  PROBE_DIGEST=''; PROBE_STATUS=''
  [ "$REGISTRY_PROBE" = true ] || return 0
  command -v curl >/dev/null 2>&1 || return 0
  reg=$1; ref=$2
  [ -n "$ref" ] || return 0
  r=${ref%%@*}; tag=latest
  case "$r" in *:*) tag=${r##*:}; r=${r%:*} ;; esac
  case "$r" in */*) ;; *) r=library/$r ;; esac
  case "$r" in "$reg"/*) r=${r#"$reg"/} ;; esac
  url="https://$reg/v2/$r/manifests/$tag"
  auth=$(registry_auth "$reg")
  auth_cfg=''
  if [ -n "$auth" ]; then
    auth_cfg="$REGISTRY_BUDGET_DIR/curl-auth"
    ( umask 077; printf 'header = "Authorization: Basic %s"\n' "$auth" > "$auth_cfg" ) 2>/dev/null || auth_cfg=''
  fi
  HDR=$(curl -s -I --max-time 15 ${auth_cfg:+-K "$auth_cfg"} -H 'Accept: application/vnd.oci.image.index.v1+json, application/vnd.docker.distribution.manifest.list.v2+json, application/vnd.docker.distribution.manifest.v2+json' "$url" 2>/dev/null) || { HDR=''; return 0; }
  PROBE_STATUS=$(printf '%s\n' "$HDR" | sed -n '1s/^[^ ]* \([0-9][0-9][0-9]\).*/\1/p')
  if [ "$PROBE_STATUS" = 401 ]; then
    www=$(printf '%s\n' "$HDR" | sed -n 's/^[Ww][Ww][Ww]-[Aa]uthenticate:[[:space:]]*//p' | head -n 1)
    realm=$(printf '%s' "$www" | sed -n 's/.*realm="\([^"]*\)".*/\1/p')
    service=$(printf '%s' "$www" | sed -n 's/.*service="\([^"]*\)".*/\1/p')
    scope=$(printf '%s' "$www" | sed -n 's/.*scope="\([^"]*\)".*/\1/p')
    if [ -n "$realm" ]; then
      tok=$(curl -s --max-time 15 ${auth_cfg:+-K "$auth_cfg"} "$realm?service=$service&scope=$scope" 2>/dev/null | sed -n 's/.*"token"[[:space:]]*:[[:space:]]*"\([^"]*\)".*/\1/p')
      if [ -n "$tok" ]; then
        ( umask 077; printf 'header = "Authorization: Bearer %s"\n' "$tok" > "$auth_cfg" ) 2>/dev/null || :
        HDR=$(curl -s -I --max-time 15 ${auth_cfg:+-K "$auth_cfg"} -H 'Accept: application/vnd.oci.image.index.v1+json, application/vnd.docker.distribution.manifest.list.v2+json, application/vnd.docker.distribution.manifest.v2+json' "$url" 2>/dev/null) || HDR=''
        PROBE_STATUS=$(printf '%s\n' "$HDR" | sed -n '1s/^[^ ]* \([0-9][0-9][0-9]\).*/\1/p')
      fi
      unset tok
    fi
  fi
  limit=$(printf '%s\n' "$HDR" | sed -n 's/^[Rr]atelimit-[Ll]imit:[[:space:]]*//p' | head -n 1)
  remaining=$(printf '%s\n' "$HDR" | sed -n 's/^[Rr]atelimit-[Rr]emaining:[[:space:]]*//p' | head -n 1)
  PROBE_DIGEST=$(printf '%s\n' "$HDR" | sed -n 's/^[Dd]ocker-[Cc]ontent-[Dd]igest:[[:space:]]*//p' | head -n 1)
  if [ -n "$limit" ]; then
    lnum=${limit%%;*}; lwin=${limit#*;}; lwin=${lwin#w=}
    rnum=${remaining%%;*}
    login=$(budget_login "$reg")
    if [ -z "$REGISTRY_HEADERS" ]; then REGISTRY_HEADERS="REGISTRY_HEADER $reg $login $lnum $lwin $rnum"
    else REGISTRY_HEADERS="$REGISTRY_HEADERS
REGISTRY_HEADER $reg $login $lnum $lwin $rnum"; fi
  fi
  unset HDR auth auth_cfg
}
budget_report() { # the usage and header lines the server records
  [ -s "$REGISTRY_BUDGET_DIR/budget.initial" ] || return 0
  awk -F '\t' '
    BEGIN { init = ARGV[1]; delete ARGV[1]; while ((getline l < init) > 0) { split(l, a, "\t"); left[a[1]] = a[3] } }
    { if ($1 in left) { used = left[$1] - $3; if (used > 0) printf "REGISTRY_USAGE %s %s %d\n", $1, $2, used } }
  ' "$REGISTRY_BUDGET_DIR/budget.initial" "$REGISTRY_BUDGET_DIR/budget"
  [ -z "$REGISTRY_HEADERS" ] || printf '%s\n' "$REGISTRY_HEADERS"
  [ -s "$REGISTRY_BUDGET_DIR/digests" ] && cat "$REGISTRY_BUDGET_DIR/digests"
}
# <<< registry budget
budget_init "$tmp"
$D ps -a --no-trunc --format '{{.Image}}' 2>/dev/null | tr -d '\r' | sort -u > "$tmp/refs"
updates=0; unknown=0; checked=0
use_buildx=0; $D buildx version >/dev/null 2>&1 && use_buildx=1
TMO=''; command -v timeout >/dev/null 2>&1 && TMO='timeout 20'
refs=$(cat "$tmp/refs")
if [ -n "$refs" ]; then set -f; set -- $refs; set +f; registry_env "$@"; else registry_env; fi
docker_images=0; skipped=0
while IFS= read -r ref; do
  [ -n "$ref" ] || continue
  case "$ref" in *@sha256:*|sha256:*) continue ;; esac
  # A bare image id (no tag, no slash) has no registry tag to compare with.
  case "$ref" in
    */*|*:*) ;;
    *) if [ "${#ref}" -ge 12 ] && [ "${#ref}" -le 64 ] && [ -z "$(printf '%s' "$ref" | tr -d '0-9a-f')" ]; then continue; fi ;;
  esac
  # The repository part (a tag is after the last colon, but only when it comes after the last slash).
  case "$ref" in
    */*) prefix=${ref%/*}; base=${ref##*/} ;;
    *) prefix=''; base=$ref ;;
  esac
  case "$base" in *:*) repo="${prefix:+$prefix/}${base%%:*}" ;; *) repo=$ref ;; esac
  digests=$($D image inspect --format '{{json .RepoDigests}}' "$ref" 2>/dev/null | tr -d '\r')
  case "$digests" in ''|'[]'|'null') continue ;; esac
  local_digest=$(printf '%s' "$digests" | tr -d '[]" ' | tr ',' '\n' | awk -F '@' -v p="$repo" '
    function norm(r) { sub(/^index\.docker\.io\//, "", r); sub(/^registry-1\.docker\.io\//, "", r); sub(/^docker\.io\//, "", r); sub(/^library\//, "", r); return r }
    norm($1) == norm(p) && $2 != "" { print $2; exit }')
  [ -n "$local_digest" ] || continue
  # An image built here records its own id as the repo digest; it has no registry tag to compare with.
  image_id=$($D image inspect --format '{{.Id}}' "$ref" 2>/dev/null | tr -d '\r' | sed 's/^sha256://')
  if [ -n "$image_id" ]; then case "$local_digest" in *"$image_id"*) continue ;; esac; fi
  [ "$(registry_image_host "$ref")" = docker.io ] && docker_images=$((docker_images + 1))
  reg=$(registry_image_host "$ref")
  remote_digest=''
  budget_cached "$ref"
  if [ -n "$CACHED_DIGEST" ]; then
    remote_digest=$CACHED_DIGEST
  elif ! budget_take "$reg"; then
    skipped=$((skipped + 1)); budget_skip; unknown=$((unknown + 1)); continue
  else
    budget_probe "$reg" "$ref"
    if [ -n "$PROBE_DIGEST" ]; then
      remote_digest=$PROBE_DIGEST
      printf 'REGISTRY_DIGEST %s %s %s\n' "$reg" "$ref" "$remote_digest" >> "$REGISTRY_BUDGET_DIR/digests"
    elif [ "$PROBE_STATUS" = 429 ]; then
      budget_rate_limited; unknown=$((unknown + 1)); continue
    elif [ "$use_buildx" = 1 ]; then
      remote_digest=$($TMO $D buildx imagetools inspect --format '{{json .Manifest}}' "$ref" 2>/dev/null \
        | sed -n 's/.*"digest": *"\(sha256:[0-9a-fA-F]*\)".*/\1/p' | head -n 1)
    else
      manifest=$($TMO $D manifest inspect -v "$ref" 2>/dev/null)
      remote_digest=$(printf '%s' "$manifest" | sed -n 's/.*"Ref": *"[^"]*@\(sha256:[0-9a-fA-F]*\)".*/\1/p' | head -n 1)
      [ -n "$remote_digest" ] || remote_digest=$(printf '%s' "$manifest" | sed -n 's/.*"digest": *"\(sha256:[0-9a-fA-F]*\)".*/\1/p' | head -n 1)
    fi
  fi
  if [ -z "$remote_digest" ]; then unknown=$((unknown + 1)); continue; fi
  checked=$((checked + 1))
  [ "$remote_digest" = "$local_digest" ] || updates=$((updates + 1))
done < "$tmp/refs"
docker_login=$(budget_login docker.io)
needs_login=false
if [ "$docker_images" -gt 0 ] && { [ -z "$docker_login" ] || [ "$docker_login" = anonymous ]; }; then needs_login=true; fi
rate_limited=false; [ "$REGISTRY_RATE_LIMITED" = 1 ] && rate_limited=true
printf 'docker.updates=%d\n' "$updates"
printf 'docker.updates_checked=%d\n' "$checked"
printf 'docker.updates_unknown=%d\n' "$unknown"
printf 'docker.updates_needs_login=%s\n' "$needs_login"
printf 'docker.updates_rate_limited=%s\n' "$rate_limited"
printf 'docker.updates_rate_limited_at=%s\n' "$REGISTRY_RATE_LIMITED_AT"
printf 'docker.updates_skipped=%d\n' "$skipped"
budget_report
exit 0
