#!/bin/sh
# Virtual Machines (Linux): keep a host-network change that is waiting for its rollback timer. The risky host actions
# start a detached rollback; the job confirms automatically once it has checked the host still answers, and this action
# lets a person (or an AI) confirm explicitly instead. With nothing pending it is a no-op success.
# The fragments (common.sh, net_common.sh) are included above this comment by the package.
access=${BOSUN_PARAM_access:-}
[ "$access" = sudo ] || access=''
S=''
[ "$(id -u 2>/dev/null)" != 0 ] && have sudo && sudo -n true 2>/dev/null && S='sudo -n'
state_dir=${NC_STATE_DIR}
if [ ! -f "$state_dir/pending" ]; then
  printf 'DONE No network change is waiting for confirmation; nothing changed.\n'
  exit 0
fi
line=$(cat "$state_dir/pending" 2>/dev/null)
token=${line%%|*}
case "$token" in ''|*[!A-Za-z0-9._-]*) rm -f "$state_dir/pending" 2>/dev/null || $S rm -f "$state_dir/pending" 2>/dev/null || true; printf 'DONE No usable pending change was found; nothing changed.\n'; exit 0 ;; esac
rest=${line#*|}; desc=${rest%%|*}
( umask 077; : > "$state_dir/confirmed-$token" ) 2>/dev/null || $S sh -c ": > '$state_dir/confirmed-$token'" 2>/dev/null || true
rm -f "$state_dir/pending" 2>/dev/null || $S rm -f "$state_dir/pending" 2>/dev/null || true
if have systemctl; then systemctl stop "bosun-net-$token" >/dev/null 2>&1 || true; fi
printf 'DONE Kept the pending network change (%s).\n' "$(printf '%s' "$desc" | cut -c1-120)"
exit 0
