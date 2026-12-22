#!/bin/sh
# Docker (Linux): removes every container, network and volume Bosun labelled with one instance id, containers first,
# then networks, then volumes (a volume still in use is skipped). A caller with docker.delete removes all of them; a
# caller in own mode (docker.own only) removes only the objects it owns, and never a risky container.
# Parameters: instance (text), dry_run (true/false).
set -u
fail() { printf 'ERROR: %s\n' "$*"; exit 0; }

inst=$BOSUN_PARAM_instance
case "$inst" in ''|[!a-z0-9]*|*[!a-z0-9._-]*) fail 'invalid instance id' ;; esac
[ "${#inst}" -le 64 ] || fail 'invalid instance id'
dry=${BOSUN_PARAM_dry_run:-false}

D=docker; $D ps >/dev/null 2>&1 || { command -v sudo >/dev/null 2>&1 && sudo -n docker ps >/dev/null 2>&1 && D='sudo -n docker'; }
$D ps >/dev/null 2>&1 || fail 'Docker is not available to this account'
if own_mode; then own_identity_ok || own_refuse; fi

removed=0; skipped=0
count() { removed=$((removed + 1)); }
skip() { skipped=$((skipped + 1)); }

echo 'PROGRESS 1/3'; echo "[step] Containers of $inst"
for id in $($D ps -aq --filter "label=bosun.own.instance=$inst" 2>/dev/null); do
  if own_mode; then
    own_matches container "$id" || { skip; continue; }
    own_container_risky "$id"; case $? in 0|2) skip; continue ;; esac
  fi
  if [ "$dry" = true ]; then count; continue; fi
  if $D rm -f "$id" >/dev/null 2>&1; then count; else skip; fi
done

echo 'PROGRESS 2/3'; echo "[step] Networks of $inst"
for id in $($D network ls -q --filter "label=bosun.own.instance=$inst" 2>/dev/null); do
  if own_mode; then
    own_matches network "$id" || { skip; continue; }
  fi
  if [ "$dry" = true ]; then count; continue; fi
  if $D network rm "$id" >/dev/null 2>&1; then count; else skip; fi
done

echo 'PROGRESS 3/3'; echo "[step] Volumes of $inst"
for name in $($D volume ls -q --filter "label=bosun.own.instance=$inst" 2>/dev/null); do
  if own_mode; then
    own_matches volume "$name" || { skip; continue; }
  fi
  if [ "$dry" = true ]; then count; continue; fi
  # A volume another container still uses is kept: docker refuses to remove it, and that is a skip, not a failure.
  if $D volume rm "$name" >/dev/null 2>&1; then count; else skip; fi
done

if [ "$dry" = true ]; then
  echo "DONE would remove $removed objects of $inst, skip $skipped"
else
  echo "DONE removed $removed objects of $inst, skip $skipped"
fi
exit 0
