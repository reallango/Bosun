#!/bin/sh
# Docker (Linux), dataset: whether the tag each container runs now points to a newer image in its registry. Nothing is
# pulled and nothing is restarted. One JSON array, a row per container (running and stopped):
#   {"container","stack","service","image","local_digest","remote_digest","update_available","update","note"}
# `image` is the reference the container was created from; `local_digest` is the digest of the image it runs, taken from
# that image's RepoDigests ("" for a locally built image); `remote_digest` is the digest the registry gives for the same
# reference ("" when it cannot be read); `update_available` is true, false, or null when it cannot be told, with the
# reason in `note`. `update` is the display text for the Manage table: "available", "up to date", or "".
# An image is a local build, reported "built locally" and never looked up, when it has no RepoDigests, or when every
# RepoDigest is the image's own id for a repository without a registry host and Docker does not record a pull for it.
# The containerd image store (the default since Docker 29) writes such a digest for a local build, so without that check
# a name like `myapp:api` would be looked up on Docker Hub, which refuses a repository it does not know.
# A registry answers with an index digest for a multi-architecture tag (which is what RepoDigests records after a pull)
# and with the manifest digest for a single-architecture image; both commands below give that exact digest.
# `docker buildx imagetools inspect --format '{{json .Manifest}}'` is used when buildx is installed, otherwise
# `docker manifest inspect -v`. Every distinct reference is looked up once per run, with a timeout, and a lookup that
# fails only sets `note`: it never fails the dataset. No registry credentials are printed.
# Parameter: mode. "list" (the default) prints the array; "summary" prints {"available","total","unknown"} for the
# Overview tile, without the rows.
mode=${BOSUN_PARAM_mode:-list}
D=docker; $D ps >/dev/null 2>&1 || { command -v sudo >/dev/null 2>&1 && sudo -n docker ps >/dev/null 2>&1 && D='sudo -n docker'; }
if ! $D ps >/dev/null 2>&1; then echo 'Docker is not available to this account (not installed, not running, or no access)' >&2; exit 3; fi
S='|'; FSEP='[|]'
tmp=$(mktemp -d) || exit 1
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
c="$tmp/c"; c2="$tmp/c2"; cid="$tmp/cid"; irepo="$tmp/irepo"; rows="$tmp/rows"; refinfo="$tmp/refinfo"; remote="$tmp/remote"; outf="$tmp/out"; lout="$tmp/lout"; errf="$tmp/err"

# The Descriptor.digest of every manifest in `docker manifest inspect -v` output (one for a single manifest).
descriptor_digests() {
  awk '
    {
      line = $0
      while (1) {
        if (!d) {
          if (match(line, /"Descriptor"[[:space:]]*:/)) { d = 1; line = substr(line, RSTART + RLENGTH); continue }
          break
        }
        if (match(line, /"digest"[[:space:]]*:[[:space:]]*"sha256:[0-9a-fA-F]+"/)) {
          s = substr(line, RSTART, RLENGTH)
          sub(/.*"digest"[[:space:]]*:[[:space:]]*"/, "", s); sub(/".*/, "", s)
          print s; d = 0; line = substr(line, RSTART + RLENGTH); continue
        }
        break
      }
    }
  ' "$1"
}

# The first digest in a buildx `.Manifest` (the index digest of a multi-architecture tag, or the manifest digest).
first_digest() {
  awk 'match($0, /"digest"[[:space:]]*:[[:space:]]*"sha256:[0-9a-fA-F]+"/) {
    s = substr($0, RSTART, RLENGTH); sub(/.*"digest"[[:space:]]*:[[:space:]]*"/, "", s); sub(/".*/, "", s); print s; exit
  }' "$1"
}

classify_error() { # $1 = exit code, $2 = stderr file; sets $note
  if [ "$1" = 124 ]; then note='registry lookup timed out'
  else
    msg=$(tr -d '\r' < "$2" 2>/dev/null | tail -n 1 | cut -c1-160 | tr -d "$S")
    case "$msg" in
      *[Uu]nauthorized*|*"authentication required"*|*[Dd]enied*|*"no basic auth"*|*"401"*) note='needs credentials' ;;
      *"429"*|*[Tt]oo\ [Mm]any\ [Rr]equests*|*toomanyrequests*) note='registry rate limit (add a registry login)' ;;
      *"not found"*|*"manifest unknown"*|*"no such manifest"*|*"404"*) note='reference not found in the registry' ;;
      *"connection refused"*|*"no such host"*|*"network is unreachable"*|*"i/o timeout"*|*"TLS handshake"*|*x509*|*"dial tcp"*) note='registry unreachable' ;;
      *) note='registry lookup failed' ;;
    esac
  fi
}

# The registry host of a repository: "" for Docker Hub, which a name without a host implies.
registry_host() {
  case "$1" in */*) ;; *) return ;; esac
  h=${1%%/*}
  case "$h" in localhost|*.*|*:*) printf '%s' "$h" ;; esac
}

remote_failed() { # $1 = exit code, $2 = stderr file; uses $ref, $repo, $maybe
  classify_error "$1" "$2"
  # A refusal for a name that implies Docker Hub, on an image Docker does not record a pull for, means the repository
  # does not exist there: the image was built here. An image that came from a registry is not refused this way.
  if [ "$maybe" = 1 ] && [ -z "$(registry_host "$repo")" ]; then
    case "$note" in 'needs credentials'|'reference not found in the registry') note='built locally' ;; esac
  fi
  case "$note" in 'registry rate limit (add a registry login)') budget_rate_limited ;; esac
  printf '%s|||%s\n' "$ref" "$note"
}

lookup_remote() { # $1 = reference, $2 = repository, $3 = local digest, $4 = may be a local build
  ref=$1; repo=$2; ldig=$3; maybe=$4
  reg=$(registry_image_host "$ref")
  budget_cached "$ref"
  if [ -n "$CACHED_DIGEST" ]; then printf '%s|%s||\n' "$ref" "$CACHED_DIGEST"; return; fi
  if ! budget_take "$reg"; then
    n=$(budget_skip_note "$ref"); budget_skip
    printf '%s|%s||%s\n' "$ref" "$CACHED_DIGEST" "$n"
    return
  fi
  budget_probe "$reg" "$ref"
  if [ -n "$PROBE_DIGEST" ]; then
    printf '%s|%s||\n' "$ref" "$PROBE_DIGEST"
    printf 'REGISTRY_DIGEST %s %s %s\n' "$reg" "$ref" "$PROBE_DIGEST" >> "$REGISTRY_BUDGET_DIR/digests"
    return
  fi
  if [ "$PROBE_STATUS" = 429 ]; then
    budget_rate_limited
    printf '%s|||%s\n' "$ref" 'registry rate limit (add a registry login)'
    return
  fi
  : > "$errf"
  if [ "$use_buildx" = 1 ]; then
    $TMO $D buildx imagetools inspect --format '{{json .Manifest}}' "$ref" > "$outf" 2>"$errf"; rc=$?
    if [ "$rc" -ne 0 ]; then remote_failed "$rc" "$errf"; return; fi
    rd=$(first_digest "$outf")
    if [ -z "$rd" ]; then printf '%s|||%s\n' "$ref" 'could not read the digest from docker buildx'; return; fi
    printf '%s|%s||\n' "$ref" "$rd"
    printf 'REGISTRY_DIGEST %s %s %s\n' "$reg" "$ref" "$rd" >> "$REGISTRY_BUDGET_DIR/digests"
    return
  fi
  $TMO $D manifest inspect -v "$ref" > "$outf" 2>"$errf"; rc=$?
  if [ "$rc" -ne 0 ]; then remote_failed "$rc" "$errf"; return; fi
  shape=$(sed -n 's/^[[:space:]]*\([\[{]\).*/\1/p' "$outf" | head -n 1)
  case "$shape" in
    '{')
      rd=$(descriptor_digests "$outf" | head -n 1)
      if [ -z "$rd" ]; then printf '%s|||%s\n' "$ref" 'could not read the digest from docker manifest'; return; fi
      printf '%s|%s||\n' "$ref" "$rd"
      printf 'REGISTRY_DIGEST %s %s %s\n' "$reg" "$ref" "$rd" >> "$REGISTRY_BUDGET_DIR/digests"
      ;;
    '[')
      # A multi-architecture tag: docker manifest inspect -v gives the digest of each platform, not of the index.
      # Compare the platform manifests the registry has now with the ones of the index this image was pulled from.
      rset=$(descriptor_digests "$outf" | sort -u)
      if [ -z "$ldig" ]; then printf '%s|||%s\n' "$ref" 'cannot compare a multi-architecture image without a local digest'; return; fi
      : > "$errf"
      $TMO $D manifest inspect -v "$repo@$ldig" > "$lout" 2>"$errf"; lrc=$?
      if [ "$lrc" -ne 0 ]; then
        if [ "$lrc" = 124 ]; then n='comparing the multi-architecture image timed out'
        else classify_error "$lrc" "$errf"; n="cannot compare the multi-architecture image ($note)"; fi
        printf '%s|||%s\n' "$ref" "$n"; return
      fi
      lshape=$(sed -n 's/^[[:space:]]*\([\[{]\).*/\1/p' "$lout" | head -n 1)
      if [ "$lshape" = '{' ]; then
        ld=$(descriptor_digests "$lout" | head -n 1)
        if printf '%s\n' "$rset" | grep -Fxq "$ld"; then res=false; else res=true; fi
      else
        lset=$(descriptor_digests "$lout" | sort -u)
        if [ "$rset" = "$lset" ]; then res=false; else res=true; fi
      fi
      printf '%s||%s|%s\n' "$ref" "$res" 'compared by platform manifests (docker buildx is not installed)'
      ;;
    *) printf '%s|||%s\n' "$ref" 'could not read the manifest from the registry' ;;
  esac
}

# Every container, running or not, with the reference it was created from. A container created from an image id is left out.
$D ps -a --no-trunc --format '{{.ID}}|{{.Names}}|{{.Image}}|{{.Label "com.docker.compose.project"}}|{{.Label "com.docker.compose.service"}}' > "$c" 2>/dev/null
awk -F "$FSEP" '
  function idonly(v) { return v ~ /^sha256:[0-9a-fA-F]+$/ || (v ~ /^[0-9a-fA-F]+$/ && length(v) >= 12) }
  $1 != "" && $3 != "" && !idonly($3) { print }
' "$c" > "$c2"

# The image id of each container, then the RepoDigests of each image and where Docker says it came from (the containerd
# image store records "Pull" for an image that was pulled, "Build" for one built here, and nothing for an imported one).
ids=$(cut -d "$S" -f1 "$c2" | tr '\n' ' ')
if [ -n "$ids" ]; then
  set -f; set -- $ids; set +f
  $D inspect --type container --format "{{.Id}}$S{{.Image}}" "$@" > "$cid" 2>/dev/null
fi
: > "$irepo"
if [ -s "$cid" ]; then
  iids=$(cut -d "$S" -f2 "$cid" | sort -u | tr '\n' ' ')
  if [ -n "$iids" ]; then
    set -f; set -- $iids; set +f
    $D image inspect --format '{{.Id}}'"$S"'{{json .RepoDigests}}'"$S"'{{json (index . "Identity")}}' "$@" > "$irepo" 2>/dev/null
  fi
fi

# One row per container with its local digest and the reason when there is none.
awk -F "$FSEP" -v cidF="$cid" -v repoF="$irepo" -v S="$S" '
  function repo_of(r,  pre, base) {
    sub(/@.*/, "", r)
    sub(/^index\.docker\.io\//, "", r); sub(/^registry-1\.docker\.io\//, "", r); sub(/^docker\.io\//, "", r); sub(/^library\//, "", r)
    if (index(r, "/") > 0) { pre = r; sub(/\/[^\/]*$/, "", pre); base = r; sub(/^.*\//, "", base); if (index(base, ":") > 0) { sub(/:.*/, "", base); r = pre "/" base } }
    else if (index(r, ":") > 0) sub(/:.*/, "", r)
    return r
  }
  function repo_digest(json, repo,  raw, n, a, i, d) {
    raw = json; gsub(/[]["]/, "", raw)
    n = split(raw, a, ",")
    for (i = 1; i <= n; i++) if (index(a[i], repo "@") == 1) { d = a[i]; sub(/^.*@/, "", d); return d }
    return ""
  }
  function host_of(repo,  first) {
    first = repo
    if (sub(/\/.*/, "", first) == 0) return ""
    if (first == "localhost" || first ~ /[.:]/) return first
    return ""
  }
  # True when every RepoDigest is the own id of the image, for a repository with no registry host: what Docker records
  # for an image that was built here and never pulled or pushed.
  function own_digests(json, id,  raw, n, a, i, repo, dig) {
    raw = json; gsub(/[]["]/, "", raw)
    n = split(raw, a, ",")
    for (i = 1; i <= n; i++) {
      repo = a[i]; sub(/@.*/, "", repo)
      dig = a[i]; sub(/^.*@/, "", dig)
      if (host_of(repo) != "" || dig != id) return 0
    }
    return 1
  }
  BEGIN {
    while ((getline l < cidF) > 0) { split(l, a, FS); imgid[a[1]] = a[2] }
    while ((getline l < repoF) > 0) {
      split(l, a, FS); repod[a[1]] = a[2]
      prov[a[1]] = (a[3] == "" || a[3] == "null") ? "unknown" : (index(a[3], "\"Pull\"") > 0 ? "pulled" : "local")
    }
  }
  {
    cid = $1; name = $2; ref = $3; stack = $4; service = $5
    iid = imgid[cid]; repo = repo_of(ref); raw = repod[iid]; maybe = 0
    if (ref ~ /@sha256:/) { ld = ref; sub(/^.*@/, "", ld); type = "pinned"; note = "pinned by digest" }
    else {
      ld = repo_digest(raw, repo)
      if (raw == "" || raw == "[]" || raw == "null" || (prov[iid] == "local" && own_digests(raw, iid))) { type = "local"; ld = ""; note = "built locally" }
      else if (ld == "") { type = "local"; note = "no repo digest for this reference" }
      else if (repo == "bosun" || repo ~ /\/bosun$/) { type = "bosun"; note = "updated by Bosun\047s self-update" }
      else { type = "normal"; note = ""; maybe = (prov[iid] != "pulled" && own_digests(raw, iid)) ? 1 : 0 }
    }
    print name S ref S stack S service S ld S type S note S maybe
  }
' "$c2" > "$rows"

# The reference and its local digest once per distinct reference, for the registry lookup.
awk -F "$FSEP" -v S="$S" '
  function repo_of(r,  pre, base) {
    sub(/@.*/, "", r)
    sub(/^index\.docker\.io\//, "", r); sub(/^registry-1\.docker\.io\//, "", r); sub(/^docker\.io\//, "", r); sub(/^library\//, "", r)
    if (index(r, "/") > 0) { pre = r; sub(/\/[^\/]*$/, "", pre); base = r; sub(/^.*\//, "", base); if (index(base, ":") > 0) { sub(/:.*/, "", base); r = pre "/" base } }
    else if (index(r, ":") > 0) sub(/:.*/, "", r)
    return r
  }
  !seen[$2]++ { print $2 S $6 S $5 S repo_of($2) S $8 }
' "$rows" > "$refinfo"

# Ask the registry once for every reference that can be compared. buildx gives the index digest of a multi-architecture
# tag directly; docker manifest inspect is the fallback for hosts without it.
use_buildx=0
$D buildx version >/dev/null 2>&1 && use_buildx=1
TMO=""
command -v timeout >/dev/null 2>&1 && TMO="timeout 20"
refs=$(awk -F "$S" '$2 == "normal" { print $1 }' "$refinfo")
if [ -n "$refs" ]; then set -f; set -- $refs; set +f; registry_env "$@"; else registry_env; fi
: > "$remote"
while IFS="$S" read -r ref type ldig repo maybe; do
  [ "$type" = normal ] || continue
  lookup_remote "$ref" "$repo" "$ldig" "$maybe" >> "$remote"
done < "$refinfo"

# The rows, or the one-line summary for the Overview tile.
docker_login=$(budget_login docker.io)
docker_images=0
while IFS="$S" read -r ref type ldig repo maybe; do
  [ "$type" = normal ] || continue
  [ "$(registry_image_host "$ref")" = docker.io ] && docker_images=$((docker_images + 1))
done < "$refinfo"
needs_login=false
if [ "$docker_images" -gt 0 ] && { [ -z "$docker_login" ] || [ "$docker_login" = anonymous ]; }; then needs_login=true; fi
rate_limited=false; [ "$REGISTRY_RATE_LIMITED" = 1 ] && rate_limited=true
awk -F "$FSEP" -v rF="$remote" -v mode="$mode" -v budgetF="$REGISTRY_BUDGET_DIR/budget.initial" \
  -v needsLogin="$needs_login" -v rateLimited="$rate_limited" -v rateLimitedAt="$REGISTRY_RATE_LIMITED_AT" -v skipped="$REGISTRY_SKIPPED" '
  function reg_of(r,   first) {
    sub(/@.*/, "", r)
    if (index(r, "/") > 0) { first = r; sub(/\/.*/, "", first); if (first == "localhost" || first ~ /[.:]/) return first }
    return "docker.io"
  }
  function esc(s,   o, n, k, c) {
    o = ""; n = length(s)
    for (k = 1; k <= n; k++) { c = substr(s, k, 1); if (c == "\\") o = o "\\\\"; else if (c == "\"") o = o "\\\""; else if (c < " " || c == "\177") o = o ""; else o = o c }
    return o
  }
  BEGIN {
    while ((getline l < rF) > 0) { split(l, a, FS); rdig[a[1]] = a[2]; rres[a[1]] = a[3]; rnote[a[1]] = a[4] }
    while ((getline l < budgetF) > 0) { split(l, a, "\t"); login[a[1]] = a[2] }
    if (mode != "summary") { printf "["; first = 1 }
  }
  {
    name = $1; ref = $2; stack = $3; service = $4; ld = $5; type = $6; note = $7
    rd = rdig[ref]; res = rres[ref]; rn = rnote[ref]
    ua = "null"; upd = ""
    if (type == "normal" && ld != "") {
      if (rd != "") { if (rd == ld) { ua = "false"; upd = "up to date" } else { ua = "true"; upd = "available" } }
      else if (res != "") { ua = res; upd = (res == "true" ? "available" : "up to date"); note = rn }
      else { note = (rn != "" ? rn : "registry lookup failed"); if (note == "built locally") ld = "" }
    }
    else if (type == "normal") { note = (note != "" ? note : "no local digest") }
    if (rn != "") note = rn
    reg = reg_of(ref)
    loginName = (reg in login) ? login[reg] : "anonymous"
    total++
    if (ua == "true") avail++; else if (ua == "null") unknown++
    if (mode == "summary") next
    if (!first) printf ","; first = 0
    printf "{\"container\":\"%s\",\"stack\":\"%s\",\"service\":\"%s\",\"image\":\"%s\",\"local_digest\":\"%s\",\"remote_digest\":\"%s\",\"update_available\":%s,\"update\":\"%s\",\"note\":\"%s\",\"registry\":\"%s\",\"login\":\"%s\"}", esc(name), esc(stack), esc(service), esc(ref), esc(ld), esc(rd), ua, upd, esc(note), esc(reg), esc(loginName)
  }
  END {
    if (mode == "summary") printf "{\"available\":%d,\"total\":%d,\"unknown\":%d,\"needs_login\":%s,\"rate_limited\":%s,\"rate_limited_at\":\"%s\",\"skipped\":%d}\n", avail, total, unknown, needsLogin, rateLimited, rateLimitedAt, skipped
    else print "]"
  }
' "$rows"
budget_report
