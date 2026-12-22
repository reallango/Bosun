#!/bin/sh
# Docker (Linux): removes ONE object the opt-in orphan sweep selected because its owner principal no longer exists.
# The sweep already checked Bosun's rows; this checks the labels on the host again, so a row edited in the database can
# never remove someone else's object. It never removes a privileged or risky container.
# Parameters: kind (container|network|volume), name, owner, id.
D=docker; $D ps >/dev/null 2>&1 || { command -v sudo >/dev/null 2>&1 && sudo -n docker ps >/dev/null 2>&1 && D='sudo -n docker'; }
$D ps >/dev/null 2>&1 || { echo 'ERROR: Docker is not available to this account'; exit 0; }
fail() { printf 'ERROR: %s\n' "$*"; exit 0; }
kind=${BOSUN_PARAM_kind-}; name=${BOSUN_PARAM_name-}; owner=${BOSUN_PARAM_owner-}; id=${BOSUN_PARAM_id-}
case "$kind" in container|network|volume) ;; *) fail 'unknown object kind' ;; esac
case "$id" in ''|*[!0-9a-f]*) fail 'the label id is malformed' ;; esac
[ "${#id}" -eq 32 ] || fail 'the label id is malformed'
case "$owner" in ''|*[!A-Za-z0-9_.:@-]*) fail 'the owner is malformed' ;; esac
case "$name" in ''|*[!a-zA-Z0-9_.-]*) fail 'the object name is malformed' ;; esac
own_fields "$kind" "$name" || fail 'the object no longer exists or is not labelled'
[ "$_gid" = "$id" ] || fail 'the object no longer carries the label id the sweep saw'
[ "$_gowner" = "$owner" ] || fail 'the object no longer belongs to the orphaned principal'
if [ "$kind" = container ]; then
  own_container_risky "$name"
  [ "$?" -eq 1 ] || fail 'the container is privileged or risky'
  $D rm -f -- "$name" >/dev/null 2>&1 || fail 'the container could not be removed'
elif [ "$kind" = network ]; then
  $D network rm "$name" >/dev/null 2>&1 || fail 'the network could not be removed'
else
  $D volume rm "$name" >/dev/null 2>&1 || fail 'the volume is in use or could not be removed'
fi
printf '{"success":true,"kind":"%s","name":"%s"}\n' "$kind" "$name"
