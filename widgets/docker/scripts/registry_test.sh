#!/bin/sh
# Docker (Linux): tries one read-only registry request with a Registry login, for the "Test login" button on the
# credential row. It writes the login to a private temporary DOCKER_CONFIG (see the registry login block) and asks the
# registry for one small public image. Success means the token was accepted; a 401/403 means it was rejected; a 429 is
# reported as rate limited. Nothing is pulled, created or changed, and the token is never printed.
# Parameters: destination (the credential entry id, used by the runtime), image (optional test reference).
fail() { printf 'ERROR: %s\n' "$*"; exit 0; }
image=${BOSUN_PARAM_image-}
[ "$image" = auto ] && image=''
case "$image" in *[!A-Za-z0-9._:/@-]*) fail 'invalid image reference' ;; esac
[ "${#image}" -le 255 ] || fail 'invalid image reference'
D=docker; $D ps >/dev/null 2>&1 || { command -v sudo >/dev/null 2>&1 && sudo -n docker ps >/dev/null 2>&1 && D='sudo -n docker'; }
$D ps >/dev/null 2>&1 || fail 'Docker is not available to this account'

reg=${REGISTRY_ONE-}
[ -n "$reg" ] || fail 'no registry login was resolved for this entry'
reg=$(registry_norm "$reg")
if [ -z "$image" ]; then
  case "$reg" in
    docker.io) image='busybox:1.36' ;;
    ghcr.io) image='ghcr.io/renovatebot/renovate:latest' ;;
    *) image="$reg/library/busybox:latest" ;;
  esac
fi
registry_env "$image"
TMO=''; command -v timeout >/dev/null 2>&1 && TMO='timeout 30'
errf=$(mktemp) || fail 'cannot create a temporary file'
trap 'rm -f "$errf"; registry_cleanup' EXIT
if $D buildx version >/dev/null 2>&1; then
  $TMO $D buildx imagetools inspect --format '{{json .Manifest}}' "$image" >/dev/null 2>"$errf"; rc=$?
else
  $TMO $D manifest inspect -v "$image" >/dev/null 2>"$errf"; rc=$?
fi
if [ "$rc" = 0 ]; then echo "DONE login works: $image"; exit 0; fi
msg=$(tr -d '\r' < "$errf" 2>/dev/null | sed '/^$/d' | tail -n 1 | cut -c1-300)
case "$msg" in
  *"429"*|*[Tt]oo\ [Mm]any\ [Rr]equests*|*toomanyrequests*) fail "rate limited (the token was accepted, but this network is over Docker Hub's limit): $msg" ;;
  *[Uu]nauthorized*|*"authentication required"*|*[Dd]enied*|*"no basic auth"*|*"401"*|*"403"*) fail "rejected (check the username/token): $msg" ;;
  *) fail "could not verify the login: $msg" ;;
esac
